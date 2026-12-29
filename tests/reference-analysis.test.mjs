import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReferenceCharts } from '../src/reference-analysis.mjs';
import { analyze } from '../src/analysis.mjs';

const asOf = '2026-12-29';
const loan = (overrides = {}) => ({ status: 'CLOSED', amount: 1000, outstanding: 0, fees: 0, netEarned: 20, netReceived: 1020, principalReceived: 1000, interestReceived: 20, tenureMonths: 12, apr: 12, disbursementDate: '2025-01-01', closureDate: '2026-01-01', attributes: { currency: 'INR', creditScore: 700, riskGrade: 'A', repaymentFrequency: 'monthly' }, ...overrides });
const context = (rows, extra = {}) => ({ asOf, comparable: true, currencyNote: 'INR; no conversion.', outcomes: new Map(rows.map(row => [row, row.outcome?.npa ?? null])), realizedRate: () => null, ...extra });
const build = (rows, extra) => buildReferenceCharts(rows, context(rows, extra));
const chart = (result, id) => result.charts.find(item => item.id === `reference-${id}`);
const requirement = (result, id) => result.requirements.find(item => item.id === `reference-${id}`);
const observed = (npa, observedAt = '2026-01-01', source = 'Servicer observed ledger') => ({ npa, observedAt, source, type: 'OBSERVED' });

test('NPA financial categories disclose unequal denominators, suppression and excluded labels', () => {
  const rows = [
    ...Array.from({ length: 10 }, (_, i) => loan({ tenureMonths: 6, outcome: observed(i < 2) })),
    ...Array.from({ length: 20 }, (_, i) => loan({ tenureMonths: 12, outcome: observed(i < 2) })),
    loan({ tenureMonths: 6 }), loan({ tenureMonths: 6, outcome: observed(true, '2027-01-01') }),
    loan({ tenureMonths: 6, outcome: observed(true, '2026-01-01', 'prediction model') }),
    loan({ tenureMonths: 24, outcome: observed(true) }), loan({ tenureMonths: null, outcome: observed(false) }),
  ];
  const result = build(rows);
  assert.deepEqual(chart(result, 'npa-tenure').table.rows, [
    ['6', 2, 10, 3, 13, 20], ['12', 2, 20, 0, 20, 10], ['24', null, 1, 0, 1, null], ['Missing', null, 1, 0, 1, null],
  ]);
  for (const id of ['ticket', 'frequency', 'score', 'apr', 'grade']) assert.ok(chart(result, `npa-${id}`));
  assert.equal(chart(build(rows.map(row => ({ ...row, tenureMonths: null }))), 'npa-tenure'), undefined);
  const mixed = rows.map((row, i) => ({ ...row, attributes: { ...row.attributes, currency: i ? 'INR' : 'USD' } }));
  assert.equal(chart(build(mixed), 'npa-ticket'), undefined);
  assert.ok(chart(build(mixed), 'npa-tenure'));
});

test('individual outcome coordinates are never released as scatter points', () => {
  for (const size of [10, 300]) {
    const rows = Array.from({ length: size }, (_, i) => loan({ amount: 1000 + i, outcome: observed(i % 2 === 0) }));
    const result = build(rows);
    assert.equal(chart(result, 'amount-observed-npa'), undefined);
    const grouped = chart(result, 'npa-ticket');
    assert.ok(grouped);
    assert.ok(grouped.table.rows.every(row => row[2] >= 10 || (row[1] === null && row[5] === null)));
  }
});

