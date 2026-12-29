import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { convertCurrent, convertHistory, convertFiles, readBoundedJson, MAX_PRIVATE_IDENTITY_BYTES } from '../scripts/convert-local-portfolio.mjs';
import { parseImport, canonicalSnapshotContent } from '../src/imports.mjs';
import { parsePrivateCrosswalk, MAX_PRIVATE_IDENTITY_BYTES as BROWSER_MAX_PRIVATE_IDENTITY_BYTES } from '../src/ui/private-ledger.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function current(rows = [{ list: 'OPEN', amount: 100, pos: 75, principalReceived: 25, interest: 2, fee: 1, netReceived: 26, tenure: 6, repay: 'MONTHLY', disbursementDate: '2026-11-01' }]) {
  const source = { kind: 'offline-private-export', firstCapturedAt: '2026-11-30T08:00:00.000Z', lastCapturedAt: '2026-11-30T08:01:00.000Z' };
  const input = { schemaVersion: 1, source, scope: 'captured-investment-type-only', rows };
  const coverage = Object.fromEntries(['open', 'closed'].map((list) => {
    const count = rows.filter((row) => row.list === list.toUpperCase()).length;
    return [list, { expected: count, capturedUnique: count, missing: 0 }];
  }));
  const summary = { schemaVersion: 1, source: { ...source }, scope: input.scope, complete: true, identityVerified: false, expected: rows.length, capturedUnique: rows.length, missing: 0, duplicateRows: 0, duplicatePages: 0, conflictingRows: 0, positionConflicts: 0, coverage };
  return [input, summary];
}
function history(overrides = {}) {
  const dictionaries = { listType: ['Closed', 'Open'], status: ['NPA', 'Closed', 'Active'], gender: ['Unknown', 'Female', 'Male', 'Other'] };
  const records = [
    { id: 'synthetic-A', name: 'Synthetic Person', listType: 1, status: 2, age: 0, gender: 0, amount: 100, pos: 0, principalRec: 0, interestRec: 0, fee: 0, tenure: 1, dpd: 0, bureau: null, score: 0, disb: null, npaAmount: 0, ...overrides },
    { id: 'synthetic-B', name: 'Synthetic Person', listType: 0, status: 0, age: 35, gender: 1, amount: 200, pos: 125, principalRec: 75, interestRec: 3, fee: 1, tenure: 6, dpd: 150, bureau: 700, score: 750, disb: '2026-01-01', npaAmount: 125 },
    { id: 'synthetic-C', name: 'Synthetic Other', listType: 0, status: 1, age: 25, gender: 2, amount: 100, pos: 0, principalRec: 100, interestRec: 5, fee: 1, tenure: 6, dpd: 0, bureau: 710, score: 760, disb: '2026-01-01', npaAmount: 0 },
  ];
  const columns = [...new Set(records.flatMap(Object.keys))];
  const input = { schemaVersion: 3, generatedAt: '2026-10-20T12:00:00.000Z', asOf: '2026-10-20', columns, rows: records.map((row) => columns.map((key) => row[key] ?? null)) };
  const meta = { schemaVersion: 3, generatedAt: input.generatedAt, asOf: input.asOf, counts: { loans: 3, active: 1, closed: 2, npa: 1 }, dictionaries, columns: columns.map((key) => ({ key })) };
  return [input, meta];
}

test('current mappings preserve actual zero, unknowns and closed-only earnings without inferring default', () => {
  const [input, summary] = current([{ list: 'OPEN', amount: 100, pos: 0, principalReceived: 100, interest: null, fee: 0, tenure: null, netEarned: 500, repay: null, disbursementDate: null, npaAmount: 10 }, { list: 'CLOSED', amount: 100, netEarned: -10, repay: 'DAILY' }]);
  const result = convertCurrent(input, summary);
  assert.equal(result.snapshot.loans[0].outstanding, 0);
  assert.equal(result.snapshot.loans[0].interestReceived, null);
  assert.equal(result.snapshot.loans[0].netEarned, null);
  assert.equal(result.snapshot.loans[1].netEarned, -10);
  assert.equal(result.snapshot.loans[1].attributes.repaymentFrequency, 'daily');
  assert.equal(result.snapshot.loans[0].outcome, undefined);
  assert.equal(result.snapshot.loans[0].cashflows, undefined);
  assert.equal(result.snapshot.complete, false);
  assert.equal(result.identity.links[0].sourceLoanId, null);
  assert.match(result.identity.identityKind, /not-loan-identity/);
  assert.equal(result.identity.links[0].sourceReportedNpaAmount, 10);
  const normalized = parseImport(JSON.stringify(result.snapshot));
  assert.equal(normalized.rows.length, 2);
  assert.equal(result.identity.snapshotContent, canonicalSnapshotContent(normalized));
  assert.equal(parsePrivateCrosswalk(JSON.stringify(result.identity), normalized).size, 2);
});

