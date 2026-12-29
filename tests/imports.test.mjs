import test from 'node:test';
import assert from 'node:assert/strict';
import { parseImport, reconcileSnapshots } from '../src/imports.mjs';

const envelope = (loans = [], extra = {}) => ({ schema: 'ldc-analysis/v1', source: 'synthetic', complete: true, capturedAt: '2026-01-02', loans, ...extra });
const openLoan = (extra = {}) => ({ id: 'test-loan-1', status: 'OPEN', ...extra });
const parse = (value) => parseImport(JSON.stringify(value));

test('normalizes the three local formats without merging snapshots', () => {
  const rows = [openLoan({ amount: 125, outstanding: 100, attributes: { creditScore: 720 } })];
  for (const input of [
    envelope(rows),
    { schema: 'ldc-portfolio-capture/v1', rows, source: 'synthetic', scope: 'open', complete: false },
    { schema: 'ldc-portfolio-capture/v1', loans: rows },
    { schemaVersion: 1, source: 'synthetic', scope: 'portfolio', rows },
  ]) {
    const output = parse(input);
    assert.equal(output.schemaVersion, 1);
    assert.equal(output.rows[0].amount, 125);
    assert.equal(output.rows[0].interestReceived, null);
    assert.equal(output.rows[0].closureDate, null);
    assert.deepEqual(output.rows[0].cashflows, []);
    assert.deepEqual(output.rows[0].attributes, { creditScore: 720 });
  }
  assert.throws(() => parse({ schemaVersion: 1, rows, snapshots: [] }), /one snapshot/);
  assert.throws(() => parse(envelope(rows, { rows })), /one snapshot/);
  assert.throws(() => parse({ schema: 'ldc-portfolio-capture/v1', rows, loans: rows }), /not both/);
});

test('preserves signed actual cashflows without guessing missing balances or flows', () => {
  const result = parse(envelope([openLoan({
    amount: 200,
    netEarned: -5,
    fees: 5,
    cashflows: [{ date: '2024-02-29', amount: -200 }, { date: '2025-03-01', amount: 205 }],
  })])).rows[0];
  assert.equal(result.netEarned, -5);
  assert.equal(result.netReceived, null);
  assert.deepEqual(result.cashflows, [{ date: '2024-02-29', amount: -200 }, { date: '2025-03-01', amount: 205 }]);
  assert.deepEqual(parse(envelope([openLoan({ amount: 200 })])).rows[0].cashflows, []);
  for (const extra of [{ forecast: true }, { actual: false }, { type: 'FORECAST' }]) {
    assert.throws(() => parse(envelope([openLoan({ cashflows: [{ date: '2025-01-01', amount: 1, ...extra }] })])), /not forecasts/);
  }
});

test('reports completeness, freshness, and missing financial coverage without turning null into zero', () => {
  const output = parse(envelope([openLoan({ amount: 0 }), openLoan({ id: 'test-loan-2' })], { complete: false, capturedAt: null }));
  assert.equal(output.rows[0].amount, 0);
  assert.equal(output.rows[1].amount, null);
  assert.ok(output.warnings.some((item) => item.includes('amount coverage: 1/2')));
  assert.ok(output.warnings.some((item) => item.includes('completeness')));
  assert.ok(output.warnings.some((item) => item.includes('freshness')));
  assert.deepEqual(parse(envelope()).rows, []);
});

test('allows only bounded financial attributes and removes all unknown payload fields', () => {
  const attributes = JSON.parse('{"creditScore":700,"riskGrade":"A1","currency":"USD","name":"Synthetic Person","email":"synthetic@example.invalid","phone":"5550100","address":"Synthetic Street","accountId":"synthetic-account","auth":"synthetic-secret","customDimension":"personal","__proto__":{"polluted":true}}');
  const output = parse(envelope([openLoan({ attributes, name: 'Synthetic Person', raw: { token: 'synthetic-secret' } })], { accountId: 'synthetic-account' }));
  assert.deepEqual(output.rows[0].attributes, { creditScore: 700, riskGrade: 'A1', currency: 'USD' });
  assert.equal(Object.hasOwn(output.rows[0], 'name'), false);
  assert.equal(Object.hasOwn(output, 'accountId'), false);
  assert.equal({}.polluted, undefined);
  assert.ok(output.warnings.some((item) => item.includes('removed for privacy')));
  assert.equal(JSON.stringify(output).includes('synthetic-secret'), false);
  assert.throws(() => parse(envelope([openLoan({ attributes: { riskGrade: 'synthetic@example.invalid' } })])), /financial category/);
  assert.throws(() => parse(envelope([openLoan({ attributes: { creditScore: '700' } })])), /finite/);
});

