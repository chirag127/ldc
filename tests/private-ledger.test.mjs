import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePrivateCrosswalk, filterPrivateLinks, createPrivateLedgerSession, MAX_PRIVATE_IDENTITY_BYTES } from '../src/ui/private-ledger.mjs';
import { parseImport, reconcileSnapshots, canonicalSnapshotContent } from '../src/imports.mjs';

const capturedAt = '2026-10-20T12:00:00.000Z';
function fixture() {
  const snapshot = parseImport(JSON.stringify({ schema: 'ldc-analysis/v1', capturedAt, loans: [
    { id: 'synthetic-a', status: 'OPEN', outstanding: 40, principalReceived: 60, daysPastDue: 12, outcome: { npa: true, observedAt: '2026-10-20', source: 'Synthetic ledger observation' } },
    { id: 'synthetic-b', status: 'CLOSED', outstanding: null, principalReceived: 100, outcome: { npa: false, observedAt: '2026-10-20', source: 'Synthetic ledger observation' } },
  ] }));
  const identity = { schema: 'ldc-private-ledger-links/v1', capturedAt, snapshotContent: canonicalSnapshotContent(snapshot), identityKind: 'exact-source-loan-id', links: [
    { normalizedId: 'synthetic-a', sourceLoanId: 'synthetic-a', sourceRow: 1, sourceBorrowerName: 'Synthetic <borrower>', sourceList: 'Open', sourceStatus: 'NPA', sourceOutstanding: 40, sourcePrincipalReceived: 60, sourceDaysPastDue: 12, sourceReportedNpaAmount: 20, numericEvidence: 'Source zeros may be defaults.' },
    { normalizedId: 'synthetic-b', sourceLoanId: 'synthetic-b', sourceRow: 2, sourceList: 'Closed', sourceStatus: 'Closed', sourceOutstanding: 0, sourcePrincipalReceived: 100, sourceDaysPastDue: 0, sourceReportedNpaAmount: 0 },
  ] };
  return { snapshot, identity };
}
const fileOf = (value) => {
  const text = JSON.stringify(value);
  return { size: new TextEncoder().encode(text).byteLength, text: async () => text };
};

// Entirely synthetic records: no local private identity artifacts are read.
test('exact linkage preserves supplied names and dated evidence without enriching snapshot exports', () => {
  const { snapshot, identity } = fixture();
  const before = JSON.stringify(snapshot);
  const links = parsePrivateCrosswalk(JSON.stringify(identity), snapshot);
  assert.equal(links.get('synthetic-a').capturedAt, capturedAt);
  assert.equal(links.get('synthetic-a').sourceBorrowerName, 'Synthetic <borrower>');
  assert.equal(links.get('synthetic-b').sourceOutstanding, 0);
  assert.equal(snapshot.rows[1].outstanding, null);
  assert.equal(JSON.stringify(snapshot), before);
  assert.equal(JSON.stringify(snapshot).includes('Synthetic <borrower>'), false);
});

test('binding rejects changed principal, dates, cashflows and metadata even when linkage evidence still matches', () => {
  const changes = [
    (value) => { value.rows[0].amount = 101; },
    (value) => { value.rows[0].disbursementDate = '2026-01-01'; },
    (value) => { value.rows[0].closureDate = '2026-10-01'; },
    (value) => { value.rows[0].cashflows = [{ date: '2026-10-01', amount: 20 }]; },
    (value) => { value.rows[0].attributes.creditScore = 700; },
    (value) => { value.scope = 'changed-scope'; },
  ];
  for (const change of changes) {
    const { snapshot, identity } = fixture();
    change(snapshot);
    const changed = parseImport(JSON.stringify(snapshot));
    assert.throws(() => parsePrivateCrosswalk(JSON.stringify(identity), changed), /snapshot content/);
  }
});