test('identical unidentified rows remain distinct observations within exactly one snapshot', () => {
  const row = { list: 'OPEN', amount: 100 };
  const args = current([row, { ...row }]);
  const first = convertCurrent(...args);
  assert.notEqual(first.snapshot.loans[0].id, first.snapshot.loans[1].id);
  assert.equal(first.snapshot.loans[0].id, convertCurrent(...args).snapshot.loans[0].id);
  args[0].rows[0].amount = 101;
  assert.notEqual(first.snapshot.loans[0].id, convertCurrent(...args).snapshot.loans[0].id);
});

test('historical dictionaries decode independently of code order and list membership controls status', () => {
  const result = convertHistory(...history());
  assert.deepEqual(result.snapshot.loans.map((row) => row.status), ['OPEN', 'CLOSED', 'CLOSED']);
  assert.deepEqual(result.snapshot.loans.map((row) => row.outcome.npa), [null, true, false]);
  assert.equal(result.snapshot.loans[1].outcome.observedAt, '2026-10-20');
  assert.match(result.snapshot.loans[1].outcome.source, /Historical/);
  assert.equal(result.snapshot.loans[1].demographics.gender, 'female');
  assert.equal(result.snapshot.loans[1].demographics.ageBand, '35-44');
  assert.equal(result.snapshot.loans[0].demographics.ageBand, 'unknown');
  assert.equal(result.snapshot.loans[0].outstanding, null);
  assert.equal(result.snapshot.loans[0].tenureMonths, null);
  assert.equal(result.snapshot.loans[0].daysPastDue, null);
  assert.equal(result.snapshot.loans[1].daysPastDue, 150);
  assert.equal(result.identity.links[0].sourceOutstanding, 0);
  assert.equal(result.identity.links[0].sourceBorrowerName, 'Synthetic Person');
  assert.equal(result.identity.links[0].sourceLoanId, result.snapshot.loans[0].id);
  assert.match(result.identity.links[0].numericEvidence, /defaults/);
  assert.equal(result.snapshot.loans[1].closureDate, undefined);
  assert.equal(result.snapshot.loans[1].apr, undefined);
});

test('private identity linkage is separate from allowlisted analytics and arbitrary metadata is dropped', () => {
  const result = convertHistory(...history({ phone: 'synthetic-private-phone', email: 'synthetic@example.invalid', borrowerKey: 'unsafe-proxy', profession: 0, grade: 2, netProfit: 999, xirrContractual: 99, cashflows: [{ amount: 100, date: '2026-01-01' }] }));
  const analytics = JSON.stringify(result.snapshot);
  for (const forbidden of ['Synthetic Person', 'phone', 'email', 'borrowerKey', 'unsafe-proxy', 'profession', 'grade', 'netProfit', 'xirrContractual', 'cashflows']) assert.equal(analytics.includes(forbidden), false);
  const identity = JSON.stringify(result.identity);
  assert.equal(identity.includes('Synthetic Person'), true);
  assert.equal(identity.includes('synthetic-private-phone'), false);
  assert.equal(identity.includes('synthetic@example.invalid'), false);
  assert.equal(result.snapshot.loans.length, 3, 'same borrower name does not deduplicate loans');
});

test('historical converter binds the full normalized snapshot and preserves 128-character source IDs', () => {
  const id = `Exact-${'A'.repeat(122)}`;
  const result = convertHistory(...history({ id }));
  const normalized = parseImport(JSON.stringify(result.snapshot));
  assert.equal(result.identity.snapshotContent, canonicalSnapshotContent(normalized));
  const links = parsePrivateCrosswalk(JSON.stringify(result.identity), normalized);
  assert.equal(links.get(id).sourceLoanId, id);
  for (const change of [
    (row) => { row.amount += 1; },
    (row) => { row.disbursementDate = '2026-01-02'; },
    (row) => { row.cashflows = [{ date: '2026-02-01', amount: 1 }]; },
  ]) {
    const changed = structuredClone(result.snapshot);
    change(changed.loans[0]);
    assert.throws(() => parsePrivateCrosswalk(JSON.stringify(result.identity), parseImport(JSON.stringify(changed))), /snapshot content/);
  }
});