test('signed values, supplied zeros and missing values retain their distinct meanings', () => {
  const rows = [loan({ fees: -10, netEarned: -40, amount: 100 }), loan({ fees: 0, netEarned: 0, amount: 0 }), loan({ fees: null, netEarned: null, amount: null }), loan({ fees: 5, netEarned: 10, amount: 100 })];
  const result = build(rows);
  const fees = chart(result, 'tenure-fees').table.rows[0];
  assert.deepEqual(fees, ['12', -5, 3, 4]);
  const ratio = chart(result, 'tenure-fees-over-amount').table.rows[0];
  assert.deepEqual(ratio, ['12', -2.5, 2, 4]);
  assert.equal(chart(result, 'fee-ratio-distribution').table.rows.reduce((n, r) => n + r[2], 0), 2);
  assert.equal(chart(result, 'closed-earnings-distribution').table.rows.reduce((n, r) => n + r[2], 0), 3);
  assert.ok(chart(result, 'closed-earnings-distribution').table.rows[0][0] < 0);
});

test('mixed or partly unspecified currencies gate every monetary input, not only totals', () => {
  for (const other of [{ currency: 'USD', creditScore: 710 }, { creditScore: 710 }]) {
    const rows = [loan(), loan({ attributes: other })];
    const result = build(rows);
    assert.equal(chart(result, 'amount-distribution'), undefined);
    assert.equal(chart(result, 'amount-apr'), undefined);
    assert.equal(chart(result, 'amount-band-count'), undefined);
    assert.equal(chart(result, 'amount-score-npa'), undefined);
    assert.match(requirement(result, 'amount-distribution').reason, /currencies/);
    assert.ok(chart(result, 'credit-score-distribution'));
    assert.ok(result.charts.every(item => !item.monetary));
  }
  assert.equal(chart(build([loan()], { comparable: false }), 'amount-distribution'), undefined);
  const unknown = build([loan({ attributes: {} }), loan({ attributes: {} })]);
  assert.ok(chart(unknown, 'amount-distribution'));
});

test('histograms conserve every finite observation including extrema, ties and equal values', () => {
  const values = [-1000, -1, 0, 0, 1, 3, 9999];
  const result = build(values.map(fees => loan({ fees })).concat([loan({ fees: null }), loan({ fees: NaN }), loan({ fees: Infinity })]));
  const bins = chart(result, 'fees-distribution').table.rows;
  assert.equal(bins.reduce((n, bin) => n + bin[2], 0), values.length);
  assert.equal(bins[0][0], -1000);
  assert.equal(bins.at(-1)[1], 9999);
  assert.ok(bins.length <= 22);
  const equal = chart(build(Array.from({ length: 40 }, () => loan({ fees: 0 }))), 'fees-distribution');
  assert.deepEqual(equal.table.rows, [[0, 0, 40]]);
  assert.equal(chart(build([loan({ fees: null })]), 'fees-distribution'), undefined);
  assert.ok(requirement(build([loan({ fees: null })]), 'fees-distribution'));
});

test('box quantiles interpolate and retain full extrema; groups below five remain suppressed', () => {
  const values = [-100, 0, 10, 20, 30, 1000];
  const rows = values.map(fees => loan({ fees })).concat([loan({ tenureMonths: 24, fees: 1 }), loan({ tenureMonths: 24, fees: null })]);
  const result = build(rows), box = chart(result, 'fees-tenure-box');
  assert.deepEqual(box.visual.groups, [{ label: '12', min: -100, q1: 2.5, median: 15, q3: 27.5, max: 1000, count: 6 }]);
  assert.deepEqual(box.table.rows[1], ['24', null, null, null, null, null, 1, 2]);
  assert.equal(chart(build(Array.from({ length: 4 }, () => loan())), 'apr-tenure-box'), undefined);
});

