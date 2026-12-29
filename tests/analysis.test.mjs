import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, compareDimension, evaluatePolicy, xirr } from '../src/analysis.mjs';

const loan = (overrides = {}) => ({ id: 'synthetic', status: 'OPEN', amount: null, outstanding: null, principalReceived: null, interestReceived: null, fees: null, netReceived: null, netEarned: null, tenureMonths: null, apr: null, disbursementDate: null, closureDate: null, daysPastDue: null, cashflows: [], attributes: {}, ...overrides });
const flows = (end = 110) => [{ date: '2023-01-01', amount: -100 }, { date: '2024-01-01', amount: end }];
const near = (actual, expected, tolerance = 1e-7) => assert.ok(actual !== null && Math.abs(actual - expected) < tolerance, `${actual} != ${expected}`);
const analyzeAt = rows => analyze(rows, { asOf: '2025-01-01' });

 test('missing totals remain null, observed zero is not missing, and partial totals expose coverage', () => {
  const empty = analyzeAt([]);
  assert.equal(empty.summary.count, 0);
  for (const field of ['invested', 'outstanding', 'netEarned', 'overdueCount', 'concentrationHHI', 'xirrPercent']) assert.equal(empty.summary[field], null);
  const result = analyzeAt([loan({ amount: 0, fees: 0, daysPastDue: 0 }), loan({ id: 'second', amount: 50, netEarned: -5 })]);
  assert.equal(result.summary.invested, 50);
  assert.equal(result.summary.outstanding, null);
  assert.equal(result.summary.netEarned, -5);
  assert.equal(result.summary.overdueCount, 0);
  assert.deepEqual(result.coverage.find(row => row.field === 'fees'), { field: 'fees', present: 1, total: 2 });
 });

test('XIRR uses actual days, handles loss and zero return, and does not mutate flows', () => {
  near(xirr(flows()), 10);
  near(xirr(flows(90)), -10);
  near(xirr(flows(100)), 0);
  const irregular = [{ date: '2024-07-01', amount: 110 }, { date: '2024-01-01', amount: -100 }];
  const before = structuredClone(irregular);
  near(xirr(irregular), ((1.1 ** (365 / 182)) - 1) * 100);
  assert.deepEqual(irregular, before);
});

test('same-day netting is order-independent and degenerate timing is unavailable', () => {
  near(xirr([{ date: '2023-01-01', amount: -120 }, { date: '2023-01-01', amount: 20 }, { date: '2024-01-01', amount: 110 }]), 10);
  assert.equal(xirr([{ date: '2023-01-01', amount: -100 }, { date: '2023-01-01', amount: 110 }]), null);
  assert.equal(xirr([{ date: '2023-01-01', amount: -100 }, { date: '2023-01-01', amount: 100 }]), null);
});

test('ambiguous multiple roots, touching roots, invalid dates, and unsupported bounds return null', () => {
  for (const values of [[-100, 230, -132], [-100, 200, -100], [-100, -20, -1]]) {
    assert.equal(xirr(values.map((amount, index) => ({ amount, date: `${2021 + index}-01-01` }))), null);
  }
  assert.equal(xirr([{ date: '2023-02-29', amount: -100 }, { date: '2024-01-01', amount: 110 }]), null);
  assert.equal(xirr([{ date: '2023-01-01', amount: -100 }, { date: '2024-01-01', amount: Infinity }]), null);
  assert.equal(xirr([{ date: '2023-01-01', amount: -100 }, { date: '2023-01-02', amount: 110 }]), null);
  assert.equal(xirr(flows(0.0000001)), null);
  near(xirr([{ date: '2023-01-01', amount: -1e200 }, { date: '2024-01-01', amount: 1.1e200 }]), 10);
});

test('snapshot and closed returns stay separate; missing loan flows prevent aggregate XIRR', () => {
  const closed = loan({ status: 'CLOSED', amount: 100, outstanding: 0, cashflows: flows(), netEarned: 10 });
  const open = loan({ id: 'open', amount: 100, outstanding: 100 });
  const result = analyzeAt([closed, open]);
  assert.equal(result.summary.openCount, 1);
  assert.equal(result.summary.closedCount, 1);
  near(result.summary.closedXirrPercent, 10);
  assert.equal(result.summary.xirrPercent, null);
  assert.equal(result.summary.outstanding, 100);
  const comparison = result.charts.find(chart => chart.id === 'open-closed');
  assert.deepEqual(comparison.option.series.find(series => series.name === 'Outstanding').data, [100, 0]);
});

