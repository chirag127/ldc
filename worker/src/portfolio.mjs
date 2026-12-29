const CHUNK_BYTES = 24_000;
const CAPS = { snapshot: 5 * 1024 * 1024, identity: 10 * 1024 * 1024 };
const invalid = () => { throw new Error('Saved portfolio data is unavailable.'); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const generationValid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const QUERY_TIMEOUT_MS = 5_000;
const encoder = new TextEncoder();

async function query(db, sql, parameters, signal) {
  let timer;
  let abort;
  try {
    if (signal?.aborted) invalid();
    const deadline = new Promise((_, reject) => {
      abort = () => reject(new Error('Saved portfolio data is unavailable.'));
      timer = setTimeout(abort, QUERY_TIMEOUT_MS);
      signal?.addEventListener('abort', abort, { once: true });
    });
    // D1 has no per-query abort API. Stop awaiting on deadline/cancellation;
    // Promise.race still observes a late rejection from the outstanding query.
    return await Promise.race([db.prepare(sql).bind(...parameters).first(), deadline]);
  } catch { invalid(); }
  finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

async function first(db, sql, ...parameters) {
  return query(db, sql, parameters);
}

function capture(value) {
  if (!record(value) || typeof value.capturedAt !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value.capturedAt)
    || /[+-]14:(?!00)/.test(value.capturedAt)
    || !Number.isFinite(Date.parse(value.capturedAt))
    || new Date(`${value.capturedAt.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== value.capturedAt.slice(0, 10)
    || !Number.isSafeInteger(value.rowCount) || value.rowCount < 0 || value.rowCount > 10_000) invalid();
  return { capturedAt: new Date(value.capturedAt).toISOString(), rowCount: value.rowCount };
}

export async function getManifest(db) {
  const row = await first(db,
    'SELECT g.id AS generation, substr(g.manifest, 1, 65537) AS manifest FROM ldc_active AS a JOIN ldc_generations AS g ON g.id = a.generation WHERE a.singleton = ?1', 1);
  if (!row || !generationValid(row.generation) || typeof row.manifest !== 'string'
    || row.manifest.length > 65_536 || encoder.encode(row.manifest).byteLength > 65_536) invalid();
  let value;
  try { value = JSON.parse(row.manifest); } catch { invalid(); }
  if (!record(value) || value.ok !== true || !Array.isArray(value.limitations) || value.limitations.length > 32
    || value.limitations.some((item) => typeof item !== 'string' || !item.trim() || item.length > 2000)) invalid();
  const current = capture(value.current);
  const history = value.history === null ? null : capture(value.history);
  if (history && Date.parse(history.capturedAt) >= Date.parse(current.capturedAt)) invalid();
  return { generation: row.generation, manifest: { ok: true, current, history, limitations: value.limitations } };
}

function blob(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Uint8Array) return value;
  // D1 represents BLOB query results as arrays of byte numbers.
  if (Array.isArray(value) && value.length <= CHUNK_BYTES
    && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) return Uint8Array.from(value);
  invalid();
}

export async function readPayload(db, generation, role, kind) {
  if (!generationValid(generation) || !['current', 'history'].includes(role)
    || typeof kind !== 'string' || !Object.hasOwn(CAPS, kind)) invalid();
  const metadata = await first(db,
    'SELECT bytes, chunks, sha256 FROM ldc_payloads WHERE generation = ?1 AND role = ?2 AND kind = ?3', generation, role, kind);
  if (!metadata || !Number.isSafeInteger(metadata.bytes) || metadata.bytes < 1 || metadata.bytes > CAPS[kind]
    || !Number.isSafeInteger(metadata.chunks) || metadata.chunks !== Math.ceil(metadata.bytes / CHUNK_BYTES)
    || typeof metadata.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.sha256)) invalid();
  const shape = await first(db,
    'SELECT COUNT(*) AS count, MIN(ordinal) AS firstOrdinal, MAX(ordinal) AS lastOrdinal, SUM(length(data)) AS bytes FROM ldc_chunks WHERE generation = ?1 AND role = ?2 AND kind = ?3', generation, role, kind);
  if (!shape || shape.count !== metadata.chunks || shape.firstOrdinal !== 0
    || shape.lastOrdinal !== metadata.chunks - 1 || shape.bytes !== metadata.bytes) invalid();

  // SHA-256 is format-checked, not recomputed: Web Crypto digest requires the
  // complete payload buffer. Keep memory bounded to one chunk instead. These
  // database hashes are integrity hints, never an authenticity guarantee.
  let ordinal = 0;
  let bytes = 0;
  let cancelled = false;
  const cancellation = new AbortController();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const row = await query(db,
          'SELECT ordinal, substr(data, 1, 24001) AS data FROM ldc_chunks WHERE generation = ?1 AND role = ?2 AND kind = ?3 AND ordinal >= ?4 ORDER BY ordinal LIMIT 1',
          [generation, role, kind, ordinal], cancellation.signal);
        if (cancelled) return;
        if (ordinal === metadata.chunks) {
          if (row || bytes !== metadata.bytes) invalid();
          controller.close();
          return;
        }
        if (!row || row.ordinal !== ordinal) invalid();
        const chunk = blob(row.data);
        const expected = Math.min(CHUNK_BYTES, metadata.bytes - bytes);
        if (chunk.byteLength !== expected || bytes + chunk.byteLength > metadata.bytes) invalid();
        ordinal++;
        bytes += chunk.byteLength;
        controller.enqueue(chunk);
      } catch {
        if (!cancelled) controller.error(new Error('Saved portfolio stream is incomplete.'));
      }
    },
    cancel() {
      cancelled = true;
      cancellation.abort();
    },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  } });
}