test('pairwise correlations disclose coverage and suppress constant variance', () => {
  const rows = Array.from({ length: 12 }, (_, i) => loan({ amount: i + 1, apr: 2 * (i + 1), fees: 7, netEarned: i < 9 ? i : null, daysPastDue: i }));
  const result = build(rows), current = chart(result, 'supplied-correlations');
  const pair = (a, b) => current.table.rows.find(row => row[0] === a && row[1] === b);
  assert.equal(pair('Invested', 'APR (%)')[2], 1);
  assert.equal(pair('Invested', 'APR (%)')[3], 12);
  assert.equal(pair('Fees', 'APR (%)')[2], null);
  assert.equal(pair('Fees', 'APR (%)')[4], 'Constant variance');
  assert.equal(pair('Supplied net earnings', 'APR (%)')[2], null);
  assert.equal(pair('Supplied net earnings', 'APR (%)')[3], 9);
  assert.ok(!current.visual.xLabels.includes('Supplied DPD'));
  const history = chart(result, 'historical-correlations');
  assert.equal(history.scope, 'history');
  assert.ok(history.visual.xLabels.includes('Supplied DPD'));
  const mixed = build(rows.map((row, i) => ({ ...row, attributes: { ...row.attributes, currency: i ? 'INR' : 'USD' } })));
  assert.ok(!chart(mixed, 'supplied-correlations').visual.xLabels.includes('Invested'));
  assert.ok(requirement(mixed, 'monetary-correlations'));
});

test('outcome matrices use dated eligible known-label denominators and suppress small cells', () => {
  const rows = Array.from({ length: 10 }, (_, i) => loan({ outcome: observed(i < 2) }));
  rows.push(loan({ outcome: observed(true, '2027-01-01') }), loan({ outcome: observed(true, '2026-02-30') }), loan({ outcome: observed(true, '2026-01-01', 'prediction model') }), loan({ outcome: observed(true), tenureMonths: 24 }), loan());
  const result = build(rows), matrix = chart(result, 'score-tenure-npa');
  assert.equal(matrix.scope, 'history');
  assert.equal(matrix.tab, 'history');
  const knownCell = matrix.table.rows.find(row => row[1] === '12');
  assert.equal(knownCell[2], 20);
  assert.equal(knownCell[3], 10);
  assert.equal(knownCell[4], 14);
  const small = matrix.table.rows.find(row => row[1] === '24');
  assert.equal(small[2], null);
  assert.equal(small[3], 1);
  const suppressed = build(rows.slice(0, 9));
  assert.equal(chart(suppressed, 'score-tenure-npa'), undefined);
  assert.ok(requirement(suppressed, 'score-tenure-npa'));
  const mapExcluded = build(rows, { outcomes: new Map(rows.map(row => [row, null])) });
  assert.equal(chart(mapExcluded, 'score-tenure-npa'), undefined);
});

 test('financial NPA heatmaps and category coverage retain eligible denominators and missing inputs', () => {
   const rows = [
     ...Array.from({ length: 10 }, (_, i) => loan({ outcome: observed(i < 2) })),
     ...Array.from({ length: 9 }, (_, i) => loan({ tenureMonths: 24, outcome: observed(i === 0) })),
     loan({ outcome: observed(true, '2027-01-01') }),
     loan({ outcome: observed(true, '2026-02-30') }),
     loan({ outcome: observed(true, '2026-01-01', 'prediction model') }),
     loan({ outcome: { ...observed(true), type: 'PREDICTED' } }),
     loan({ outcome: { ...observed(true), source: '' } }),
     loan({ outcome: observed(true), tenureMonths: null, apr: null, amount: null, disbursementDate: null,
       attributes: { currency: 'INR', repaymentFrequency: null, creditScore: null } }),
   ];
   const result = build(rows);
   const coverage = chart(result, 'npa-category-coverage');
   const byCategory = title => coverage.table.rows.find(row => row[0] === title);
   assert.deepEqual(byCategory('exact contractual tenure (months)').slice(1), [19, 5, 24, 1]);
   assert.deepEqual(byCategory('invested ticket band').slice(1), [19, 5, 24, 1]);
   assert.deepEqual(coverage.option.series.map(series => series.name), ['Known outcomes', 'Missing / excluded outcomes', 'Total loans with category']);
   const missingCategory = build(rows.map(row => ({ ...row, attributes: { ...row.attributes, repaymentFrequency: null } })));
   const missingCoverage = chart(missingCategory, 'npa-category-coverage');
   assert.deepEqual(missingCoverage.table.rows.find(row => row[0] === 'supplied repayment frequency').slice(1), [0, 0, 0, rows.length]);
   assert.equal(missingCoverage.option.xAxis.data.includes('supplied repayment frequency'), false);
   assert.equal(chart(missingCategory, 'frequency-tenure-npa'), undefined);
   assert.ok(requirement(missingCategory, 'frequency-tenure-npa').table.rows.every(row => row[0] === 'Missing'));
   for (const id of ['frequency-tenure-npa', 'ticket-tenure-npa', 'apr-tenure-npa']) {
     const matrix = chart(result, id);
     assert.equal(matrix.scope, 'history');
     const known = matrix.table.rows.find(row => row[1] === '12');
     assert.deepEqual(known.slice(2), [20, 10, 15], id);
     const small = matrix.table.rows.find(row => row[1] === '24');
     assert.deepEqual(small.slice(2), [null, 9, 9], id);
     assert.equal(matrix.table.rows.reduce((sum, row) => sum + row[4], 0), rows.length);
   }
   const cohort = chart(result, 'cohort-score-npa');
   assert.deepEqual(cohort.table.rows.find(row => row[0] === '2025-01' && row[1] !== 'Missing').slice(2), [3 / 19 * 100, 19, 24]);
   assert.equal(cohort.table.rows.reduce((sum, row) => sum + row[4], 0), rows.length);
   const suppressed = build(rows.slice(0, 9));
   for (const id of ['frequency-tenure-npa', 'ticket-tenure-npa', 'apr-tenure-npa', 'cohort-score-npa']) {
     assert.equal(chart(suppressed, id), undefined);
     assert.ok(requirement(suppressed, id).table.rows.every(row => row[2] === null));
   }
   for (const currency of ['USD', undefined]) {
     const mixed = rows.map((row, i) => ({ ...row, attributes: { ...row.attributes, currency: i ? 'INR' : currency } }));
     const mixedResult = build(mixed);
     assert.equal(chart(mixedResult, 'ticket-tenure-npa'), undefined);
     assert.match(requirement(mixedResult, 'ticket-tenure-npa').reason, /currencies/);
     assert.ok(chart(mixedResult, 'apr-tenure-npa'));
     assert.equal(chart(mixedResult, 'npa-category-coverage').table.rows.some(row => row[0] === 'invested ticket band'), false);
   }
 });