test('duplicate exact historical identities and invalid categorical codes fail closed', () => {
  assert.throws(() => convertHistory(...history({ id: 'synthetic-B' })), /Duplicate/);
  assert.throws(() => convertHistory(...history({ listType: 90 })), /categorical/);
  assert.throws(() => convertHistory(...history({ gender: 90 })), /categorical/);
  assert.throws(() => convertHistory(...history({ status: null })), /status category/);
});

test('mismatched companion captures, list coverage, columns and category counts are rejected', () => {
  const [input, summary] = current();
  assert.throws(() => convertCurrent(input, { ...summary, source: { ...summary.source, lastCapturedAt: '2026-11-30T07:00:00.000Z' } }), /mismatch/);
  assert.throws(() => convertCurrent(input, { ...summary, capturedUnique: 0 }), /coverage mismatch/);
  assert.throws(() => convertCurrent(input, { ...summary, coverage: { ...summary.coverage, open: { expected: 0, capturedUnique: 0, missing: 0 } } }), /coverage mismatch/);
  const [historical, meta] = history();
  assert.throws(() => convertHistory(historical, { ...meta, asOf: '2026-10-21' }), /metadata mismatch/);
  assert.throws(() => convertHistory(historical, { ...meta, columns: [] }), /column metadata mismatch/);
  assert.throws(() => convertHistory(historical, { ...meta, counts: { ...meta.counts, npa: 0 } }), /category counts mismatch/);
});

test('oversized inputs and unsafe values are rejected without source values in errors', () => {
  const [input, summary] = current();
  assert.throws(() => convertCurrent({ ...input, rows: Array(10_001).fill({ list: 'OPEN' }) }, summary), /oversized/);
  assert.throws(() => convertCurrent({ ...input, rows: [{ list: 'OPEN', amount: 'private-invalid-value' }] }, summary), (error) => !error.message.includes('private-invalid-value'));
  assert.throws(() => convertCurrent({ ...input, rows: [{ list: 'OPEN', disbursementDate: '2026-02-30' }] }, summary), /date/);
});

