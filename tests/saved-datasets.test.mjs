import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortfolioLoader, parsePortfolioManifest, readSavedResponse, selectPortfolioCharts } from '../src/ui/portfolio.mjs';
import { parseImport, canonicalSnapshotContent } from '../src/imports.mjs';
import { analyze } from '../src/analysis.mjs';
import { createPrivateLedgerSession } from '../src/ui/private-ledger.mjs';

const json = (value) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
function fixture(month = '10') {
  const capturedAt = `2026-${month}-20T12:00:00.000Z`;
  const input = { schema: 'ldc-analysis/v1', capturedAt, loans: [
    { id: 'synthetic-loan', status: 'OPEN', outstanding: 40, outcome: { npa: true, observedAt: capturedAt.slice(0, 10), source: 'Synthetic observation' } },
  ] };
  const snapshot = parseImport(JSON.stringify(input));
  const identity = { schema: 'ldc-private-ledger-links/v1', capturedAt, snapshotContent: canonicalSnapshotContent(snapshot), identityKind: 'exact-source-loan-id', links: [
    { normalizedId: 'synthetic-loan', sourceLoanId: 'synthetic-loan', sourceBorrowerName: 'Synthetic borrower', sourceRow: 1, sourceList: 'Open', sourceStatus: 'NPA', sourceOutstanding: 40 },
  ] };
  return { input, snapshot, identity };
}
const metadata = (data) => ({ capturedAt: data.snapshot.capturedAt, rowCount: data.snapshot.rows.length });
const manifestFor = (current, history = null) => ({ ok: true, current: metadata(current), history: history ? metadata(history) : null, limitations: ['Captures are not joined.'] });
function transport(current, history = null, manifest = manifestFor(current, history)) {
  return async (path) => {
    if (path === '/api/portfolio') return json(manifest);
    const data = path.startsWith('/api/portfolio/current/') ? current : history;
    assert.ok(data, 'No request for absent history');
    return json(path.endsWith('/identity') ? data.identity : data.input);
  };
}

// Synthetic fixtures only; never read saved account artifacts.
test('manifest requires bounded capture metadata, ordered history and limitations', () => {
  const current = fixture('11'); const history = fixture();
  const value = manifestFor(current, history);
  assert.deepEqual(parsePortfolioManifest(JSON.stringify(value)), value);
  assert.deepEqual(parsePortfolioManifest(JSON.stringify(manifestFor(current))), manifestFor(current));
  for (const invalid of [
    null, [], { ...value, ok: false }, { ...value, history: undefined },
    { ...value, current: { ...value.current, rowCount: -1 } },
    { ...value, current: { ...value.current, rowCount: 10_001 } },
    { ...value, current: { ...value.current, rowCount: 1.5 } },
    { ...value, current: { ...value.current, capturedAt: '2026-02-30T12:00:00Z' } },
    { ...value, history: value.current }, { ...value, limitations: [''] },
    { ...value, limitations: ['a'.repeat(2001)] },
  ]) assert.throws(() => parsePortfolioManifest(JSON.stringify(invalid)), /invalid/);
});

test('stream limit counts UTF-8 bytes despite dishonest content length and rejects invalid encoding', async () => {
  const encoded = new TextEncoder().encode('"é"');
  const response = () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(encoded.slice(0, 2)); controller.enqueue(encoded.slice(2)); controller.close();
  } }), { headers: { 'Content-Type': 'application/json', 'Content-Length': '1' } });
  assert.equal(await readSavedResponse(response(), 4), '"é"');
  await assert.rejects(readSavedResponse(response(), 3), /size limit/);
  await assert.rejects(readSavedResponse(new Response('<html>', { headers: { 'Content-Type': 'text/html' } }), 100), /did not return JSON/);
  await assert.rejects(readSavedResponse(new Response('', { status: 401 }), 100), /pair the local browser/);
  await assert.rejects(readSavedResponse(new Response(new Uint8Array([0xc3]), { headers: { 'Content-Type': 'application/json' } }), 100));
});

test('static mode makes no requests', async () => {
  let calls = 0;
  const loader = createPortfolioLoader({ enabled: false, fetcher() { calls++; throw new Error('Unexpected request'); }, commit() { throw new Error('Unexpected commit'); } });
  assert.equal(await loader.load(), false);
  assert.equal(calls, 0);
});

test('one atomic commit binds current and history separately without merging identities', async () => {
  const current = fixture('11'); const history = fixture();
  let accepted = history.snapshot;
  const ledger = createPrivateLedgerSession(() => accepted);
  const requests = [];
  let commits = 0;
  const loader = createPortfolioLoader({ enabled: true, async fetcher(path, options) {
    requests.push(path);
    assert.equal(options.cache, 'no-store'); assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'error');
    return transport(current, history)(path);
  }, commit(snapshot, text, historical, manifest) {
    commits++;
    accepted = snapshot;
    ledger.replace(text);
    assert.equal(snapshot.capturedAt, current.snapshot.capturedAt);
    assert.equal(snapshot.rows.length, 1);
    assert.equal(historical.snapshot.capturedAt, history.snapshot.capturedAt);
    assert.equal(historical.identityText, JSON.stringify(history.identity));
    assert.deepEqual(manifest, manifestFor(current, history));
  } });
  assert.equal(await loader.load(), true);
  assert.equal(commits, 1);
  assert.equal(ledger.entries().get('synthetic-loan').sourceBorrowerName, 'Synthetic borrower');
  assert.equal(JSON.stringify(accepted).includes('Synthetic borrower'), false);
  assert.deepEqual(requests, ['/api/portfolio', '/api/portfolio/current/snapshot', '/api/portfolio/current/identity', '/api/portfolio/history/snapshot', '/api/portfolio/history/identity']);
});