test('DPD stays historical and unknown DPD is never silently current', () => {
  const rows = [loan({ daysPastDue: 0 }), loan({ daysPastDue: null }), loan({ daysPastDue: -1 }), loan({ daysPastDue: 45 })];
  const result = build(rows), matrix = chart(result, 'dpd-tenure-count');
  assert.equal(matrix.scope, 'history');
  assert.equal(matrix.table.rows.filter(row => row[0] === 'Missing').reduce((n, row) => n + row[2], 0), 2);
  assert.equal(matrix.table.rows.reduce((n, row) => n + row[2], 0), rows.length);
  assert.equal(chart(result, 'score-dpd').table.rows.reduce((n, row) => n + row[4], 0), 2);
});

test('closed holding days require ordered real dates through cutoff', () => {
  const rows = [loan(), loan({ closureDate: '2027-01-01' }), loan({ closureDate: '2024-12-31' }), loan({ closureDate: '2026-02-30' }), loan({ status: 'OPEN' }), loan({ closureDate: null })];
  assert.deepEqual(chart(build(rows), 'closed-holding-distribution').table.rows, [[365, 365, 1]]);
});

test('cumulative origination cohorts are explicitly not dated payment flows', () => {
  const rows = [loan({ amount: 100, netEarned: 5, fees: null, disbursementDate: '2025-01-01', cashflows: [{ date: '2026-11-01', amount: 999 }] }), loan({ amount: 200, netEarned: -10, fees: null, disbursementDate: '2025-02-01' }), loan({ amount: 700, disbursementDate: null })];
  const cumulative = chart(build(rows), 'cumulative-cohort-totals');
  assert.deepEqual(cumulative.option.xAxis.data, ['2025-01', '2025-02']);
  assert.deepEqual(cumulative.option.series.find(s => s.name === 'Invested').data, [100, 300]);
  assert.deepEqual(cumulative.option.series.find(s => s.name === 'Supplied net earnings').data, [5, -5]);
  assert.deepEqual(cumulative.option.series.find(s => s.name === 'Fees').data, [null, null]);
  assert.match(cumulative.description, /NOT a payment timeline/);
  assert.match(cumulative.description, /1 rows with missing dates/);
});