test('file conversion publishes one immutable generation and leaves sources and earlier outputs untouched', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ldc-conversion-'));
  const stem = `synthetic-conversion-${randomUUID()}`;
  const output = path.join(root, '.runtime', 'imports', stem);
  const nextOutput = `${output}-next`;
  const input = path.join(directory, 'source.json');
  const companion = path.join(directory, 'summary.json');
  const args = current();
  const sourceText = JSON.stringify(args[0]);
  const companionText = JSON.stringify(args[1]);
  fs.writeFileSync(input, sourceText);
  fs.writeFileSync(companion, companionText);
  const legacy = `${output}.json`;
  try {
    assert.throws(() => convertFiles({ format: 'current', input, companion, output: path.join(directory, 'output') }), /under .runtime/);
    assert.throws(() => convertFiles({ format: 'current', input: 'source.json', companion, output }), /absolute/);
    const receipt = convertFiles({ format: 'current', input, companion, output });
    fs.writeFileSync(legacy, 'existing legacy output');
    assert.equal(receipt.generation, stem);
    assert.equal(receipt.output, `${stem}/snapshot.json`);
    assert.equal(receipt.identity, `${stem}/identity.json`);
    assert.equal(receipt.provenance, `${stem}/provenance.json`);
    assert.equal(receipt.counts.records, 1);
    assert.equal(fs.readFileSync(input, 'utf8'), sourceText);
    assert.equal(fs.readFileSync(companion, 'utf8'), companionText);
    const snapshotPath = path.join(output, 'snapshot.json');
    const snapshot = readBoundedJson(snapshotPath);
    const identity = readBoundedJson(path.join(output, 'identity.json'));
    const provenance = readBoundedJson(path.join(output, 'provenance.json'));
    const prior = fs.readdirSync(output).map((name) => [name, fs.readFileSync(path.join(output, name), 'utf8')]);
    assert.equal(snapshot.loans[0].id, identity.links[0].normalizedId);
    assert.equal(parsePrivateCrosswalk(JSON.stringify(identity), parseImport(JSON.stringify(snapshot))).size, 1);
    assert.equal(provenance.inputs.snapshot, input);
    assert.equal(provenance.sourceIdentityVerified, false);
    assert.ok(provenance.limitations.some((entry) => entry.includes('never join')));
    assert.equal(JSON.stringify(receipt).includes(snapshot.loans[0].id), false);
    assert.throws(() => convertFiles({ format: 'current', input, companion, output }), /already exists/);
    args[0].rows[0].amount = 101;
    fs.writeFileSync(input, JSON.stringify(args[0]));
    convertFiles({ format: 'current', input, companion, output: nextOutput });
    for (const [name, text] of prior) assert.equal(fs.readFileSync(path.join(output, name), 'utf8'), text);
    assert.equal(fs.readFileSync(legacy, 'utf8'), 'existing legacy output');
    assert.equal(readBoundedJson(path.join(nextOutput, 'snapshot.json')).loans[0].amount, 101);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(output).mode & 0o777, 0o700);
      assert.equal(fs.statSync(snapshotPath).mode & 0o777, 0o600);
    }
    const oversized = path.join(directory, 'oversized.json');
    const boundaryValue = { synthetic: 'é' };
    const boundaryText = JSON.stringify(boundaryValue);
    const boundary = boundaryText + ' '.repeat(5 * 1024 * 1024 - Buffer.byteLength(boundaryText));
    assert.ok(boundary.length < 5 * 1024 * 1024);
    fs.writeFileSync(oversized, boundary);
    assert.deepEqual(readBoundedJson(oversized), boundaryValue);
    fs.appendFileSync(oversized, ' ');
    assert.throws(() => readBoundedJson(oversized), /5 MiB/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
    fs.rmSync(nextOutput, { recursive: true, force: true });
    fs.rmSync(legacy, { force: true });
  }
});

test('a private generation accepts exactly 10 MiB and rejects one extra byte without publication', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ldc-envelope-'));
  const output = path.join(root, '.runtime', 'imports', `synthetic-envelope-${randomUUID()}`);
  const oversizedOutput = `${output}-oversized`;
  const input = path.join(directory, 'source.json');
  const companion = path.join(directory, 'metadata.json');
  const [source, metadata] = history();
  const template = source.rows[0];
  const idIndex = source.columns.indexOf('id');
  const nameIndex = source.columns.indexOf('name');
  source.rows = Array.from({ length: 6000 }, (_, index) => {
    const row = [...template];
    row[idIndex] = `synthetic-envelope-${index}`;
    row[nameIndex] = '';
    return row;
  });
  metadata.counts = { loans: source.rows.length, active: source.rows.length, closed: 0, npa: 0 };
  const baseBytes = Buffer.byteLength(JSON.stringify(convertHistory(source, metadata).identity));
  assert.ok(baseBytes > 5 * 1024 * 1024 && baseBytes < MAX_PRIVATE_IDENTITY_BYTES);
  let remaining = MAX_PRIVATE_IDENTITY_BYTES - baseBytes;
  for (const row of source.rows) {
    const bytes = Math.min(remaining, 1024);
    row[nameIndex] = 'é'.repeat(Math.floor(bytes / 2)) + (bytes % 2 ? 'a' : '');
    remaining -= bytes;
  }
  assert.equal(remaining, 0, 'bounded synthetic names can fill the envelope exactly');
  const sourceText = JSON.stringify(source);
  const companionText = JSON.stringify(metadata);
  try {
    assert.equal(MAX_PRIVATE_IDENTITY_BYTES, BROWSER_MAX_PRIVATE_IDENTITY_BYTES);
    assert.ok(Buffer.byteLength(sourceText) <= 5 * 1024 * 1024);
    fs.writeFileSync(input, sourceText);
    fs.writeFileSync(companion, companionText);
    const receipt = convertFiles({ format: 'history', input, companion, output });
    const snapshotText = fs.readFileSync(path.join(output, 'snapshot.json'), 'utf8');
    const identityText = fs.readFileSync(path.join(output, 'identity.json'), 'utf8');
    assert.ok(Buffer.byteLength(snapshotText) <= 5 * 1024 * 1024);
    assert.ok(Buffer.byteLength(identityText) > 5 * 1024 * 1024);
    assert.equal(Buffer.byteLength(identityText), MAX_PRIVATE_IDENTITY_BYTES);
    assert.ok(identityText.length < MAX_PRIVATE_IDENTITY_BYTES, 'UTF-8 bytes, not characters, set the envelope limit');
    const snapshot = parseImport(snapshotText);
    const identity = JSON.parse(identityText);
    assert.equal(identity.snapshotContent, canonicalSnapshotContent(snapshot));
    const links = parsePrivateCrosswalk(identityText, snapshot);
    assert.equal(receipt.counts.records, source.rows.length);
    assert.deepEqual([...links.keys()], source.rows.map((row) => row[idIndex]));
    assert.equal(links.get(source.rows[0][idIndex]).sourceBorrowerName, source.rows[0][nameIndex]);
    assert.equal(fs.readFileSync(input, 'utf8'), sourceText);
    assert.equal(fs.readFileSync(companion, 'utf8'), companionText);
    const extraRow = source.rows.find((row) => row[nameIndex].length < 512);
    assert.ok(extraRow, 'one synthetic name has room for the extra byte');
    extraRow[nameIndex] += 'a';
    const oversizedSourceText = JSON.stringify(source);
    fs.writeFileSync(input, oversizedSourceText);
    assert.throws(() => convertFiles({ format: 'history', input, companion, output: oversizedOutput }), /10 MiB/);
    assert.equal(fs.existsSync(oversizedOutput), false);
    assert.equal(fs.existsSync(`${oversizedOutput}.lock`), false);
    assert.equal(fs.readFileSync(path.join(output, 'identity.json'), 'utf8'), identityText);
    assert.equal(fs.readFileSync(input, 'utf8'), oversizedSourceText);
    assert.equal(fs.readFileSync(companion, 'utf8'), companionText);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
    fs.rmSync(oversizedOutput, { recursive: true, force: true });
  }
});