test('as-of cuts actual flows only and never synthesizes a terminal balance', () => {
  const rows = [loan({ outstanding: 100, cashflows: flows(), daysPastDue: 5 })];
  const before = analyze(rows, { asOf: '2023-12-31' });
  assert.equal(before.summary.xirrPercent, null);
  assert.equal(before.summary.outstanding, 100);
  assert.equal(before.summary.overdueCount, 1);
  assert.deepEqual(before.charts.find(chart => chart.id === 'cashflows').option.xAxis.data, ['2023-01']);
  near(analyze(rows, { asOf: '2024-01-01' }).summary.xirrPercent, 10);
  assert.throws(() => analyze(rows, { asOf: '2024-02-30' }), /As-of date/);
});

test('HHI requires complete positive outstanding exposure and uses the 10000 scale', () => {
  near(analyzeAt([loan({ outstanding: 50 }), loan({ id: 'second', outstanding: 50 })]).summary.concentrationHHI, 5000);
  near(analyzeAt([loan({ outstanding: 100 })]).summary.concentrationHHI, 10000);
  assert.equal(analyzeAt([loan({ outstanding: 0 })]).summary.concentrationHHI, null);
  const partial = analyzeAt([loan({ outstanding: 100 }), loan({ id: 'second' })]);
  assert.equal(partial.summary.concentrationHHI, null);
  assert.ok(partial.charts.find(chart => chart.id === 'concentration').unavailableReason);
});

test('dimension groups preserve unknowns and supplied numeric values without invented dimensions', () => {
  const rows = [loan({ amount: 100, attributes: { creditScore: 700, riskBand: 'A' } }), loan({ id: 'second', amount: 0, attributes: { riskBand: 'A' } }), loan({ id: 'third' })];
  const groups = compareDimension(rows, 'attributes.riskBand');
  assert.deepEqual(groups, [{ label: 'A', count: 2, invested: 100, netEarned: null, overdueCount: null }, { label: 'Missing', count: 1, invested: null, netEarned: null, overdueCount: null }]);
  const result = analyzeAt(rows);
  assert.ok(result.dimensions.some(dimension => dimension.key === 'attributes.creditScore' && dimension.type === 'number'));
  assert.ok(result.charts.some(chart => chart.id === 'dimension-attributes.riskBand'));
  assert.ok(!result.dimensions.some(dimension => /income|employment/.test(dimension.key)));
});

test('cohorts, reported overdue, fees and cashflows use observations rather than inferred values', () => {
  const result = analyzeAt([loan({ disbursementDate: '2023-01-01', fees: 5, netEarned: 10, daysPastDue: 40, cashflows: flows() }), loan({ id: 'missing' })]);
  const cohorts = result.charts.find(chart => chart.id === 'cohort');
  assert.deepEqual(cohorts.option.xAxis.data, ['2023-01', 'Missing']);
  const fees = result.charts.find(chart => chart.id === 'receipts-fees').option.series.find(series => series.name === 'Fees');
  assert.deepEqual(fees.data, [5, null]);
  assert.equal(result.summary.netEarned, 10);
  assert.equal(result.summary.overdueCount, 1);
  const overdue = result.charts.find(chart => chart.id === 'overdue');
  assert.deepEqual(overdue.option.xAxis.data, ['31–60 days', 'Missing']);
});

test('policy unknowns never pass, failures dominate, and exact boundaries pass', () => {
  const policy = { minApr: 10, maxTenureMonths: 12, maxDaysPastDue: 0, minCreditScore: 700 };
  const exact = loan({ apr: 10, tenureMonths: 12, daysPastDue: 0, attributes: { creditScore: 700 } });
  assert.equal(evaluatePolicy([exact], policy)[0].status, 'PASS');
  assert.equal(evaluatePolicy([loan({ ...exact, attributes: {} })], policy)[0].status, 'UNKNOWN');
  assert.equal(evaluatePolicy([loan({ apr: 9 })], policy)[0].status, 'FAIL');
  assert.equal(evaluatePolicy([exact], {})[0].status, 'UNKNOWN');
  assert.equal(evaluatePolicy([exact], { minApr: '10' })[0].status, 'UNKNOWN');
  assert.equal(evaluatePolicy([exact], { maxDaysPastDue: -1 })[0].status, 'UNKNOWN');
  assert.equal(evaluatePolicy([exact], { minApr: 0, unknownGate: 1 })[0].status, 'UNKNOWN');
  assert.equal(evaluatePolicy([exact], { minApr: null })[0].status, 'UNKNOWN');
});