test('actual XIRR delegates original members with no synthetic funding or terminal values', () => {
  const rows = [loan({ cashflows: [{ date: '2025-01-01', amount: -1000 }, { date: '2026-01-01', amount: 1100 }] }), loan({ tenureMonths: 24, cashflows: [] })], calls = [];
  const result = build(rows, { realizedRate: members => { calls.push(members); return members.every(row => row.cashflows?.length) ? 10 : null; } });
  assert.ok(calls.length);
  assert.ok(calls.every(members => members.every(row => rows.includes(row))));
  assert.deepEqual(chart(result, 'actual-xirr-tenure').option.series[0].data, [10, null]);
  assert.deepEqual(chart(result, 'actual-xirr-distribution').table.rows, [[10, 10, 1]]);
  const noCalls = build(rows, { comparable: false, realizedRate: () => { throw new Error('Currency gate must precede callback'); } });
  assert.equal(chart(noCalls, 'actual-xirr-tenure'), undefined);
});

test('closed pooled XIRR uses actual eligible flows rather than averaging loan roots', () => {
  const rows = [
    loan({ amount: 100, cashflows: [{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: 150 }] }),
    loan({ amount: 900, cashflows: [{ date: '2025-01-01', amount: -900 }, { date: '2026-01-01', amount: 990 }] }),
    loan({ cashflows: [] }),
    loan({ cashflows: [{ date: '2026-01-01', amount: 100 }] }),
    loan({ status: 'OPEN', cashflows: [{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: 900 }] }),
  ];
  const result = analyze(rows, { asOf });
  for (const dimension of ['tenure', 'frequency', 'ticket', 'apr', 'score', 'cohort']) {
    const pooled = chart(result, `closed-actual-xirr-${dimension}`);
    assert.ok(pooled, dimension);
    assert.match(pooled.description, /never an average/);
    assert.ok(pooled.table.headers.includes('Eligible funding histories'));
  }
  const pooled = chart(result, 'closed-actual-xirr-tenure');
  assert.ok(Math.abs(pooled.table.rows[0][1] - 14) < 1e-8);
  assert.deepEqual(pooled.table.rows[0].slice(2), [5, 4, 2, 2, 1, 'Current supplied capture', asOf]);
  const cohort = chart(result, 'closed-actual-xirr-cohort').table.rows[0];
  assert.deepEqual(cohort.slice(2, 7), [5, 4, 2, 2, 1]);
  assert.equal(result.coverage.find(item => item.field === 'cashflows').present, 3);
});

test('closed funding eligibility excludes malformed, future-only and receipt-before-funding histories', () => {
  const valid = loan({ cashflows: [{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: 110 }, { date: '2027-01-01', amount: 10000 }] });
  const rows = [valid, ...[
    undefined,
    [],
    [{ date: '2025-02-30', amount: -100 }, { date: '2026-01-01', amount: 110 }],
    [{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: Infinity }],
    [{ date: '2027-01-01', amount: -100 }, { date: '2027-02-01', amount: 110 }],
    [{ date: '2025-01-01', amount: 110 }, { date: '2026-01-01', amount: -100 }],
    [{ date: '2025-01-01', amount: 0 }, { date: '2026-01-01', amount: 110 }],
  ].map(cashflows => loan({ cashflows }))];
  const pooled = chart(analyze(rows, { asOf }), 'closed-actual-xirr-tenure');
  assert.ok(Math.abs(pooled.table.rows[0][1] - 10) < 1e-8);
  assert.deepEqual(pooled.table.rows[0].slice(2, 7), [8, 8, 1, 7, 0]);
});