test('rejects duplicate IDs and unsafe or invalid IDs without echoing input', () => {
  assert.throws(() => parse(envelope([openLoan(), openLoan()])), /Duplicate loan IDs/);
  for (const id of ['', ' synthetic ', 'synthetic@example.invalid', '<script>', 'a'.repeat(129), 1, null]) {
    assert.throws(() => parse(envelope([openLoan({ id })])), /opaque loan ID/);
  }
  const secret = 'private-secret@example.invalid';
  assert.throws(() => parse(envelope([openLoan({ id: secret })])), (error) => !error.message.includes(secret));
});

test('validates dates as calendar dates and timezone-aware capture timestamps', () => {
  for (const date of ['2023-02-29', '2024-02-30', '2024-13-01', '2024-1-01', '1899-12-31', '2201-01-01', 20240101]) {
    assert.throws(() => parse(envelope([openLoan({ disbursementDate: date })])), /date/i);
  }
  assert.equal(parse(envelope([], { capturedAt: '2024-02-29T12:30:00+02:00' })).capturedAt, '2024-02-29T10:30:00.000Z');
  for (const capturedAt of ['2024-02-30T12:00:00Z', '2024-02-29T24:00:00Z', '2024-02-29T12:00:00', '2024-02-29T12:00:00+14:01']) {
    assert.throws(() => parse(envelope([], { capturedAt })), /capturedAt/);
  }
  assert.throws(() => parse(envelope([openLoan({ disbursementDate: '2025-02-01', closureDate: '2025-01-01' })])), /precede/);
});

test('rejects nonfinite, coerced, negative balances and out-of-range numbers', () => {
  for (const amount of ['10', true, [], {}, -1, 1_000_000_000_001]) {
    assert.throws(() => parse(envelope([openLoan({ amount })])), /finite/);
  }
  assert.throws(() => parseImport('{"schema":"ldc-analysis/v1","loans":[{"id":"x","status":"OPEN","amount":1e999}]}'), /finite/);
  for (const extra of [{ daysPastDue: 0.5 }, { daysPastDue: 36_601 }, { tenureMonths: 1_201 }, { apr: -1 }, { apr: 1_001 }]) {
    assert.throws(() => parse(envelope([openLoan(extra)])), /supported range/);
  }
});

test('validates all envelope, loan and cashflow containers', () => {
  for (const input of [null, [], 1, 'text', { schema: 'unknown', loans: [] }, { schemaVersion: 2, rows: [] }]) assert.throws(() => parse(input));
  for (const loans of [null, {}, 'text']) assert.throws(() => parse(envelope(loans)), /array/);
  assert.throws(() => parse(envelope([null])), /object/);
  assert.throws(() => parse(envelope([openLoan({ status: 'ACTIVE' })])), /OPEN or CLOSED/);
  assert.throws(() => parse(envelope([], { complete: 'true' })), /complete/);
  assert.throws(() => parse(envelope([], { source: '' })), /source/);
  assert.throws(() => parse(envelope([openLoan({ cashflows: {} })])), /array/);
  for (const flow of [null, {}, { date: '2024-01-01' }, { amount: 1 }]) assert.throws(() => parse(envelope([openLoan({ cashflows: [flow] })])));
  assert.throws(() => parse(envelope([openLoan({ attributes: [] })])), /object/);
  assert.throws(() => parseImport('{"private":"synthetic-secret",'), (error) => error.message === 'Import is not valid JSON.');
  assert.throws(() => parseImport({}), /JSON text/);
});

test('enforces byte, row, flow and attribute limits before excessive processing', () => {
  assert.throws(() => parseImport(' '.repeat(5 * 1024 * 1024 + 1)), /5 MiB/);
  assert.throws(() => parseImport('"' + 'é'.repeat(3 * 1024 * 1024) + '"'), /5 MiB/);
  assert.throws(() => parse(envelope(Array(10_001).fill(openLoan()))), /10,000/);
  const flow = { date: '2025-01-01', amount: 1 };
  assert.throws(() => parse(envelope([openLoan({ cashflows: Array(1_001).fill(flow) })])), /1,000/);
  assert.throws(() => parse(envelope(Array.from({ length: 101 }, (_, i) => openLoan({ id: `loan-${i}`, cashflows: Array(1_000).fill(flow) })))), /100,000/);
  const attributes = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`ignored${i}`, null]));
  assert.throws(() => parse(envelope([openLoan({ attributes })])), /64 attributes/);
});