test('binding rejects missing, tampered and noncanonical content without discarding previous links', () => {
  for (const mutate of [
    (value) => { delete value.snapshotContent; },
    (value) => { value.snapshotContent += ' '; },
    (value) => { value.snapshotContent = '{}'; },
    (value) => { value.snapshotContent = JSON.parse(value.snapshotContent); },
    (value) => { value.snapshotContent = value.snapshotContent.replace('synthetic-a', 'synthetic-x'); },
  ]) {
    const { snapshot, identity } = fixture();
    const session = createPrivateLedgerSession(() => snapshot);
    session.replace(JSON.stringify(identity));
    const prior = session.entries();
    mutate(identity);
    assert.throws(() => session.replace(JSON.stringify(identity)), /snapshot content/);
    assert.equal(session.entries(), prior);
  }
});

test('canonical binding ignores JSON object key order and regenerated display warnings only', () => {
  const { snapshot, identity } = fixture();
  const reordered = { ...snapshot, rows: snapshot.rows.map((row) => Object.fromEntries(Object.entries(row).reverse())), warnings: ['Regenerated display warning'] };
  assert.equal(parsePrivateCrosswalk(JSON.stringify(identity), reordered).size, 2);
});

test('128-character exact source IDs survive import and private linkage without normalization', () => {
  const { snapshot, identity } = fixture();
  const id = `Exact-${'A'.repeat(122)}`;
  snapshot.rows[0].id = id;
  identity.links[0].normalizedId = id;
  identity.links[0].sourceLoanId = id;
  identity.snapshotContent = canonicalSnapshotContent(snapshot);
  const normalized = parseImport(JSON.stringify(snapshot));
  const link = parsePrivateCrosswalk(JSON.stringify(identity), normalized).get(id);
  assert.equal(link.sourceLoanId, id);
  assert.equal(normalized.rows[0].id, id);
  identity.links[0].sourceLoanId += 'A';
  assert.throws(() => parsePrivateCrosswalk(JSON.stringify(identity), normalized));
});

test('reconciliation survives repeated export/import and never becomes linkable', () => {
  const { snapshot, identity } = fixture();
  const selected = reconcileSnapshots([snapshot, snapshot]);
  let imported = selected;
  for (let index = 0; index < 2; index++) {
    imported = parseImport(JSON.stringify(imported));
    assert.deepEqual(imported.reconciliation, selected.reconciliation);
    assert.equal(imported.complete, false);
    identity.snapshotContent = canonicalSnapshotContent(imported);
    assert.throws(() => parsePrivateCrosswalk(JSON.stringify(identity), imported), /reconciled selections/);
  }
  for (const marker of [null, false, {}, { ...selected.reconciliation, uniqueCount: 0 }]) {
    assert.throws(() => parseImport(JSON.stringify({ ...selected, reconciliation: marker })), /Reconciliation|reconciliation/);
  }
  assert.throws(() => parseImport(JSON.stringify({ ...selected, complete: true })), /completeness/);
});

test('NPA status, positive historical DPD and outstanding filters remain independent and intersect', () => {
  const rows = ['npa', 'dpd', 'outstanding', 'amount', 'none'].map((id) => ({ id }));
  const links = new Map([
    ['npa', { normalizedId: 'npa', sourceStatus: 'NPA', sourceBorrowerName: 'Synthetic Person' }],
    ['dpd', { normalizedId: 'dpd', sourceDaysPastDue: 5 }],
    ['outstanding', { normalizedId: 'outstanding', sourceOutstanding: 100 }],
    ['amount', { normalizedId: 'amount', sourceReportedNpaAmount: 10 }],
    ['none', { normalizedId: 'none', sourceOutstanding: 0, sourceDaysPastDue: 0 }],
  ]);
  const ids = (filters) => filterPrivateLinks(rows, links, filters).map((link) => link.normalizedId);
  assert.deepEqual(ids({ npa: true }), ['npa']);
  assert.deepEqual(ids({ dpd: true }), ['dpd']);
  assert.deepEqual(ids({ outstanding: true }), ['outstanding']);
  assert.deepEqual(ids({ npa: true, outstanding: true }), []);
  assert.deepEqual(ids({ search: 'synthetic person' }), ['npa']);
  assert.deepEqual(ids({ search: 'OUTSTANDING' }), ['outstanding']);
});