test('mixed currencies and known/unspecified mixtures gate all monetary results without suppressing counts', () => {
  for (const secondCurrency of ['EUR', null]) {
    const rows = [
      loan({ status: 'CLOSED', amount: 100, outstanding: 50, netEarned: 10, fees: 2, cashflows: flows(), daysPastDue: 0, attributes: { currency: 'USD', riskBand: 'A' } }),
      loan({ id: 'second', amount: 100, outstanding: 50, netEarned: 10, fees: 2, cashflows: flows(), daysPastDue: 2, attributes: { currency: secondCurrency, riskBand: 'B' } })
    ];
    const result = analyzeAt(rows);
    for (const field of ['invested', 'outstanding', 'netEarned', 'xirrPercent', 'closedXirrPercent', 'concentrationHHI']) assert.equal(result.summary[field], null, field);
    assert.equal(result.summary.count, 2);
    assert.equal(result.summary.overdueCount, 1);
    assert.deepEqual(result.coverage.find(item => item.field === 'comparableCurrency'), { field: 'comparableCurrency', present: 0, total: 2 });
    assert.equal(result.coverage.find(item => item.field === 'currency').present, secondCurrency ? 2 : 1);
    for (const chart of result.charts) {
      if (['status', 'overdue', 'apr', 'tenure', 'data-coverage', 'outcome-coverage', 'observed-outcomes', 'cohort-counts', 'cohort-outcomes', 'risk-probability'].includes(chart.id) || chart.id.startsWith('demographic-') || chart.monetary === false) continue;
      assert.match(chart.unavailableReason, /currencies/);
      assert.deepEqual(chart.option.xAxis.data, []);
      assert.ok(chart.option.series.every(series => series.data.length === 0));
    }
    for (const key of ['status', 'attributes.currency', 'attributes.riskBand']) {
      const groups = compareDimension(rows, key);
      assert.equal(groups.reduce((sum, group) => sum + group.count, 0), 2);
      assert.ok(groups.every(group => group.invested === null && group.netEarned === null));
    }
  }
});

test('a single normalized currency preserves results and all-unspecified units disclose the limitation', () => {
  const rows = [loan({ amount: 100, outstanding: 50, cashflows: flows(), attributes: { currency: ' usd ' } }), loan({ id: 'second', amount: 100, outstanding: 50, cashflows: flows(), attributes: { currency: 'USD' } })];
  const result = analyzeAt(rows);
  assert.equal(result.summary.invested, 200);
  near(result.summary.xirrPercent, 10);
  near(result.summary.concentrationHHI, 5000);
  assert.equal(result.coverage.find(item => item.field === 'comparableCurrency').present, 2);
  const unspecified = analyzeAt([loan({ amount: 100 })]);
  assert.equal(unspecified.summary.invested, 100);
  assert.match(unspecified.charts.find(chart => chart.id === 'open-closed').description, /Currency is unspecified/);
});

test('every pooled loan needs funding before receipts and within cutoff; coverage counts usable histories', () => {
  const funded = loan({ status: 'CLOSED', cashflows: flows() });
  const receiptOnly = loan({ id: 'receipt-only', status: 'CLOSED', cashflows: [{ date: '2024-01-01', amount: 110 }] });
  const result = analyzeAt([funded, receiptOnly]);
  assert.equal(result.summary.xirrPercent, null);
  assert.equal(result.summary.closedXirrPercent, null);
  assert.deepEqual(result.coverage.find(item => item.field === 'cashflows'), { field: 'cashflows', present: 1, total: 2 });
  const lateFunding = loan({ id: 'late', cashflows: [{ date: '2024-01-01', amount: 110 }, { date: '2024-06-01', amount: -100 }] });
  assert.equal(analyzeAt([funded, lateFunding]).summary.xirrPercent, null);
  const futureFunding = loan({ cashflows: [{ date: '2026-01-01', amount: -100 }] });
  assert.equal(analyzeAt([futureFunding]).coverage.find(item => item.field === 'cashflows').present, 0);
  const invalid = loan({ cashflows: [...flows(), { date: '2024-02-30', amount: 1 }] });
  assert.equal(analyzeAt([invalid]).coverage.find(item => item.field === 'cashflows').present, 0);
  const fundedOnly = loan({ cashflows: [{ date: '2023-01-01', amount: -100 }] });
  assert.equal(analyzeAt([fundedOnly]).coverage.find(item => item.field === 'cashflows').present, 1);
  assert.equal(analyzeAt([fundedOnly]).summary.xirrPercent, null);
  const complete = analyzeAt([funded, loan({ id: 'second', cashflows: flows() })]);
  near(complete.summary.xirrPercent, 10);
  assert.equal(complete.coverage.find(item => item.field === 'cashflows').present, 2);
});