test('minimized snapshots round-trip with the same financial rows and independent snapshot IDs', () => {
  const first = parse(envelope([openLoan({ amount: 0, cashflows: [{ date: '2025-01-01', amount: 0 }] })]));
  const second = parse(first);
  assert.deepEqual(second.rows, first.rows);
  assert.equal(second.complete, first.complete);
  assert.equal(second.capturedAt, first.capturedAt);
  assert.deepEqual(parse(envelope([openLoan()])).rows[0].id, first.rows[0].id);
});

const observation = (extra = {}) => ({ npa: true, observedAt: '2025-12-31', source: 'servicing-record', ...extra });

test('retains only explicit coarse demographic context and observed outcomes', () => {
  const demographics = { ageBand: '25-34', incomeBand: 'middle', gender: 'female', borrowerType: 'individual', region: 'north' };
  const output = parse(envelope([openLoan({ demographics, outcome: observation(), daysPastDue: 120 })]));
  assert.deepEqual(output.rows[0].demographics, demographics);
  assert.deepEqual(output.rows[0].outcome, observation());
  assert.deepEqual(parse(output).rows, output.rows);
  const unknown = parse(envelope([openLoan({ demographics: { ageBand: null, gender: 'unknown' }, outcome: observation({ npa: null }) })])).rows[0];
  assert.deepEqual(unknown.demographics, { ageBand: null, gender: 'unknown' });
  assert.equal(unknown.outcome.npa, null);
  const missing = parse(envelope([openLoan({ daysPastDue: 120 })])).rows[0];
  assert.equal(Object.hasOwn(missing, 'demographics'), false);
  assert.equal(Object.hasOwn(missing, 'outcome'), false);
});

test('strips direct identifiers and exact personal detail from context', () => {
  const output = parse(envelope([openLoan({
    demographics: { ageBand: '35-44', name: 'Synthetic Person', email: 'synthetic@example.invalid', phone: '5550100', dateOfBirth: '1985-01-01', address: 'Synthetic Street', age: 40, income: 54321 },
    outcome: observation({ name: 'Synthetic Person', email: 'synthetic@example.invalid' }),
  })]));
  assert.deepEqual(output.rows[0].demographics, { ageBand: '35-44' });
  assert.deepEqual(output.rows[0].outcome, observation());
  for (const secret of ['Synthetic Person', 'synthetic@example.invalid', '5550100', '1985-01-01', 'Synthetic Street', '54321']) assert.equal(JSON.stringify(output).includes(secret), false);
  assert.ok(output.warnings.some((item) => item.includes('removed for privacy')));
});

test('rejects fine-grained categories, invalid outcomes and missing observation metadata', () => {
  for (const demographics of [[], 'unknown', { ageBand: '37' }, { incomeBand: 54321 }, { gender: true }, { region: 'Synthetic Street' }]) {
    assert.throws(() => parse(envelope([openLoan({ demographics })])));
  }
  for (const outcome of [[], {}, observation({ npa: 'true' }), observation({ observedAt: null }), observation({ source: undefined }), observation({ source: '' }), observation({ source: 'x'.repeat(121) })]) {
    assert.throws(() => parse(envelope([openLoan({ outcome })])));
  }
  for (const observedAt of ['2025-02-29', '2025-13-01', '2025-01-01T00:00:00Z', 20250101]) {
    assert.throws(() => parse(envelope([openLoan({ outcome: observation({ observedAt }) })])), /date/i);
  }
});

test('excludes predicted NPA and never promotes DPD or risk scores into observations', () => {
  for (const extra of [{ predicted: true }, { forecast: true }, { actual: false }, { observed: false }, { type: 'PREDICTED' }, { source: 'model prediction' }, { source: 'DPD proxy' }]) {
    const output = parse(envelope([openLoan({ outcome: observation(extra), daysPastDue: 180, attributes: { defaultProbability: 0.9 }, predictedNpa: true })]));
    assert.equal(Object.hasOwn(output.rows[0], 'outcome'), false);
    assert.equal(Object.hasOwn(output.rows[0], 'predictedNpa'), false);
    assert.ok(output.warnings.some((item) => item.includes('excluded')));
  }
  assert.equal(parse(envelope([openLoan({ outcome: observation({ npa: false }) })])).rows[0].outcome.npa, false);
});

