import test from 'node:test';
import assert from 'node:assert/strict';
import { createSavedDatasetLoader, parseSavedCatalogue, readSavedResponse } from '../src/ui/portfolio.mjs';
import { parseImport, canonicalSnapshotContent } from '../src/imports.mjs';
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

// Synthetic fixtures only; never read saved account artifacts.
test('catalogue permits only separate known IDs and an available default', () => {
  const value = { datasets: [{ id: 'november', label: 'November' }, { id: 'october', label: 'October' }], default: 'november' };
  assert.deepEqual(parseSavedCatalogue(JSON.stringify(value)), value);
  assert.deepEqual(parseSavedCatalogue('{"datasets":[],"default":null}'), { datasets: [], default: null });
  for (const invalid of [
    { ...value, default: 'other' }, { ...value, datasets: [value.datasets[0], value.datasets[0]] },
    { ...value, datasets: [{ id: '../identity', label: 'Other' }] }, { ...value, default: null },
  ]) assert.throws(() => parseSavedCatalogue(JSON.stringify(invalid)), /invalid/);
});

test('stream limit counts UTF-8 bytes even without an honest content length', async () => {
  const encoded = new TextEncoder().encode('"é"');
  const response = () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(encoded.slice(0, 2)); controller.enqueue(encoded.slice(2)); controller.close();
  } }), { headers: { 'Content-Type': 'application/json', 'Content-Length': '1' } });
  assert.equal(await readSavedResponse(response(), 4), '"é"');
  await assert.rejects(readSavedResponse(response(), 3), /size limit/);
  await assert.rejects(readSavedResponse(new Response('<html>', { headers: { 'Content-Type': 'text/html' } }), 100), /did not return JSON/);
  await assert.rejects(readSavedResponse(new Response('', { status: 401 }), 100), /pair the local browser/);
});

test('static mode makes no requests, including explicit loads', async () => {
  let calls = 0;
  const loader = createSavedDatasetLoader({ enabled: false, fetcher() { calls++; throw new Error('Unexpected request'); }, commit() { throw new Error('Unexpected commit'); } });
  assert.equal(await loader.catalogue(), null);
  assert.equal(await loader.load('november'), false);
  assert.equal(calls, 0);
});

test('saved selection replaces one snapshot and attaches only its matching private ledger', async () => {
  let current = fixture().snapshot;
  const ledger = createPrivateLedgerSession(() => current);
  const data = fixture('11');
  const requests = [];
  const loader = createSavedDatasetLoader({ enabled: true, fetcher(path, options) {
    requests.push(path);
    assert.equal(options.cache, 'no-store'); assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'error');
    return Promise.resolve(json(path.endsWith('/identity') ? data.identity : data.input));
  }, commit(snapshot, text, id) {
    assert.equal(id, 'november'); current = snapshot; ledger.replace(text);
  } });
  assert.equal(await loader.load('november'), true);
  assert.equal(current.capturedAt, data.snapshot.capturedAt);
  assert.equal(current.rows.length, 1);
  assert.equal(ledger.entries().get('synthetic-loan').sourceBorrowerName, 'Synthetic borrower');
  assert.equal(JSON.stringify(current).includes('Synthetic borrower'), false);
  assert.deepEqual(requests, ['/api/datasets/november/snapshot', '/api/datasets/november/identity']);
});

test('failed or mismatched identity never commits the new snapshot', async () => {
  const data = fixture();
  for (const identity of [new Response('', { status: 404 }), json({ ...data.identity, capturedAt: '2026-11-20T12:00:00.000Z' })]) {
    let commits = 0;
    const loader = createSavedDatasetLoader({ enabled: true, fetcher: async (path) => path.endsWith('/identity') ? identity : json(data.input), commit() { commits++; } });
    await assert.rejects(loader.load('october'), /Private identity could not be loaded or matched/);
    assert.equal(commits, 0);
  }
});

test('a newer selection wins even when the old transport ignores abort', async () => {
  const older = fixture('11'); const newer = fixture('10');
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const commits = [];
  const loader = createSavedDatasetLoader({ enabled: true, fetcher(path) {
    if (path === '/api/datasets/november/snapshot') return pending;
    return Promise.resolve(json(path.endsWith('/identity') ? newer.identity : newer.input));
  }, commit(snapshot, text, id) { commits.push([id, snapshot.capturedAt]); } });
  const oldLoad = loader.load('november');
  assert.equal(await loader.load('october'), true);
  release(json(older.input));
  assert.equal(await oldLoad, false);
  assert.deepEqual(commits, [['october', newer.snapshot.capturedAt]]);
});

test('cancel for manual import or clear prevents late identity from changing data', async () => {
  const data = fixture();
  let release; let reachedIdentity;
  const identityStarted = new Promise((resolve) => { reachedIdentity = resolve; });
  const pending = new Promise((resolve) => { release = resolve; });
  let commits = 0;
  const loader = createSavedDatasetLoader({ enabled: true, fetcher(path) {
    if (path.endsWith('/identity')) { reachedIdentity(); return pending; }
    return Promise.resolve(json(data.input));
  }, commit() { commits++; } });
  const loading = loader.load('october'); await identityStarted;
  loader.cancel(); release(json(data.identity));
  assert.equal(await loading, false);
  assert.equal(commits, 0);
});

test('cancelled catalogue cannot initiate a later default load', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const loader = createSavedDatasetLoader({ enabled: true, fetcher: () => pending, commit() { throw new Error('Unexpected commit'); } });
  const loading = loader.catalogue(); loader.cancel();
  release(json({ datasets: [{ id: 'november', label: 'November' }], default: 'november' }));
  assert.equal(await loading, null);
});