test('funding eligibility does not assert solvability, both signs or completeness', () => {
  for (const cashflows of [
    [{ date: '2025-01-01', amount: -100 }],
    [{ date: '2025-01-01', amount: -100 }, { date: '2025-06-01', amount: 230 }, { date: '2026-01-01', amount: -132 }],
    [{ date: '2025-01-01', amount: -100 }, { date: '2025-01-01', amount: 110 }],
  ]) {
    const result = analyze([loan({ cashflows })], { asOf });
    assert.equal(chart(result, 'closed-actual-xirr-tenure'), undefined);
    const missing = result.referenceRequirements.find(item => item.id === 'reference-closed-actual-xirr-tenure');
    assert.deepEqual(missing.table.rows[0].slice(1, 7), [null, 1, 1, 1, 0, 0]);
    assert.match(missing.reason, /unambiguous pooled root/);
  }
  const losing = analyze([loan({ cashflows: [{ date: '2025-01-01', amount: -100 }, { date: '2026-01-01', amount: 80 }] })], { asOf });
  assert.ok(Math.abs(chart(losing, 'closed-actual-xirr-tenure').table.rows[0][1] + 20) < 1e-8);
});

test('closed return comparisons retain matched signed ratios and reject incompatible currencies', () => {
  const rows = [loan({ amount: 100, netEarned: -10, fees: -2 }), loan({ amount: 900, netEarned: 90, fees: null }), loan({ amount: 0, netEarned: 999, fees: 999 }), loan({ status: 'OPEN', amount: 100, netEarned: 999, fees: 999 })];
  const result = analyze(rows, { asOf });
  const earned = chart(result, 'closed-tenure-netEarned-over-amount');
  assert.deepEqual(earned.table.rows[0].slice(1, 8), [8, 4, 3, 2, 1, 80, 1000]);
  const fees = chart(result, 'closed-tenure-fees-over-amount');
  assert.deepEqual(fees.table.rows[0].slice(1, 8), [-2, 4, 3, 1, 2, -2, 100]);
  for (const currency of ['USD', undefined]) {
    const mixed = analyze([rows[0], loan({ attributes: { currency } })], { asOf });
    assert.equal(chart(mixed, 'closed-tenure-netEarned-over-amount'), undefined);
    assert.equal(chart(mixed, 'closed-actual-xirr-tenure'), undefined);
    assert.match(mixed.referenceRequirements.find(item => item.id === 'reference-closed-actual-xirr-tenure').reason, /comparable currencies/);
  }
});

test('ECDF ties and capital concentration retain exact totals without inventing shares', () => {
  const result = build([loan({ amount: 0, tenureMonths: 3 }), loan({ amount: 100, tenureMonths: 6 }), loan({ amount: 100, tenureMonths: 6 })]);
  assert.deepEqual(chart(result, 'ticket-ecdf').table.rows, [[0, 0, 1, 1, 1 / 3 * 100], [100, 100, 2, 3, 100]]);
  assert.equal(chart(result, 'tenure-pareto').table.rows.at(-1)[2], 100);
  assert.equal(chart(result, 'tenure-lorenz').table.rows.at(-1)[3], 100);
  const incomplete = build([loan({ amount: 100 }), loan({ amount: null })]);
  assert.equal(chart(incomplete, 'tenure-pareto'), undefined);
  assert.equal(chart(incomplete, 'tenure-lorenz'), undefined);
  assert.equal(chart(build([loan({ amount: -1 })]), 'tenure-pareto'), undefined);
});

