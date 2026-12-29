import test from 'node:test';
import assert from 'node:assert/strict';
import { getManifest, readPayload } from '../src/portfolio.mjs';

const encoder = new TextEncoder();
const generation = '12345678-1234-4123-8123-123456789abc';
const otherGeneration = '87654321-4321-4321-8321-cba987654321';
const manifest = {
  ok: true,
  current: { capturedAt: '2026-12-20T12:00:00.000Z', rowCount: 1 },
  history: { capturedAt: '2026-11-20T12:00:00.000Z', rowCount: 1 },
  limitations: ['Synthetic evidence only.'],
};

function fixture(text = JSON.stringify({ loans: [] }), role = 'current', kind = 'snapshot') {
  const data = encoder.encode(text);
  const rows = [];
  for (let offset = 0; offset < data.length; offset += 24_000) {
    rows.push({ generation, role, kind, ordinal: rows.length, data: data.slice(offset, offset + 24_000) });
  }
  const state = {
    active: generation,
    manifests: new Map([[generation, JSON.stringify(manifest)]]),
    metadata: { bytes: data.length, chunks: rows.length, sha256: 'a'.repeat(64) },
    rows,
    calls: [],
    onChunk: null,
  };
  state.db = {
    prepare(sql) {
      assert.match(sql, /^SELECT /);
      return {
        bind(...parameters) {
          return {
            async first() {
              state.calls.push({ sql, parameters });
              if (sql.includes('FROM ldc_active')) {
                assert.deepEqual(parameters, [1]);
                return state.manifests.has(state.active) ? { generation: state.active, manifest: state.manifests.get(state.active) } : null;
              }
              const [selectedGeneration, selectedRole, selectedKind, ordinal] = parameters;
              const matching = state.rows.filter((row) => row.generation === selectedGeneration && row.role === selectedRole && row.kind === selectedKind);
              if (sql.includes('FROM ldc_payloads')) {
                return selectedGeneration === generation && selectedRole === role && selectedKind === kind ? state.metadata : null;
              }
              if (sql.includes('COUNT(*)')) {
                return { count: matching.length, firstOrdinal: Math.min(...matching.map((row) => row.ordinal)), lastOrdinal: Math.max(...matching.map((row) => row.ordinal)), bytes: matching.reduce((sum, row) => sum + row.data.byteLength, 0) };
              }
              assert.match(sql, /ordinal >= \?4 ORDER BY ordinal LIMIT 1$/);
              if (state.onChunk) return state.onChunk(ordinal);
              return matching.filter((row) => row.ordinal >= ordinal).sort((a, b) => a.ordinal - b.ordinal)[0] ?? null;
            },
          };
        },
      };
    },
  };
  return state;
}
const chunkCalls = (state) => state.calls.filter(({ sql }) => sql.includes('ORDER BY ordinal'));

test('manifest returns pinned generation and normalized bounded metadata', async () => {
  const state = fixture();
  const offset = structuredClone(manifest);
  offset.current.capturedAt = '2026-12-20T14:00:00+02:00';
  state.manifests.set(generation, JSON.stringify(offset));
  assert.deepEqual(await getManifest(state.db), { generation, manifest });
  state.active = 'another-generation';
  await assert.rejects(getManifest(state.db), /unavailable/);
});