test('reconciles selected active and closed parts with source counts but no completeness inference', () => {
  const active = parse(envelope([openLoan({ amount: 100 })], { scope: 'active' }));
  const closed = parse(envelope([openLoan({ id: 'closed-1', status: 'CLOSED', principalReceived: 80 })], { scope: 'closed', complete: false }));
  const output = reconcileSnapshots([active, closed]);
  assert.equal(output.rows.length, 2);
  assert.equal(output.rows[0].amount, 100);
  assert.equal(output.rows[1].principalReceived, 80);
  assert.equal(output.complete, false);
  assert.equal(output.capturedAt, '2026-01-02');
  assert.deepEqual(output.reconciliation, {
    sourceCount: 2, inputCount: 2, uniqueCount: 2, duplicateCount: 0,
    sources: [
      { source: 'synthetic', scope: 'active', capturedAt: '2026-01-02', complete: true, inputCount: 1, uniqueCount: 1, duplicateCount: 0 },
      { source: 'synthetic', scope: 'closed', capturedAt: '2026-01-02', complete: false, inputCount: 1, uniqueCount: 1, duplicateCount: 0 },
    ],
  });
  assert.equal(reconcileSnapshots([active]).complete, false);
});

test('collapses equivalent repeated rows without summing cumulative money or depending on key order', () => {
  const first = parse(envelope([openLoan({ netReceived: 55, attributes: { creditScore: 700, riskGrade: 'A1' }, demographics: { ageBand: '25-34', gender: null } })]));
  const second = parse(envelope([openLoan({ netReceived: 55, attributes: { riskGrade: 'A1', creditScore: 700 }, demographics: { gender: null, ageBand: '25-34' } })]));
  const output = reconcileSnapshots([first, second]);
  assert.deepEqual(output.rows, first.rows);
  assert.equal(output.rows[0].netReceived, 55);
  assert.equal(output.reconciliation.inputCount, 2);
  assert.equal(output.reconciliation.uniqueCount, 1);
  assert.equal(output.reconciliation.duplicateCount, 1);
  assert.equal(output.reconciliation.sources[1].duplicateCount, 1);
});

test('rejects conflicting repeats in financial values, status, context or observed outcomes', () => {
  const first = parse(envelope([openLoan({ amount: 100, outcome: observation() })]));
  for (const extra of [{ amount: 101 }, { status: 'CLOSED' }, { demographics: { gender: 'unknown' } }, { outcome: observation({ npa: false }) }, { outcome: observation({ source: 'different-record' }) }, { cashflows: [{ date: '2025-01-01', amount: 5 }] }]) {
    const second = parse(envelope([openLoan({ amount: 100, outcome: observation(), ...extra })]));
    assert.throws(() => reconcileSnapshots([first, second]), (error) => /Conflicting repeated loan IDs/.test(error.message) && !error.message.includes('test-loan-1'));
  }
});

test('reconciliation retains unknown metadata and validates selected snapshots', () => {
  const missing = { schemaVersion: 1, rows: [openLoan()] };
  const output = reconcileSnapshots([missing]);
  assert.equal(output.capturedAt, null);
  assert.equal(output.complete, false);
  assert.equal(output.reconciliation.sources[0].complete, false);
  assert.equal(output.reconciliation.sources[0].source, 'local-snapshot');
  assert.ok(output.warnings.some((item) => item.includes('freshness')));
  const dated = parse(envelope([openLoan({ id: 'dated' })]));
  assert.equal(reconcileSnapshots([missing, dated]).capturedAt, null);
  for (const selected of [[], null, [{}], [envelope()], [{ schemaVersion: 1, rows: [], capturedAt: '2025-02-30' }], [{ schemaVersion: 1, rows: [], complete: 'true' }]]) assert.throws(() => reconcileSnapshots(selected));
  assert.throws(() => reconcileSnapshots([{ schemaVersion: 1, rows: [openLoan(), openLoan()] }]), /Duplicate loan IDs/);
});