test('analysis is immutable, serializable, and keeps hostile labels out of HTML tooltips', () => {
  const rows = [loan({ id: '<img onerror=alert(1)>', amount: 10, outstanding: 10, attributes: { riskBand: '<script>' } })];
  const before = structuredClone(rows);
  const result = analyzeAt(rows);
  assert.deepEqual(rows, before);
  assert.doesNotThrow(() => JSON.stringify(result));
  assert.equal(result.charts.find(chart => chart.id === 'exposure').option.xAxis.data[0], rows[0].id);
});





const observed = (npa, overrides = {}) => ({ npa, observedAt: '2024-12-31', source: 'Servicer ledger', ...overrides });
const demographicLoans = (count, group, npaCount = 0) => Array.from({ length: count }, (_, index) => loan({ id: `${group}-${index}`, demographics: { ageBand: group }, outcome: observed(index < npaCount) }));

test('empty and unlabeled portfolios expose missing outcomes without inventing NPA rates', () => {
  const empty = analyzeAt([]);
  assert.deepEqual(empty.demographicComparisons, []);
  assert.equal(empty.insights.find(item => item.id === 'observed-npa').value, null);
  assert.equal(empty.insights.find(item => item.id === 'outcome-coverage').value, null);
  const result = analyzeAt([loan({ daysPastDue: 120, attributes: { defaultProbability: 1 } })]);
  assert.deepEqual(result.coverage.find(item => item.field === 'outcome.npa'), { field: 'outcome.npa', present: 0, total: 1 });
  assert.equal(result.demographicComparisons.length, 4);
  for (const item of result.demographicComparisons) {
    assert.deepEqual(item, { dimension: item.dimension, group: 'unknown', total: 1, knownOutcomes: 0, npaCount: null, npaRate: null, missingOutcomes: 1, suppressed: true });
  }
  assert.equal(result.insights.find(item => item.id === 'observed-npa-count').value, null);
});

test('demographic NPA counts and rates release at ten known labels, not ten loans', () => {
  const rows = [
    ...demographicLoans(9, '18-24', 4),
    loan({ id: 'unlabeled', demographics: { ageBand: '18-24' } }),
    ...demographicLoans(10, '25-34', 3),
    loan({ id: 'missing-demographics', outcome: observed(false) })
  ];
  const result = analyzeAt(rows);
  assert.deepEqual(result.demographicComparisons.find(item => item.dimension === 'ageBand' && item.group === '18-24'), { dimension: 'ageBand', group: '18-24', total: 10, knownOutcomes: 9, npaCount: null, npaRate: null, missingOutcomes: 1, suppressed: true });
  assert.deepEqual(result.demographicComparisons.find(item => item.dimension === 'ageBand' && item.group === '25-34'), { dimension: 'ageBand', group: '25-34', total: 10, knownOutcomes: 10, npaCount: 3, npaRate: 30, missingOutcomes: 0, suppressed: false });
  const chart = result.charts.find(item => item.id === 'demographic-ageBand');
  assert.deepEqual(chart.option.series[0].data, [null, 30, null]);
  assert.match(chart.description, /not causal/);
  assert.match(chart.description, /missing-label coverage/);
  assert.deepEqual(result.coverage.find(item => item.field === 'demographics.ageBand'), { field: 'demographics.ageBand', present: 20, total: 21 });
});

test('only explicit valid dated observed booleans count, including false and the cutoff day', () => {
  const excluded = [
    observed(true, { observedAt: '2025-01-02' }),
    observed(true, { observedAt: '2024-02-30' }),
    observed(true, { observedAt: '1899-12-31' }),
    observed(true, { source: '' }),
    observed(true, { source: 'x'.repeat(121) }),
    observed(true, { source: 'Ledger\nlabel' }),
    observed(true, { source: 'Model prediction' }),
    observed(true, { predicted: true }),
    observed(true, { forecast: true }),
    observed(true, { actual: false }),
    observed(true, { observed: false }),
    observed(true, { type: 'PREDICTED' }),
    observed('false'), observed(null), { npa: true }
  ];
  const rows = [
    ...demographicLoans(9, '35-44', 2),
    loan({ id: 'cutoff', demographics: { ageBand: '35-44' }, outcome: observed(false, { observedAt: '2025-01-01', predicted: false, forecast: false, actual: true, observed: true, type: 'OBSERVED' }) }),
    ...excluded.map((outcome, index) => loan({ id: `excluded-${index}`, demographics: { ageBand: '35-44' }, daysPastDue: 365, attributes: { defaultProbability: 1 }, outcome }))
  ];
  const result = analyzeAt(rows);
  const group = result.demographicComparisons.find(item => item.dimension === 'ageBand');
  assert.equal(group.knownOutcomes, 10);
  assert.equal(group.missingOutcomes, excluded.length);
  assert.equal(group.npaCount, 2);
  assert.equal(group.npaRate, 20);
  assert.equal(result.insights.find(item => item.id === 'observed-npa').value, 20);
  const before = analyze(rows, { asOf: '2024-12-31' });
  assert.equal(before.demographicComparisons.find(item => item.dimension === 'ageBand').suppressed, true);
  assert.equal(before.insights.find(item => item.id === 'observed-npa').value, null);
});