test('manifest rejects missing, malformed, oversized and unordered metadata', async () => {
  for (const value of [
    { ...manifest, ok: false },
    { ...manifest, current: { ...manifest.current, rowCount: 10_001 } },
    { ...manifest, current: { ...manifest.current, rowCount: 1.5 } },
    { ...manifest, current: { ...manifest.current, capturedAt: '2026-02-30T00:00:00Z' } },
    { ...manifest, history: manifest.current },
    { ...manifest, limitations: [''] },
    { ...manifest, limitations: Array(33).fill('Synthetic') },
    { ...manifest, limitations: ['x'.repeat(2001)] },
    { ...manifest, history: undefined },
  ]) {
    const state = fixture();
    state.manifests.set(generation, JSON.stringify(value));
    await assert.rejects(getManifest(state.db), /unavailable/);
  }
  for (const raw of ['{', ' '.repeat(65_537), JSON.stringify({ ...manifest, limitations: Array(32).fill('é'.repeat(1900)) })]) {
    const state = fixture();
    state.manifests.set(generation, raw);
    await assert.rejects(getManifest(state.db), /unavailable/);
  }
  const state = fixture();
  state.active = "bad';--";
  state.manifests.set(state.active, JSON.stringify(manifest));
  await assert.rejects(getManifest(state.db), /unavailable/);
});

test('streams exact JSON bytes in ordinal order without eager reads', async () => {
  const text = JSON.stringify({ label: 'é'.repeat(24_010) });
  const state = fixture(text);
  state.rows.reverse();
  const response = await readPayload(state.db, generation, 'current', 'snapshot');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal(chunkCalls(state).length, 0);
  assert.equal(await response.text(), text);
  assert.deepEqual(chunkCalls(state).map(({ parameters }) => parameters),
    Array.from({ length: state.metadata.chunks + 1 }, (_, ordinal) => [generation, 'current', 'snapshot', ordinal]));
});

test('both capture roles and payload kinds preserve exact UTF-8 bytes', async () => {
  const text = JSON.stringify({ label: '€'.repeat(16_001) });
  for (const role of ['current', 'history']) {
    for (const kind of ['snapshot', 'identity']) {
      const state = fixture(text, role, kind);
      const response = await readPayload(state.db, generation, role, kind);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), encoder.encode(text));
    }
  }
});

test('identity metadata enforces its independent ten MiB ceiling', async () => {
  const state = fixture('{}', 'history', 'identity');
  state.metadata.bytes = 10 * 1024 * 1024 + 1;
  state.metadata.chunks = Math.ceil(state.metadata.bytes / 24_000);
  await assert.rejects(readPayload(state.db, generation, 'history', 'identity'), /unavailable/);
});

test('payload validates selection, byte limits, integer counts and hash metadata', async () => {
  for (const args of [
    ["x'; DROP TABLE ldc_chunks;--", 'current', 'snapshot'],
    ['synthetic-generation', 'current', 'snapshot'],
    [generation, 'other', 'snapshot'],
    [generation, 'current', '__proto__'],
    [generation, 'current', 'https://example.invalid/data'],
  ]) {
    const state = fixture();
    await assert.rejects(readPayload(state.db, ...args), /unavailable/);
    assert.equal(state.calls.length, 0);
  }
  for (const patch of [
    null, { bytes: 0 }, { bytes: 5 * 1024 * 1024 + 1 }, { bytes: 1.5 },
    { chunks: 0 }, { chunks: 1.5 }, { chunks: 2 }, { sha256: 'not-a-hash' },
  ]) {
    const state = fixture();
    state.metadata = patch === null ? null : { ...state.metadata, ...patch };
    await assert.rejects(readPayload(state.db, generation, 'current', 'snapshot'), /unavailable/);
  }
});

test('missing, truncated, extra and cross-generation chunks fail closed', async () => {
  for (const corrupt of [
    (state) => { state.rows = []; },
    (state) => { state.rows[0].data = state.rows[0].data.subarray(1); },
    (state) => { state.rows.push({ ...state.rows[0], ordinal: 1 }); },
    (state) => { state.rows[0].generation = otherGeneration; },
    (state) => { state.rows[0].ordinal = -1; },
    (state) => { state.rows[0].ordinal = 1; },
  ]) {
    const state = fixture();
    corrupt(state);
    await assert.rejects(readPayload(state.db, generation, 'current', 'snapshot'), /unavailable/);
  }
  const state = fixture();
  await assert.rejects(readPayload(state.db, otherGeneration, 'current', 'snapshot'), /unavailable/);
});