test('failed atomic publication exposes no new generation and preserves existing originals and outputs', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ldc-publication-'));
  const stem = `synthetic-publication-${randomUUID()}`;
  const output = path.join(root, '.runtime', 'imports', stem);
  const earlier = `${output}-earlier`;
  const input = path.join(directory, 'source.json');
  const companion = path.join(directory, 'summary.json');
  const [source, summary] = current();
  const sourceText = JSON.stringify(source);
  const companionText = JSON.stringify(summary);
  fs.writeFileSync(input, sourceText);
  fs.writeFileSync(companion, companionText);
  let staged;
  let attempted = false;
  let rename;
  try {
    convertFiles({ format: 'current', input, companion, output: earlier });
    const prior = fs.readdirSync(earlier).map((name) => [name, fs.readFileSync(path.join(earlier, name), 'utf8')]);
    rename = t.mock.method(fs, 'renameSync', (from, to) => {
      attempted = true;
      staged = from;
      assert.equal(to, output);
      assert.equal(fs.existsSync(output), false);
      assert.deepEqual(fs.readdirSync(from).sort(), ['identity.json', 'provenance.json', 'snapshot.json']);
      const snapshot = parseImport(fs.readFileSync(path.join(from, 'snapshot.json'), 'utf8'));
      assert.equal(parsePrivateCrosswalk(fs.readFileSync(path.join(from, 'identity.json'), 'utf8'), snapshot).size, 1);
      throw Object.assign(new Error('Synthetic publication failure'), { code: 'EACCES' });
    });
    syncBuiltinESMExports();
    assert.throws(() => convertFiles({ format: 'current', input, companion, output }), /Synthetic publication failure/);
    assert.equal(attempted, true);
    assert.equal(fs.existsSync(output), false);
    assert.equal(fs.existsSync(staged), false);
    assert.equal(fs.existsSync(`${output}.lock`), false);
    assert.equal(fs.readFileSync(input, 'utf8'), sourceText);
    assert.equal(fs.readFileSync(companion, 'utf8'), companionText);
    for (const [name, text] of prior) assert.equal(fs.readFileSync(path.join(earlier, name), 'utf8'), text);
  } finally {
    rename?.mock.restore();
    syncBuiltinESMExports();
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(output, { recursive: true, force: true });
    fs.rmSync(earlier, { recursive: true, force: true });
  }
});