test('coarse demographic allowlists preserve unknowns and never become policy gates', () => {
  const rows = [loan({ demographics: { ageBand: '29', incomeBand: 'private salary', gender: null, borrowerType: 'individual', region: 'north' }, outcome: observed(false) })];
  const result = analyzeAt(rows);
  assert.deepEqual(result.demographicComparisons.map(item => [item.dimension, item.group]), [['ageBand', 'unknown'], ['incomeBand', 'unknown'], ['gender', 'unknown'], ['borrowerType', 'individual']]);
  assert.ok(!result.dimensions.some(item => item.key.startsWith('demographics.')));
  assert.equal(evaluatePolicy(rows, { gender: 'female' })[0].status, 'UNKNOWN');
});

test('mixed currencies retain observed outcomes and coverage while new monetary cards stay unavailable', () => {
  const rows = demographicLoans(10, '45-54', 4).map((row, index) => ({ ...row, amount: 100, outstanding: 50, principalReceived: 50, fees: 2, attributes: { currency: index % 2 ? 'USD' : 'EUR' } }));
  const result = analyzeAt(rows);
  assert.equal(result.demographicComparisons.find(item => item.dimension === 'ageBand').npaRate, 40);
  assert.equal(result.insights.find(item => item.id === 'observed-npa').value, 40);
  for (const item of result.insights.filter(item => item.kind === 'money' || item.id.startsWith('ratio-') || ['principal-recovery', 'largest-exposure', 'effective-loans', 'closed-xirr'].includes(item.id))) assert.equal(item.value, null, item.id);
  assert.deepEqual(result.charts.find(item => item.id === 'observed-outcomes').option.series[0].data, [4, 6]);
  assert.deepEqual(result.charts.find(item => item.id === 'outcome-coverage').option.series[0].data, [10, 0]);
});