test('ticket ECDF preserves uneven numeric spacing and right-continuous steps', () => {
  const ecdf = chart(build([100, 101, 100000].map(amount => loan({ amount }))), 'ticket-ecdf');
  assert.equal(ecdf.option.xAxis.type, 'value');
  assert.equal(ecdf.option.series[0].type, 'line');
  assert.equal(ecdf.option.series[0].step, 'end');
  assert.deepEqual(ecdf.option.series[0].data, [[100, 1 / 3 * 100], [101, 2 / 3 * 100], [100000, 100]]);
  assert.deepEqual(ecdf.table.rows, [[100, 100, 1, 1, 1 / 3 * 100], [101, 101, 1, 2, 2 / 3 * 100], [100000, 100000, 1, 3, 100]]);
});

test('Lorenz retains numeric residual-stride spacing and a straight equality line', () => {
  const rows = Array.from({ length: 129 }, (_, i) => loan({ amount: i + 1, tenureMonths: i + 1 }));
  const lorenz = chart(build(rows), 'tenure-lorenz');
  const counts = [0, ...Array.from({ length: 64 }, (_, i) => (i + 1) * 2), 129];
  const total = 129 * 130 / 2;
  const expected = counts.map(count => {
    const invested = count * (count + 1) / 2;
    return [count, count / 129 * 100, invested, invested / total * 100];
  });
  assert.deepEqual(lorenz.table.rows, expected);
  assert.ok(lorenz.table.rows.length <= 129);
  assert.equal(lorenz.option.xAxis.type, 'value');
  const [capital, equality] = lorenz.option.series;
  for (const series of [capital, equality]) {
    assert.equal(series.type, 'line');
    assert.equal(series.step, undefined);
  }
  assert.deepEqual(capital.data, expected.map(row => [row[1], row[3]]));
  assert.deepEqual(equality.data, expected.map(row => [row[1], row[1]]));
  assert.deepEqual(capital.data.at(-1), [100, 100]);
});

test('scatter counts accompany independent coordinates and exact singleton and repeated-point ranges', () => {
  const rows = [loan({ amount: 0, apr: 0 }), loan({ amount: 0, apr: 0 }), loan({ amount: 17, apr: -2 }), loan({ amount: null }), loan({ apr: null })];
  const scatter = chart(build(rows), 'amount-apr');
  assert.deepEqual(scatter.table.rows, [[0, 0, 0, 0, 2, 0, 0], [17, 17, -2, -2, 1, 17, -2]]);
  assert.deepEqual(scatter.option.series[0].data, [[0, 0, 2], [17, -2, 1]]);
  assert.deepEqual(chart(build([loan({ amount: 0, apr: 0 })]), 'amount-apr').option.series[0].data, [[0, 0, 1]]);
});

test('large scatter bins retain exact ranges and unequal populations without losing missing inputs', () => {
  const rows = [
    ...Array.from({ length: 300 }, () => loan({ amount: 0, apr: 0 })),
    loan({ amount: 1, apr: 1 }), loan({ amount: 160, apr: 160 }),
    loan({ amount: null }), loan({ apr: null }),
  ];
  const scatter = chart(build(rows), 'amount-apr');
  assert.equal(scatter.table.rows.length, 2);
  assert.deepEqual(scatter.table.rows.map(row => row.slice(0, 5)), [[0, 1, 0, 1, 301], [160, 160, 160, 160, 1]]);
  assert.ok(Math.abs(scatter.table.rows[0][5] - 1 / 301) < 1e-15);
  assert.equal(scatter.table.rows[0][5], scatter.table.rows[0][6]);
  assert.deepEqual(scatter.option.series[0].data, scatter.table.rows.map(row => [row[5], row[6], row[4]]));
  assert.equal(scatter.option.series[0].data.reduce((sum, point) => sum + point[2], 0), 302);
});