test('crosswalk rejects other captures, missing/unknown/duplicate IDs and inconsistent evidence atomically', () => {
  const mutations = [
    (value) => { value.capturedAt = '2026-10-21T12:00:00.000Z'; },
    (value) => { value.links[1].normalizedId = 'unknown'; },
    (value) => { value.links[1].normalizedId = value.links[0].normalizedId; },
    (value) => { value.links.pop(); },
    (value) => { value.links[1].sourceRow = 1; },
    (value) => { value.links[0].sourceLoanId = 'another-loan'; },
    (value) => { value.identityKind = 'snapshot-local-observation-not-loan-identity'; },
    (value) => { value.links[0].identityKind = 'snapshot-local-observation-not-loan-identity'; },
    (value) => { value.links[0].sourceStatus = 'Active'; },
    (value) => { value.links[0].sourceList = 'Closed'; },
    (value) => { value.links[0].sourceOutstanding = 41; },
    (value) => { value.links[0].sourceBorrowerName = {}; },
    (value) => { value.links[0].sourceReportedNpaAmount = '20'; },
    (value) => { value.links[0].numericEvidence = []; },
    (value) => { value.links[0].unexpectedIdentity = 'not allowed'; },
    (value) => { value.links[0].sourcePrincipalReceived = 1e13; },
  ];
  for (const mutate of mutations) {
    const { snapshot, identity } = fixture();
    const session = createPrivateLedgerSession(() => snapshot);
    session.replace(JSON.stringify(identity));
    const prior = session.entries();
    const before = JSON.stringify(snapshot);
    mutate(identity);
    assert.throws(() => session.replace(JSON.stringify(identity)));
    assert.equal(session.entries(), prior);
    assert.equal(JSON.stringify(snapshot), before);
  }
  const { snapshot, identity } = fixture();
  assert.throws(() => parsePrivateCrosswalk(JSON.stringify(identity), { ...snapshot, reconciliation: {} }), /dated snapshot/);
});

test('converter UTC timestamp precision normalizes while different instants and invalid dates reject', () => {
  const { snapshot, identity } = fixture();
  identity.capturedAt = '2026-10-20T12:00:00Z';
  assert.equal(parsePrivateCrosswalk(JSON.stringify(identity), snapshot).get('synthetic-a').capturedAt, capturedAt);
  identity.capturedAt = '2026-10-20T12:00:00.0Z';
  assert.equal(parsePrivateCrosswalk(JSON.stringify(identity), snapshot).get('synthetic-a').capturedAt, capturedAt);
  for (const invalid of ['2026-10-20T12:00:00.001Z', '2026-02-30T12:00:00Z', '2026-10-20', null]) {
    identity.capturedAt = invalid;
    assert.throws(() => parsePrivateCrosswalk(JSON.stringify(identity), snapshot));
  }
});