test('active-generation changes cannot redirect an already pinned payload', async () => {
  const text = JSON.stringify({ marker: 'old-generation' });
  const state = fixture(text);
  const pinned = await getManifest(state.db);
  state.active = otherGeneration;
  state.rows.push({ generation: state.active, role: 'current', kind: 'snapshot', ordinal: 0, data: encoder.encode('{"marker":"new-generation"}') });
  assert.equal(await (await readPayload(state.db, pinned.generation, 'current', 'snapshot')).text(), text);
});

test('stream errors on missing, oversized, reordered or extra chunks after response creation', async () => {
  for (const corrupt of [
    () => null,
    (row) => ({ ...row, ordinal: 1 }),
    (row) => ({ ...row, data: row.data.subarray(1) }),
    (row) => ({ ...row, data: new Uint8Array(24_001) }),
  ]) {
    const state = fixture();
    const response = await readPayload(state.db, generation, 'current', 'snapshot');
    state.onChunk = () => corrupt(state.rows[0]);
    await assert.rejects(response.text(), /incomplete/);
  }
  const state = fixture();
  const response = await readPayload(state.db, generation, 'current', 'snapshot');
  state.onChunk = (ordinal) => ({ ...state.rows[0], ordinal });
  await assert.rejects(response.text(), /incomplete/);
});

test('stream rejects inconsistent intermediate chunk sizes even with matching total bytes', async () => {
  const state = fixture(JSON.stringify('x'.repeat(24_005)));
  state.rows[0].data = state.rows[0].data.subarray(1);
  state.rows[1].data = encoder.encode('x' + new TextDecoder().decode(state.rows[1].data));
  const response = await readPayload(state.db, generation, 'current', 'snapshot');
  await assert.rejects(response.text(), /incomplete/);
});

test('backpressure permits only requested chunks and cancellation stops future queries', async () => {
  const state = fixture(JSON.stringify('x'.repeat(48_001)));
  const response = await readPayload(state.db, generation, 'current', 'snapshot');
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.value.byteLength, 24_000);
  assert.equal(chunkCalls(state).length, 1);
  await reader.cancel();
  assert.deepEqual(await reader.read(), { done: true, value: undefined });
  assert.equal(chunkCalls(state).length, 1);
});

test('cancellation ignores an in-flight D1 result without enqueueing or another query', async () => {
  const state = fixture();
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  state.onChunk = () => new Promise((resolve) => { release = resolve; entered(); });
  const reader = (await readPayload(state.db, generation, 'current', 'snapshot')).body.getReader();
  const pending = reader.read();
  await started;
  await reader.cancel();
  release(state.rows[0]);
  assert.deepEqual(await pending, { done: true, value: undefined });
  assert.equal(chunkCalls(state).length, 1);
});

test('query deadlines reject stalled metadata and fail stalled streams', async (t) => {
  const nativeTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, milliseconds) => {
    assert.equal(milliseconds, 5_000);
    return nativeTimeout(callback, 0);
  });
  const stalled = { prepare() { return { bind() { return { first() { return new Promise(() => {}); } }; } }; } };
  await assert.rejects(getManifest(stalled), { message: 'Saved portfolio data is unavailable.' });
  await assert.rejects(readPayload(stalled, generation, 'current', 'snapshot'), /unavailable/);
  const state = fixture();
  const response = await readPayload(state.db, generation, 'current', 'snapshot');
  state.onChunk = () => new Promise(() => {});
  await assert.rejects(response.text(), { message: 'Saved portfolio stream is incomplete.' });
  assert.equal(chunkCalls(state).length, 1);
});

test('database exceptions never expose SQL or private values', async () => {
  const db = { prepare() { throw new Error('private database detail'); } };
  await assert.rejects(getManifest(db), { message: 'Saved portfolio data is unavailable.' });
  await assert.rejects(readPayload(db, generation, 'current', 'snapshot'), { message: 'Saved portfolio data is unavailable.' });
});