test('bounded groups, matrices, density points and dates conserve all observations', () => {
  const rows = Array.from({ length: 600 }, (_, i) => loan({ amount: i, apr: i % 97, fees: i - 300, tenureMonths: i, disbursementDate: new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10), attributes: { currency: 'INR', creditScore: i, riskGrade: `A${i}`, repaymentFrequency: `frequency-${i}` } }));
  const result = build(rows);
  const counts = chart(result, 'tenure-count');
  assert.ok(counts.table.rows.length <= 24);
  assert.equal(counts.table.rows.reduce((n, row) => n + row[1], 0), 600);
  const daily = chart(result, 'daily-deployment');
  assert.ok(daily.table.rows.length <= 60);
  assert.equal(daily.table.rows.reduce((n, row) => n + row[3], 0), 600);
  const scatter = chart(result, 'amount-apr');
  assert.ok(scatter.option.series[0].data.length <= 256);
  assert.equal(scatter.table.rows.reduce((n, row) => n + row[4], 0), 600);
  const matrix = chart(result, 'month-tenure-count');
  assert.ok(matrix.visual.xLabels.length <= 16);
  assert.ok(matrix.visual.yLabels.length <= 16);
  assert.ok(matrix.visual.cells.length <= 256);
  assert.equal(matrix.visual.cells.reduce((n, cell) => n + cell.value, 0), 600);
  const ecdf = chart(result, 'ticket-ecdf');
  assert.ok(ecdf.table.rows.length <= 128);
  assert.equal(ecdf.table.rows.reduce((n, row) => n + row[2], 0), 600);
  assert.equal(ecdf.table.rows.at(-1)[4], 100);
  const lorenz = chart(result, 'tenure-lorenz');
  assert.ok(lorenz.table.rows.length <= 129);
  assert.equal(lorenz.table.rows.at(-1)[0], 600);
});

test('all results are deterministic, mutation-free, accessible and finite/null guarded', () => {
  const rows = Array.from({ length: 12 }, (_, i) => loan({ amount: i, fees: -i, apr: i, daysPastDue: i, outcome: observed(i % 2 === 0) }));
  const before = structuredClone(rows);
  const freeze = object => { Object.freeze(object); for (const value of Object.values(object)) if (value && typeof value === 'object') freeze(value); };
  freeze(rows);
  const first = build(rows), second = build(rows);
  assert.deepEqual(first, second);
  assert.deepEqual(rows, before);
  assert.equal(new Set(first.charts.map(c => c.id)).size, first.charts.length);
  assert.equal(new Set(first.requirements.map(r => r.id)).size, first.requirements.length);
  for (const item of first.charts) {
    assert.ok(item.id.startsWith('reference-'));
    assert.ok(['exposure', 'repayment', 'earnings', 'risk', 'tenure', 'history', 'coverage'].includes(item.tab));
    assert.ok(['current', 'history'].includes(item.scope));
    assert.ok(item.table.headers.length);
    assert.ok(item.table.rows.every(row => row.length === item.table.headers.length));
    const visit = value => { if (typeof value === 'number') assert.ok(Number.isFinite(value)); else if (value && typeof value === 'object') Object.values(value).forEach(visit); };
    visit(item);
  }
  for (const item of first.requirements) assert.ok(item.reason && item.family && item.fields.length);
});

test('semantic requirements explicitly inventory unavailable reference families', () => {
  const result = build([]);
  assert.equal(result.charts.length, 0);
  for (const id of ['reported-anr', 'gross-receipts', 'npa-principal', 'contract-schedule', 'event-dates', 'longitudinal', 'geography', 'borrower-details', 'sanctioned-amount', 'distinct-scores', 'borrower-linkage', 'model-evaluation', 'marketplace', 'scenarios', 'agnes-payload']) assert.ok(requirement(result, id), id);
  assert.throws(() => buildReferenceCharts([], { asOf: '2026-02-30' }), /as-of date/);
});