test('private envelope accepts the UTF-8 byte boundary but not one byte more', async () => {
  const { snapshot, identity } = fixture();
  identity.links[0].sourceBorrowerName = 'Synthetic é borrower';
  const text = JSON.stringify(identity);
  const boundary = text + ' '.repeat(MAX_PRIVATE_IDENTITY_BYTES - Buffer.byteLength(text));
  assert.ok(boundary.length < MAX_PRIVATE_IDENTITY_BYTES, 'multibyte name distinguishes bytes from characters');
  assert.equal(Buffer.byteLength(boundary), MAX_PRIVATE_IDENTITY_BYTES);
  assert.equal(parsePrivateCrosswalk(boundary, snapshot).get('synthetic-a').sourceBorrowerName, 'Synthetic é borrower');
  const session = createPrivateLedgerSession(() => snapshot);
  assert.equal(await session.load({ size: MAX_PRIVATE_IDENTITY_BYTES, text: async () => boundary }), true);
  const prior = session.entries();
  assert.throws(() => parsePrivateCrosswalk(`${boundary} `, snapshot), /10 MiB/);
  await assert.rejects(session.load({ size: MAX_PRIVATE_IDENTITY_BYTES + 1, text: () => assert.fail('Oversized file must not be read') }), /10 MiB/);
  await assert.rejects(session.load({ size: 1, text: async () => `${boundary} ` }), /10 MiB/);
  assert.equal(session.entries(), prior);
});

test('snapshot bytes and private row counts retain their smaller limits', () => {
  const { snapshot, identity } = fixture();
  assert.throws(() => parsePrivateCrosswalk('é'.repeat(MAX_PRIVATE_IDENTITY_BYTES / 2 + 1), snapshot), /10 MiB/);
  const oversizedContent = { ...identity, snapshotContent: 'é'.repeat(5 * 1024 * 1024 / 2 + 1) };
  assert.ok(Buffer.byteLength(JSON.stringify(oversizedContent)) < MAX_PRIVATE_IDENTITY_BYTES);
  assert.throws(() => parsePrivateCrosswalk(JSON.stringify(oversizedContent), snapshot), /snapshot content/);
  const snapshotText = JSON.stringify(snapshot);
  const snapshotBoundary = snapshotText + ' '.repeat(5 * 1024 * 1024 - Buffer.byteLength(snapshotText));
  assert.equal(parseImport(snapshotBoundary).rows.length, 2);
  assert.throws(() => parseImport(`${snapshotBoundary} `), /5 MiB/);
  identity.links = Array(10001).fill(identity.links[0]);
  assert.throws(() => parsePrivateCrosswalk(JSON.stringify(identity), snapshot), /10,000/);
});

test('November observations cannot be promoted into borrower or stable loan identity', () => {
  const id = `observation:${'a'.repeat(24)}:1`;
  const snapshot = parseImport(JSON.stringify({ schema: 'ldc-analysis/v1', capturedAt, loans: [{ id, status: 'OPEN', outstanding: 10, principalReceived: 0 }] }));
  const identity = { schema: 'ldc-private-ledger-links/v1', capturedAt, snapshotContent: canonicalSnapshotContent(snapshot), identityKind: 'snapshot-local-observation-not-loan-identity', links: [{ normalizedId: id, sourceLoanId: null, sourceRow: 1, identityKind: 'snapshot-local-observation-not-loan-identity', sourceList: 'OPEN', sourceOutstanding: 10, sourcePrincipalReceived: 0, sourceReportedNpaAmount: 0, sourceReportedNpaRecovered: null }] };
  assert.equal(parsePrivateCrosswalk(JSON.stringify(identity), snapshot).get(id).sourceLoanId, null);
  for (const extra of [{ sourceLoanId: id }, { sourceBorrowerName: 'Synthetic name' }, { sourceRow: 2 }, { sourceStatus: 'NPA' }]) {
    const invalid = structuredClone(identity);
    Object.assign(invalid.links[0], extra);
    assert.throws(() => parsePrivateCrosswalk(JSON.stringify(invalid), snapshot));
  }
});

test('invalid replacement and read failures preserve valid links', async () => {
  const { snapshot, identity } = fixture();
  const session = createPrivateLedgerSession(() => snapshot);
  assert.equal(await session.load(fileOf(identity)), true);
  const prior = session.entries();
  identity.links[1].sourceLoanId = 'wrong';
  await assert.rejects(session.load(fileOf(identity)));
  assert.equal(session.entries(), prior);
  await assert.rejects(session.load({ size: 1, text: async () => { throw new Error('Synthetic private path or identity'); } }), (error) => {
    assert.match(error.message, /could not be read/);
    assert.equal(error.message.includes('Synthetic private path or identity'), false);
    return true;
  });
  assert.equal(session.entries(), prior);
  await assert.rejects(session.load({ size: MAX_PRIVATE_IDENTITY_BYTES + 1, text: () => assert.fail('Oversized file must not be read') }), /10 MiB/);
  assert.equal(session.entries(), prior);
});