test('missing history is explicit and requests only the current pair', async () => {
  const current = fixture('11'); let commits = 0;
  const loader = createPortfolioLoader({ enabled: true, fetcher: transport(current), commit(snapshot, text, history, manifest) {
    commits++; assert.equal(history, null); assert.equal(manifest.history, null);
  } });
  assert.equal(await loader.load(), true); assert.equal(commits, 1);
});

test('a missing or mismatched required pair leaves the entire workspace unchanged', async () => {
  const current = fixture('11'); const history = fixture();
  const good = transport(current, history);
  for (const [target, response] of [
    ['/api/portfolio/current/identity', () => new Response('', { status: 404 })],
    ['/api/portfolio/history/identity', () => json(current.identity)],
    ['/api/portfolio/history/identity', () => json({ ...history.identity, snapshotContent: current.identity.snapshotContent })],
    ['/api/portfolio/history/snapshot', () => json(current.input)],
    ['/api/portfolio/history/snapshot', () => json({ ...history.input, loans: [{ ...history.input.loans[0], outstanding: 41 }] })],
    ['/api/portfolio', () => json({ ...manifestFor(current, history), current: { ...metadata(current), rowCount: 2 } })],
  ]) {
    let commits = 0;
    const loader = createPortfolioLoader({ enabled: true, fetcher: (path) => path === target ? response() : good(path), commit() { commits++; } });
    await assert.rejects(loader.load());
    assert.equal(commits, 0);
  }
});

test('a newer load wins even when an older manifest transport ignores abort', async () => {
  const current = fixture('11'); const history = fixture();
  let release; let first = true; let commits = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const loader = createPortfolioLoader({ enabled: true, fetcher(path) {
    if (first) { first = false; return pending; }
    return transport(current, history)(path);
  }, commit() { commits++; } });
  const older = loader.load();
  assert.equal(await loader.load(), true);
  release(json(manifestFor(current, history)));
  assert.equal(await older, false); assert.equal(commits, 1);
});

test('a newer load invalidates an in-flight historical pair without partial commit', async () => {
  const current = fixture('11'); const history = fixture();
  let release; let started; let delay = true; let commits = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const identityStarted = new Promise((resolve) => { started = resolve; });
  const loader = createPortfolioLoader({ enabled: true, fetcher(path) {
    if (delay && path === '/api/portfolio/history/identity') { delay = false; started(); return pending; }
    return transport(current, history)(path);
  }, commit() { commits++; } });
  const older = loader.load(); await identityStarted;
  assert.equal(await loader.load(), true);
  release(json(history.identity));
  assert.equal(await older, false); assert.equal(commits, 1);
});

test('cancel during the historical identity read prevents a partial or late commit', async () => {
  const current = fixture('11'); const history = fixture();
  let release; let started; let commits = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const identityStarted = new Promise((resolve) => { started = resolve; });
  const loader = createPortfolioLoader({ enabled: true, fetcher(path) {
    if (path === '/api/portfolio/history/identity') { started(); return pending; }
    return transport(current, history)(path);
  }, commit() { commits++; } });
  const loading = loader.load(); await identityStarted;
  assert.equal(commits, 0);
  loader.cancel(); release(json(history.identity));
  assert.equal(await loading, false); assert.equal(commits, 0);
});

test('cancelled manifest never starts snapshot requests', async () => {
  const current = fixture('11'); let release; let calls = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const loader = createPortfolioLoader({ enabled: true, fetcher() { calls++; return pending; }, commit() { throw new Error('Unexpected commit'); } });
  const loading = loader.load(); loader.cancel(); release(json(manifestFor(current)));
  assert.equal(await loading, false); assert.equal(calls, 1);
});

test('curated selection preserves analyzer charts and excludes unsupported plots and duplicates', () => {
  const make = (id, values = [1], labels = ['Known']) => ({ id, title: id, category: 'exposure', option: { xAxis: { data: labels }, series: [{ data: values }] } });
  const exposure = make('exposure');
  const result = { charts: [make('unselected'), exposure, make('exposure'), make('concentration', [null]), { ...make('open-closed'), unavailableReason: 'Currency mismatch' }, make('status', [1], ['Missing'])] };
  assert.deepEqual(selectPortfolioCharts(result, 'overview'), [exposure]);
  assert.deepEqual(selectPortfolioCharts(result, 'unknown'), []);
  assert.deepEqual(selectPortfolioCharts(null, 'history'), []);
});

test('curated historical outcomes come from supplied historical analysis, not current balances', () => {
  const historical = fixture();
  historical.input.loans = Array.from({ length: 10 }, (_, index) => ({ ...historical.input.loans[0], id: `historical-${index}` }));
  const historicalResult = analyze(parseImport(JSON.stringify(historical.input)).rows, { asOf: '2026-10-20' });
  const currentResult = analyze(fixture('11').snapshot.rows, { asOf: '2026-11-20' });
  const selected = selectPortfolioCharts(historicalResult, 'history');
  assert.ok(selected.some((chart) => chart.id === 'observed-outcomes'));
  assert.ok(selected.every((chart) => historicalResult.charts.includes(chart)));
  assert.equal(selected.some((chart) => currentResult.charts.includes(chart)), false);
  const tabs = ['overview', 'recoveries', 'risk', 'history', 'coverage'];
  const ids = tabs.flatMap((tab) => selectPortfolioCharts(historicalResult, tab).map((chart) => chart.id));
  assert.equal(new Set(ids).size, ids.length);
});