test('demographics, outcomes and cashflows remain immutable and result contract is serializable', () => {
  const rows = demographicLoans(10, '55-64', 1).map(row => ({ ...row, amount: 100, outstanding: 50, principalReceived: 50, cashflows: flows(), attributes: { currency: 'USD', defaultProbability: 0.1 } }));
  const before = structuredClone(rows);
  function freeze(value) {
    if (!value || typeof value !== 'object') return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  freeze(rows);
  const result = analyzeAt(rows);
  assert.deepEqual(rows, before);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.equal(result.insights.find(item => item.id === 'principal-recovery').value, 50);
  assert.equal(result.insights.find(item => item.id === 'largest-exposure').value, 10);
  assert.equal(result.insights.find(item => item.id === 'observed-npa').value, 10);
  for (const item of result.insights) assert.deepEqual(Object.keys(item).sort(), ['id', 'kind', 'note', 'title', 'value']);
  for (const item of result.demographicComparisons) assert.deepEqual(Object.keys(item).sort(), ['dimension', 'group', 'knownOutcomes', 'missingOutcomes', 'npaCount', 'npaRate', 'suppressed', 'total']);
});

const comparison = (result, dimension, metric) => result.charts.find(chart => chart.comparison?.dimension === dimension && chart.comparison.metric === metric);

test('cohort rates retain eligible denominators and missing counts without releasing small outcomes', () => {
  const rows = [
    ...Array.from({ length: 10 }, () => loan({ disbursementDate: '2024-01-01', outcome: observed(false) })),
    loan({ disbursementDate: '2024-01-01' }),
    ...Array.from({ length: 9 }, () => loan({ disbursementDate: '2024-02-01', outcome: observed(true) })),
    loan({ disbursementDate: '2024-02-01', outcome: observed(true, { source: 'Model prediction' }) }),
    loan(),
  ];
  const result = analyzeAt(rows);
  const cohort = result.charts.find(chart => chart.id === 'cohort-outcomes');
  assert.deepEqual(cohort.option.series[0].data, [0, null, null]);
  assert.deepEqual(cohort.coverage, [
    { group: '2024-01', present: 10, total: 11 },
    { group: '2024-02', present: 9, total: 10 },
    { group: 'Missing', present: 0, total: 1 },
  ]);
  assert.equal(cohort.coverageLabel, 'Known outcomes');
  const suppressed = analyzeAt(rows.slice(11)).charts.find(chart => chart.id === 'cohort-outcomes');
  assert.match(suppressed.unavailableReason, /10 known/);
  assert.deepEqual(suppressed.option.series[0].data, [null, null]);
  assert.deepEqual(suppressed.coverage, cohort.coverage.slice(1));
});


test('supported catalog contains distinct financial comparisons, not placeholders or repeated pairs', () => {
  const rows = Array.from({ length: 20 }, (_, index) => loan({ id: `catalog-${index}`, status: index < 10 ? 'OPEN' : 'CLOSED', amount: 100, outstanding: 50, principalReceived: 50, interestReceived: 12, fees: 2, netReceived: 60, netEarned: 10, tenureMonths: 12, apr: 15, disbursementDate: '2024-01-01', attributes: { currency: 'USD', creditScore: 700, riskBand: 'A' }, demographics: { ageBand: '25-34', incomeBand: 'middle', gender: 'female', borrowerType: 'individual' }, outcome: observed(index % 2 === 0) }));
  const before = structuredClone(rows);
  const result = analyzeAt(rows);
  const catalog = result.charts.filter(chart => chart.comparison);
  assert.ok(catalog.length >= 100);
  assert.equal(new Set(result.charts.map(chart => chart.id)).size, result.charts.length);
  assert.equal(new Set(catalog.map(chart => `${chart.comparison.dimension}:${chart.comparison.metric}`)).size, catalog.length);
  assert.deepEqual(result.unavailableComparisons, []);
  assert.deepEqual(comparison(result, 'status', 'netEarned').option.series[0].data, [100, 100]);
  assert.deepEqual(comparison(result, 'status', 'npaRate').option.series[0].data, [50, 50]);
  for (const chart of catalog) {
    assert.ok(chart.option.series[0].data.some(Number.isFinite));
    assert.equal(chart.option.tooltip.renderMode, 'richText');
    assert.equal(chart.coverage.length, chart.option.xAxis.data.length);
  }
  assert.deepEqual(rows, before);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('matched-row ratios exclude absent and nonpositive denominators without losing rebates or zero numerators', () => {
  const rows = [
    loan({ amount: 100, interestReceived: 10, fees: -2, principalReceived: 40, netReceived: 48, netEarned: -2 }),
    loan({ amount: 300, interestReceived: 30, fees: 0, principalReceived: 150, netReceived: 180, netEarned: 0 }),
    loan({ amount: 1000 }),
    loan({ amount: null, fees: 900, interestReceived: null }),
    loan({ amount: 0, fees: 900, interestReceived: 0 }),
    loan({ amount: -100, fees: 900, interestReceived: -1 })
  ];
  const result = analyzeAt(rows);
  near(comparison(result, 'status', 'feesToInvested').option.series[0].data[0], -0.5);
  near(comparison(result, 'status', 'feesToInterest').option.series[0].data[0], -5);
  near(comparison(result, 'status', 'earnedToInvested').option.series[0].data[0], -0.5);
  near(comparison(result, 'status', 'receiptsToInvested').option.series[0].data[0], 57);
  near(result.insights.find(item => item.id === 'principal-recovery').value, 47.5);
  assert.deepEqual(comparison(result, 'status', 'feesToInvested').coverage, [{ group: 'OPEN', present: 2, total: 6 }]);
  assert.equal(comparison(result, 'status', 'netEarned').option.series[0].data[0], -2);
  assert.match(comparison(result, 'status', 'feesToInvested').description, /never deducted again/);
});

test('unsupported dimensions and ratios are disclosed separately, including null, zero and overflowing denominators', () => {
  for (const amount of [null, 0, -1, Infinity]) {
    const result = analyzeAt([loan({ amount, fees: 0 })]);
    assert.equal(comparison(result, 'status', 'feesToInvested'), undefined);
    assert.equal(result.insights.find(item => item.id === 'ratio-feesToInvested').value, null);
    assert.ok(result.unavailableComparisons.some(item => item.dimension === 'status' && item.metric === 'feesToInvested' && /positive denominator/.test(item.reason)));
    assert.equal(comparison(result, 'creditScore', 'fees'), undefined);
    assert.ok(result.unavailableComparisons.some(item => item.dimension === 'creditScore' && item.metric === 'fees' && /dimension labels/.test(item.reason)));
  }
  const overflowing = analyzeAt([loan({ amount: Number.MAX_VALUE, fees: Number.MAX_VALUE }), loan({ amount: Number.MAX_VALUE, fees: Number.MAX_VALUE })]);
  assert.equal(comparison(overflowing, 'status', 'feesToInvested'), undefined);
  assert.equal(overflowing.insights.find(item => item.id === 'ratio-feesToInvested').value, null);
  const zero = analyzeAt([loan({ amount: 100, fees: 0 })]);
  assert.equal(comparison(zero, 'status', 'feesToInvested').option.series[0].data[0], 0);
  const empty = analyzeAt([]);
  assert.equal(empty.charts.filter(chart => chart.comparison).length, 0);
  assert.equal(empty.unavailableComparisons.length, 150);
});

test('comparison currency gates omit incompatible money but preserve eligible bounded outcome rates', () => {
  for (const secondCurrency of ['EUR', null]) {
    const rows = Array.from({ length: 20 }, (_, index) => loan({ amount: 100, fees: 2, attributes: { currency: index < 10 ? 'USD' : secondCurrency }, outcome: observed(index < 10) }));
    const result = analyzeAt(rows);
    assert.equal(comparison(result, 'status', 'amount'), undefined);
    assert.equal(comparison(result, 'status', 'feesToInvested'), undefined);
    assert.ok(result.unavailableComparisons.some(item => item.dimension === 'status' && item.metric === 'feesToInvested' && /currencies/.test(item.reason)));
    const rates = comparison(result, 'status', 'npaRate').option.series[0].data;
    assert.deepEqual(rates, [50]);
    assert.ok(rates.every(value => value >= 0 && value <= 100));
  }
  const unspecified = analyzeAt([loan({ amount: 100, fees: -1 })]);
  assert.equal(comparison(unspecified, 'status', 'feesToInvested').option.series[0].data[0], -1);
  assert.match(comparison(unspecified, 'status', 'feesToInvested').description, /Currency is unspecified/);
});

test('band boundaries and hostile supplied labels remain literal while unknown demographic labels stay coarse', () => {
  const rows = [
    loan({ amount: 100, apr: 10, tenureMonths: 12, attributes: { creditScore: 700, riskBand: '<img onerror=alert(1)>' }, demographics: { ageBand: 'private age' } }),
    loan({ amount: 100, apr: 9.99, tenureMonths: 11.99, attributes: { creditScore: 699.99, riskBand: 'A' }, demographics: { ageBand: '25-34' } }),
    loan({ amount: 100, apr: -1, tenureMonths: null, attributes: { creditScore: -1 } })
  ];
  const result = analyzeAt(rows);
  assert.deepEqual(comparison(result, 'apr', 'amount').option.xAxis.data, ['5–<10%', '10–<15%', 'Missing']);
  assert.deepEqual(comparison(result, 'tenure', 'amount').option.xAxis.data, ['6–<12 months', '12–<24 months', 'Missing']);
  assert.deepEqual(comparison(result, 'creditScore', 'amount').option.xAxis.data, ['650–<700', '700–<750', 'Missing']);
  assert.ok(comparison(result, 'riskBand', 'amount').option.xAxis.data.includes('<img onerror=alert(1)>'));
  assert.deepEqual(comparison(result, 'ageBand', 'amount').option.xAxis.data, ['25-34', 'unknown']);
});

test('dimension outcome comparisons suppress small known groups and exclude predicted or future labels', () => {
  const rows = [
    ...Array.from({ length: 10 }, (_, index) => loan({ status: 'CLOSED', outcome: observed(index < 2) })),
    ...Array.from({ length: 9 }, () => loan({ outcome: observed(true) })),
    loan({ outcome: observed(true, { source: 'Model prediction' }) }),
    loan({ outcome: observed(true, { observedAt: '2025-01-02' }) })
  ];
  const result = analyzeAt(rows);
  assert.deepEqual(comparison(result, 'status', 'npaRate').option.series[0].data, [20, null]);
  assert.deepEqual(comparison(result, 'status', 'npaCount').option.series[0].data, [2, null]);
  assert.deepEqual(comparison(result, 'status', 'npaRate').coverage, [{ group: 'CLOSED', present: 10, total: 10 }, { group: 'OPEN', present: 9, total: 11 }]);
  const suppressed = analyzeAt(rows.filter(row => row.status === 'OPEN'));
  assert.equal(comparison(suppressed, 'status', 'npaRate'), undefined);
  assert.ok(suppressed.unavailableComparisons.some(item => item.dimension === 'status' && item.metric === 'npaRate' && /10 eligible/.test(item.reason)));
});

test('matched returns weight positive investment rather than averaging loan percentages', () => {
  const result = analyzeAt([
    loan({ amount: 100, netEarned: 10 }),
    loan({ amount: 300, netEarned: -30 }),
    loan({ amount: 10000 }),
    loan({ amount: 0, netEarned: 1000 }),
    loan({ amount: null, netEarned: 1000 })
  ]);
  near(comparison(result, 'status', 'earnedToInvested').option.series[0].data[0], -5);
  near(result.insights.find(item => item.id === 'ratio-earnedToInvested').value, -5);
  assert.deepEqual(comparison(result, 'status', 'earnedToInvested').coverage, [{ group: 'OPEN', present: 2, total: 5 }]);
});

test('observed NPA comparisons retain exact zero and hundred percent endpoints', () => {
  const rows = Array.from({ length: 20 }, (_, index) => loan({
    id: `endpoint-${index}`, status: index < 10 ? 'CLOSED' : 'OPEN', outcome: observed(index >= 10)
  }));
  const result = analyzeAt(rows);
  assert.deepEqual(comparison(result, 'status', 'npaRate').option.series[0].data, [0, 100]);
  assert.deepEqual(comparison(result, 'status', 'npaCount').option.series[0].data, [0, 10]);
});

test('bounding keeps missing labels separate and never manufactures support from missing rows', () => {
  const rows = Array.from({ length: 30 }, (_, index) => loan({ attributes: { riskBand: `band-${index}` } }));
  rows.push(loan({ amount: 1000, fees: -5 }));
  const unsupported = analyzeAt(rows);
  assert.equal(comparison(unsupported, 'riskBand', 'amount'), undefined);
  assert.equal(comparison(unsupported, 'riskBand', 'feesToInvested'), undefined);
  assert.ok(unsupported.unavailableComparisons.some(item => item.dimension === 'riskBand' && item.metric === 'amount'));
  rows[0].amount = 100;
  const result = analyzeAt(rows);
  const chart = comparison(result, 'riskBand', 'amount');
  assert.equal(chart.option.xAxis.data.length, result.comparisonCatalog.maximumGroupsPerChart);
  const missingIndex = chart.option.xAxis.data.indexOf('Missing');
  assert.ok(missingIndex >= 0);
  assert.equal(chart.option.series[0].data[missingIndex], 1000);
  assert.equal(chart.coverage[missingIndex].total, 1);
  assert.equal(chart.option.series[0].data.reduce((sum, value) => sum + (value ?? 0), 0), 1100);
});

test('comparison groups are bounded without discarding balances or mutating inputs', () => {
  const rows = Array.from({ length: 30 }, (_, index) => loan({ id: `bounded-${index}`, amount: 100, netEarned: 11, attributes: { currency: 'USD', riskBand: `band-${index}` }, demographics: { gender: 'female' } }));
  rows.push(loan({ amount: 100, attributes: { currency: 'USD', riskBand: 'Other groups (combined)' } }));
  const before = structuredClone(rows);
  for (const row of rows) { Object.freeze(row.attributes); Object.freeze(row); }
  Object.freeze(rows);
  const result = analyzeAt(rows);
  const chart = comparison(result, 'riskBand', 'amount');
  assert.equal(chart.originalGroupCount, 31);
  assert.equal(chart.option.xAxis.data.length, result.comparisonCatalog.maximumGroupsPerChart);
  assert.equal(new Set(chart.option.xAxis.data).size, chart.option.xAxis.data.length);
  assert.equal(chart.option.series[0].data.reduce((sum, value) => sum + value, 0), 3100);
  assert.equal(chart.coverage.reduce((sum, item) => sum + item.total, 0), 31);
  assert.equal(comparison(result, 'gender', 'earnedToInvested').option.series[0].data[0], 11);
  assert.match(comparison(result, 'gender', 'amount').description, /never policy gates/);
  assert.deepEqual(rows, before);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.equal(new Set(result.charts.map(item => item.id)).size, result.charts.length);
  assert.equal(result.comparisonCatalog.generatedCharts, result.charts.filter(item => item.comparison).length);
});