test('a rejected newer replacement invalidates an older read without losing valid private links', async () => {
  const { snapshot, identity } = fixture();
  const session = createPrivateLedgerSession(() => snapshot);
  session.replace(JSON.stringify(identity));
  const prior = session.entries();
  let resolveRead;
  const pending = session.load({ size: 1, text: () => new Promise((resolve) => { resolveRead = resolve; }) });
  const invalid = structuredClone(identity);
  invalid.links[0].sourceLoanId = 'wrong-synthetic-id';
  assert.throws(() => session.replace(JSON.stringify(invalid)));
  const older = structuredClone(identity);
  older.links[0].sourceBorrowerName = 'Stale synthetic name';
  resolveRead(JSON.stringify(older));
  assert.equal(await pending, false);
  assert.equal(session.entries(), prior);
  assert.equal(session.entries().get('synthetic-a').sourceBorrowerName, 'Synthetic <borrower>');
});

test('exact IDs are not trimmed or case-folded and converter-supplied empty names remain supplied', () => {
  const { snapshot, identity } = fixture();
  identity.links[0].sourceBorrowerName = '';
  assert.equal(parsePrivateCrosswalk(JSON.stringify(identity), snapshot).get('synthetic-a').sourceBorrowerName, '');
  for (const invalidId of [' synthetic-a', 'synthetic-a ', 'SYNTHETIC-A']) {
    const invalid = structuredClone(identity);
    invalid.links[0].normalizedId = invalidId;
    invalid.links[0].sourceLoanId = invalidId;
    assert.throws(() => parsePrivateCrosswalk(JSON.stringify(invalid), snapshot));
  }
});

test('a cancelled read failure is silent and retains the previous private links', async () => {
  const { snapshot, identity } = fixture();
  const session = createPrivateLedgerSession(() => snapshot);
  session.replace(JSON.stringify(identity));
  const prior = session.entries();
  let rejectRead;
  const pending = session.load({ size: 1, text: () => new Promise((resolve, reject) => { rejectRead = reject; }) });
  session.cancel();
  rejectRead(new Error('Synthetic private path'));
  assert.equal(await pending, false);
  assert.equal(session.entries(), prior);
});

test('cancel, clear, snapshot replacement and newer imports prevent stale asynchronous commits', async () => {
  for (const reason of ['cancel', 'clear', 'replace', 'newer']) {
    const fixtureValue = fixture();
    let snapshot = fixtureValue.snapshot;
    const { identity } = fixtureValue;
    const session = createPrivateLedgerSession(() => snapshot);
    await session.load(fileOf(identity));
    let resolveRead;
    const pending = session.load({ size: 1, text: () => new Promise((resolve) => { resolveRead = resolve; }) });
    if (reason === 'replace') snapshot = fixture().snapshot;
    else if (reason === 'newer') {
      const next = structuredClone(identity);
      next.links[0].sourceBorrowerName = 'New synthetic name';
      await session.load(fileOf(next));
    } else if (reason === 'cancel') session.cancel();
    else session.clear();
    resolveRead(JSON.stringify(identity));
    assert.equal(await pending, false);
    if (reason === 'newer') assert.equal(session.entries().get('synthetic-a').sourceBorrowerName, 'New synthetic name');
    else if (reason === 'cancel') assert.equal(session.entries().get('synthetic-a').sourceBorrowerName, 'Synthetic <borrower>');
    else assert.equal(session.entries().size, 0);
  }
});
