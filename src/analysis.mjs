import { buildReferenceCharts } from './reference-analysis.mjs';

const NUMERIC_FIELDS = ['amount', 'outstanding', 'principalReceived', 'interestReceived', 'fees', 'netReceived', 'netEarned', 'tenureMonths', 'apr', 'daysPastDue'];
const LABELS = { amount: 'Invested', outstanding: 'Outstanding', principalReceived: 'Principal received', interestReceived: 'Interest received', fees: 'Fees', netReceived: 'Net received', netEarned: 'Net earned', tenureMonths: 'Tenure (months)', apr: 'APR (%)', daysPastDue: 'Days past due', status: 'Status' };
const CURRENCY_LIMITATION = 'Monetary results are unavailable for mixed currencies or a mixture of specified and unspecified currencies. No exchange rates are assumed.';
const DAY = 86400000;
const DEMOGRAPHICS = {
  ageBand: ['under-18', '18-24', '25-34', '35-44', '45-54', '55-64', '65+', 'unknown'],
  incomeBand: ['low', 'middle', 'high', 'unknown'],
  gender: ['female', 'male', 'non-binary', 'other', 'unknown'],
  borrowerType: ['individual', 'business', 'other', 'unknown']
};
const OUTCOME_MINIMUM = 10;
const OUTCOME_NOTE = 'Only explicit observed NPA labels with valid date and source through the as-of date are included. Missing, invalid, future and predicted labels are excluded, not treated as non-NPA. Counts and rates are suppressed below 10 known outcomes. Descriptive associations are not causal or lending recommendations; follow-up time, selection and missing labels can differ across groups. Current DPD never establishes lifetime NPA.';
const finite = value => typeof value === 'number' && Number.isFinite(value);
const own = (object, key) => object != null && Object.hasOwn(object, key);

function dateDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const stamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value ? stamp / DAY : null;
}

function currencyFor(row) {
  const value = row.attributes?.currency;
  return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : null;
}

function comparableCurrency(rows) {
  return new Set(rows.map(currencyFor)).size <= 1;
}

function total(rows, field) {
  let sum = 0;
  let present = false;
  for (const row of rows) {
    if (finite(row[field])) { sum += row[field]; present = true; }
  }
  return present && finite(sum) ? sum : null;
}

function overdue(rows) {
  let count = 0;
  let present = false;
  for (const row of rows) {
    if (finite(row.daysPastDue)) { present = true; if (row.daysPastDue > 0) count++; }
  }
  return present ? count : null;
}

/** Actual dated cash flows only, ACT/365. Returns percent, never a forecast.
 * Non-conventional net cash flows (more than one sign change) are conservatively
 * rejected: scanning for roots cannot prove uniqueness or detect touching roots.
 * Supported annual rate range is -99.9999% to 100,000,000%.
 */
export function xirr(flows) {
  if (!Array.isArray(flows) || flows.length < 2) return null;
  const dates = new Map();
  for (const flow of flows) {
    const day = dateDay(flow?.date);
    if (day === null || !finite(flow?.amount)) return null;
    const amount = (dates.get(day) ?? 0) + flow.amount;
    if (!finite(amount)) return null;
    dates.set(day, amount);
  }
  const entries = [...dates].filter(([, amount]) => amount !== 0).sort((a, b) => a[0] - b[0]);
  if (entries.length < 2) return null;
  let changes = 0;
  for (let i = 1; i < entries.length; i++) if (Math.sign(entries[i][1]) !== Math.sign(entries[i - 1][1])) changes++;
  if (changes !== 1) return null;
  const start = entries[0][0];
  const terms = entries.map(([day, amount]) => ({ years: (day - start) / 365, log: Math.log(Math.abs(amount)), sign: Math.sign(amount) }));
  // Positive scaling avoids overflow even for long durations / rates near -100%.
  function npvSign(logRate) {
    let max = -Infinity;
    for (const term of terms) max = Math.max(max, term.log - term.years * logRate);
    let value = 0;
    for (const term of terms) value += term.sign * Math.exp(term.log - term.years * logRate - max);
    return Math.sign(value);
  }
  let low = Math.log(0.000001);
  let high = Math.log1p(1000000);
  let lowSign = npvSign(low);
  const highSign = npvSign(high);
  if (lowSign === 0) return Math.expm1(low) * 100;
  if (highSign === 0) return Math.expm1(high) * 100;
  if (lowSign === highSign) return null;
  for (let i = 0; i < 160; i++) {
    const middle = (low + high) / 2;
    const sign = npvSign(middle);
    if (sign === 0 || high - low < 1e-13) return Math.expm1(middle) * 100;
    if (sign === lowSign) { low = middle; lowSign = sign; } else high = middle;
  }
  return null;
}

function valueFor(row, key) {
  if (key === 'status' || NUMERIC_FIELDS.includes(key)) return row[key];
  const attribute = key.startsWith('attributes.') ? key.slice(11) : key;
  return own(row.attributes, attribute) ? row.attributes[attribute] : null;
}

function groupRows(rows, getLabel) {
  const groups = new Map();
  for (const row of rows) {
    const label = getLabel(row);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(row);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
}

export function compareDimension(rows, key) {
  if (typeof key !== 'string') throw new Error('Choose a dimension key.');
  const comparable = comparableCurrency(rows);
  return groupRows(rows, row => {
    const value = valueFor(row, key);
    return finite(value) || (typeof value === 'string' && value.trim()) ? String(value) : 'Missing';
  }).map(([label, group]) => ({ label, count: group.length, invested: comparable ? total(group, 'amount') : null, netEarned: comparable ? total(group, 'netEarned') : null, overdueCount: overdue(group) }));
}

const RULES = {
  minApr: { field: 'apr', label: 'APR', compare: (value, limit) => value >= limit },
  maxTenureMonths: { field: 'tenureMonths', label: 'Tenure (months)', compare: (value, limit) => value <= limit },
  maxDaysPastDue: { field: 'daysPastDue', label: 'Days past due', compare: (value, limit) => value <= limit },
  minCreditScore: { field: 'attributes.creditScore', label: 'Credit score', compare: (value, limit) => value >= limit }
};

/** Research gates only. Any unknown required input prevents PASS. */
export function evaluatePolicy(rows, policy = {}) {
  const entries = policy && typeof policy === 'object' && !Array.isArray(policy) ? Object.entries(policy) : [['invalidPolicy', null]];
  return rows.map(row => {
    let failed = false;
    let unknown = false;
    let active = 0;
    const reasons = [];
    for (const [key, limit] of entries) {
      const rule = own(RULES, key) ? RULES[key] : null;
      if (!rule) { unknown = true; reasons.push(`Unsupported policy gate: ${key}.`); continue; }
      if (limit === null || limit === undefined || limit === '') continue;
      active++;
      if (!finite(limit) || limit < 0) { unknown = true; reasons.push(`${rule.label} threshold must be a non-negative finite number.`); continue; }
      const value = valueFor(row, rule.field);
      if (!finite(value) || value < 0) { unknown = true; reasons.push(`${rule.label} is missing or invalid.`); }
      else if (!rule.compare(value, limit)) { failed = true; reasons.push(`${rule.label} ${value} does not satisfy ${key} ${limit}.`); }
    }
    if (active === 0) { unknown = true; reasons.push('No policy gates are enabled.'); }
    if (!unknown && !failed) reasons.push('All enabled research gates are satisfied; this is not an investment recommendation.');
    return { id: row.id, status: failed ? 'FAIL' : unknown ? 'UNKNOWN' : 'PASS', reasons };
  });
}

function bar(id, title, description, labels, series, unavailableReason) {
  const hasValue = series.some(item => item.data.some(finite));
  return {
    id, title, description,
    option: {
      animation: false,
      tooltip: { trigger: 'axis', renderMode: 'richText' },
      legend: { data: series.map(item => item.name), type: 'scroll' },
      grid: { left: 60, right: 20, top: 45, bottom: 70, containLabel: true },
      xAxis: { type: 'category', data: labels, axisLabel: { rotate: labels.length > 8 ? 35 : 0 } },
      yAxis: { type: 'value' },
      series: series.map(item => ({ type: 'bar', ...item }))
    },
    ...(!hasValue || unavailableReason ? { unavailableReason: unavailableReason || 'No supplied values for this chart.' } : {})
  };
}

// A receipt-only loan must never borrow another loan's funding history.
function usableFlows(row, cutoff) {
  if (!Array.isArray(row.cashflows) || row.cashflows.length === 0) return null;
  const flows = [];
  let firstFunding = Infinity;
  let firstReceipt = Infinity;
  for (const flow of row.cashflows) {
    const day = dateDay(flow?.date);
    if (day === null || !finite(flow?.amount)) return null;
    if (day > cutoff) continue;
    flows.push(flow);
    if (flow.amount < 0) firstFunding = Math.min(firstFunding, day);
    if (flow.amount > 0) firstReceipt = Math.min(firstReceipt, day);
  }
  return firstFunding < Infinity && firstFunding <= firstReceipt ? flows : null;
}

function realizedRate(rows, cutoff) {
  if (rows.length === 0 || !comparableCurrency(rows)) return null;
  const flows = [];
  for (const row of rows) {
    const usable = usableFlows(row, cutoff);
    if (usable === null) return null;
    for (const flow of usable) flows.push(flow);
  }
  return xirr(flows);
}

function concentration(rows) {
  if (!rows.length || rows.some(row => !finite(row.outstanding) || row.outstanding < 0)) return null;
  const sum = total(rows, 'outstanding');
  if (!(sum > 0)) return null;
  return rows.reduce((hhi, row) => hhi + (row.outstanding / sum) ** 2 * 10000, 0);
}

function dimensionsFor(rows) {
  const dimensions = ['status', ...NUMERIC_FIELDS].filter(key => rows.some(row => valueFor(row, key) != null)).map(key => ({ key, label: LABELS[key], type: key === 'status' ? 'string' : 'number' }));
  const attributes = new Map();
  for (const row of rows) {
    for (const [key, value] of Object.entries(row.attributes ?? {})) {
      if (!finite(value) && !(typeof value === 'string' && value.trim())) continue;
      const type = finite(value) ? 'number' : 'string';
      attributes.set(key, attributes.has(key) && attributes.get(key) !== type ? 'string' : type);
    }
  }
  for (const [key, type] of [...attributes].sort(([a], [b]) => a.localeCompare(b))) dimensions.push({ key: `attributes.${key}`, label: key, type });
  return dimensions;
}

function bucket(value, cuts, suffix = '') {
  if (!finite(value) || value < 0) return 'Missing';
  let previous = 0;
  for (const cut of cuts) {
    if (value < cut) return `${previous}–<${cut}${suffix}`;
    previous = cut;
  }
  return `${previous}+${suffix}`;
}

function groupedChart(id, title, description, groups, fields) {
  return bar(id, title, description, groups.map(([label]) => label), fields.map(([field, name]) => ({ name, data: groups.map(([, rows]) => field === 'count' ? rows.length : total(rows, field)) })));
}

function observedOutcome(row, cutoff) {
  const outcome = row.outcome;
  if (!outcome || typeof outcome.npa !== 'boolean') return null;
  const day = dateDay(outcome.observedAt);
  if (day === null || day > cutoff || outcome.observedAt < '1900-01-01' || outcome.observedAt > '2200-12-31') return null;
  if (typeof outcome.source !== 'string' || !outcome.source.trim() || outcome.source.length > 120 || /[\u0000-\u001f\u007f]/.test(outcome.source)) return null;
  if (/\b(?:predicted|prediction|forecast|model|proxy)\b/i.test(outcome.source)) return null;
  for (const key of ['predicted', 'forecast']) if (own(outcome, key) && outcome[key] !== false) return null;
  for (const key of ['actual', 'observed']) if (own(outcome, key) && outcome[key] !== true) return null;
  if (own(outcome, 'type') && !['ACTUAL', 'OBSERVED'].includes(outcome.type)) return null;
  return outcome.npa;
}

function demographicGroup(row, dimension) {
  const value = row.demographics?.[dimension];
  return DEMOGRAPHICS[dimension].includes(value) ? value : 'unknown';
}

function outcomeCounts(rows, outcomes) {
  let knownOutcomes = 0;
  let npaCount = 0;
  for (const row of rows) {
    const outcome = outcomes.get(row);
    if (outcome !== null) { knownOutcomes++; if (outcome) npaCount++; }
  }
  const suppressed = knownOutcomes < OUTCOME_MINIMUM;
  return { total: rows.length, knownOutcomes, npaCount: suppressed ? null : npaCount, npaRate: suppressed ? null : npaCount / knownOutcomes * 100, missingOutcomes: rows.length - knownOutcomes, suppressed };
}

const COMPARISON_GROUP_LIMIT = 24;
const COMPARISON_METRICS = [
  ...['amount', 'outstanding', 'principalReceived', 'interestReceived', 'fees', 'netReceived', 'netEarned'].map(field => ({ key: field, label: LABELS[field], kind: 'money', field })),
  { key: 'npaCount', label: 'Observed NPA count', kind: 'count', outcome: true },
  { key: 'npaRate', label: 'Observed NPA rate (%)', kind: 'percent', outcome: true },
  { key: 'principalRecovery', label: 'Principal received / invested (%)', kind: 'percent', numerator: 'principalReceived', denominator: 'amount' },
  { key: 'interestToInvested', label: 'Interest received / invested (%)', kind: 'percent', numerator: 'interestReceived', denominator: 'amount' },
  { key: 'feesToInvested', label: 'Fees / invested (%)', kind: 'percent', numerator: 'fees', denominator: 'amount' },
  { key: 'feesToInterest', label: 'Fees / interest received (%)', kind: 'percent', numerator: 'fees', denominator: 'interestReceived' },
  { key: 'receiptsToInvested', label: 'Net receipts / invested (%)', kind: 'percent', numerator: 'netReceived', denominator: 'amount' },
  { key: 'earnedToInvested', label: 'Net earned / invested (%)', kind: 'percent', numerator: 'netEarned', denominator: 'amount' }
];
const RATIO_NOTE = 'Ratio of sums on the same matched rows, not an average of loan ratios. Only finite supplied numerators and finite strictly positive denominators qualify; missing, zero and negative denominators are excluded. Signed rebates and losses are preserved. Fees are never deducted again from supplied net amounts. These snapshot ratios are not annualized, promised ROI or forecasts; open loans have incomplete lives.';

function matchedRatio(rows, numerator, denominator) {
  let numeratorTotal = 0;
  let denominatorTotal = 0;
  let present = 0;
  for (const row of rows) {
    if (!finite(row[numerator]) || !finite(row[denominator]) || row[denominator] <= 0) continue;
    numeratorTotal += row[numerator];
    denominatorTotal += row[denominator];
    present++;
  }
  const value = present && finite(numeratorTotal) && finite(denominatorTotal) && denominatorTotal > 0 ? numeratorTotal / denominatorTotal * 100 : null;
  return { value: finite(value) ? value : null, present, total: rows.length };
}

function comparisonDimensions(rows) {
  const specifications = [
    { key: 'status', label: 'status', category: 'coverage', group: row => typeof row.status === 'string' && row.status.trim() ? row.status : 'Missing' },
    { key: 'cohort', label: 'disbursement month', category: 'cohorts', group: row => dateDay(row.disbursementDate) === null ? 'Missing' : row.disbursementDate.slice(0, 7) },
    { key: 'tenure', label: 'supplied tenure band', category: 'risk', group: row => bucket(row.tenureMonths, [3, 6, 12, 24, 36, 60], ' months') },
    { key: 'apr', label: 'supplied APR band', category: 'risk', group: row => bucket(row.apr, [5, 10, 15, 20, 30, 50], '%') },
    { key: 'creditScore', label: 'supplied credit-score band', category: 'risk', group: row => bucket(row.attributes?.creditScore, [550, 600, 650, 700, 750, 800]) },
    { key: 'riskBand', label: 'supplied risk band', category: 'risk', group: row => typeof row.attributes?.riskBand === 'string' && row.attributes.riskBand.trim() ? row.attributes.riskBand : 'Missing' },
    ...Object.keys(DEMOGRAPHICS).map(key => ({ key, label: ({ ageBand: 'age band', incomeBand: 'income band', gender: 'gender', borrowerType: 'borrower type' })[key], category: 'outcomes', group: row => demographicGroup(row, key) }))
  ];
  return specifications.map(specification => {
    const groups = groupRows(rows, specification.group);
    const originalGroupCount = groups.length;
    if (groups.length > COMPARISON_GROUP_LIMIT) {
      const labels = new Set(groups.map(([label]) => label));
      let otherLabel = 'Other groups (combined)';
      while (labels.has(otherLabel)) otherLabel += ' *';
      const missingLabel = own(DEMOGRAPHICS, specification.key) ? 'unknown' : 'Missing';
      const missingIndex = groups.findIndex(([label]) => label === missingLabel);
      const missing = missingIndex < 0 ? null : groups.splice(missingIndex, 1)[0];
      const remainder = groups.splice(COMPARISON_GROUP_LIMIT - 1 - (missing ? 1 : 0));
      groups.push([otherLabel, remainder.flatMap(([, members]) => members)]);
      if (missing) groups.push(missing);
    }
    return { ...specification, groups, originalGroupCount };
  });
}

function comparisonCatalog(rows, outcomes, comparable, currencyNote, snapshotNote) {
  const charts = [];
  const unavailable = [];
  for (const dimension of comparisonDimensions(rows)) {
    const hasDimension = dimension.groups.some(([label]) => label !== 'Missing' && label !== 'unknown');
    const groupOutcomes = dimension.groups.map(([, members]) => outcomeCounts(members, outcomes));
    for (const metric of COMPARISON_METRICS) {
      const values = dimension.groups.map(([, members], index) => metric.outcome
        ? { value: groupOutcomes[index][metric.key], present: groupOutcomes[index].knownOutcomes, total: members.length }
        : metric.field
          ? { value: total(members, metric.field), present: members.filter(row => finite(row[metric.field])).length, total: members.length }
          : matchedRatio(members, metric.numerator, metric.denominator));
      const monetary = !metric.outcome;
      const supported = values.some((item, index) => finite(item.value) && !['Missing', 'unknown'].includes(dimension.groups[index][0]));
      const reason = !hasDimension ? 'No supplied valid dimension labels.' : monetary && !comparable ? CURRENCY_LIMITATION : !supported ? metric.outcome ? 'No supplied group has at least 10 eligible observed outcomes.' : metric.field ? 'No finite supplied metric values in a known dimension group.' : 'No matched finite numerator and strictly positive denominator produce a finite ratio in a known dimension group.' : null;
      if (reason) {
        unavailable.push({ dimension: dimension.key, metric: metric.key, reason });
        continue;
      }
      // Existing outcome-rate views already represent these exact pairs.
      if (metric.key === 'npaRate' && (dimension.key === 'cohort' || own(DEMOGRAPHICS, dimension.key))) continue;
      const id = dimension.key === 'riskBand' && metric.key === 'amount' ? 'dimension-attributes.riskBand' : `comparison-${dimension.key}-${metric.key}`;
      const description = `Supplied ${dimension.label}; missing labels remain separate. Descriptive associations only, not causal or lending recommendations. Coarse demographics are never policy gates. Cohort age, selection and missing data differ across groups. At most ${COMPARISON_GROUP_LIMIT} groups are displayed; excess groups are combined, not discarded. ` + (metric.outcome ? OUTCOME_NOTE : metric.field ? snapshotNote + ' Supplied signs preserved; fees are not subtracted again from net amounts.' : RATIO_NOTE) + (monetary ? currencyNote : '');
      const chart = bar(id, `${metric.label} by ${dimension.label}`, description, dimension.groups.map(([label]) => label), [{ name: metric.label, data: values.map(item => item.value) }]);
      chart.category = dimension.category;
      chart.monetary = monetary;
      chart.comparison = { dimension: dimension.key, metric: metric.key };
      chart.originalGroupCount = dimension.originalGroupCount;
      chart.coverage = values.map((item, index) => ({ group: dimension.groups[index][0], present: item.present, total: item.total }));
      chart.coverageLabel = metric.outcome ? 'Known outcomes' : metric.field ? 'Present' : 'Matched';
      charts.push(chart);
    }
  }
  return { charts, unavailable };
}

export function analyze(rows, { asOf = new Date().toISOString().slice(0, 10) } = {}) {
  if (!Array.isArray(rows)) throw new Error('Analysis requires an array of normalized loans.');
  const cutoff = dateDay(asOf);
  if (cutoff === null) throw new Error('As-of date must be a valid YYYY-MM-DD date.');
  const open = rows.filter(row => row.status === 'OPEN');
  const closed = rows.filter(row => row.status === 'CLOSED');
  const comparable = comparableCurrency(rows);
  const summary = {
    count: rows.length, openCount: open.length, closedCount: closed.length,
    invested: comparable ? total(rows, 'amount') : null, outstanding: comparable ? total(rows, 'outstanding') : null, netEarned: comparable ? total(rows, 'netEarned') : null,
    xirrPercent: comparable ? realizedRate(rows, cutoff) : null, closedXirrPercent: comparable ? realizedRate(closed, cutoff) : null,
    overdueCount: overdue(rows), concentrationHHI: comparable ? concentration(rows) : null
  };
  const coverage = NUMERIC_FIELDS.map(field => ({ field, present: rows.filter(row => finite(row[field])).length, total: rows.length }));
  for (const field of ['disbursementDate', 'closureDate']) coverage.push({ field, present: rows.filter(row => dateDay(row[field]) !== null).length, total: rows.length });
  coverage.push({ field: 'cashflows', present: rows.filter(row => usableFlows(row, cutoff) !== null).length, total: rows.length });
  coverage.push({ field: 'currency', present: rows.filter(row => currencyFor(row) !== null).length, total: rows.length });
  coverage.push({ field: 'comparableCurrency', present: comparable ? rows.length : 0, total: rows.length });
  const outcomes = new Map(rows.map(row => [row, observedOutcome(row, cutoff)]));
  const observed = outcomeCounts(rows, outcomes);
  coverage.push({ field: 'outcome.npa', present: observed.knownOutcomes, total: rows.length });
  const demographicComparisons = [];
  for (const dimension of Object.keys(DEMOGRAPHICS)) {
    coverage.push({ field: `demographics.${dimension}`, present: rows.filter(row => demographicGroup(row, dimension) !== 'unknown').length, total: rows.length });
    for (const [group, members] of groupRows(rows, row => demographicGroup(row, dimension))) demographicComparisons.push({ dimension, group, ...outcomeCounts(members, outcomes) });
  }
  const dimensions = dimensionsFor(rows);
  for (const dimension of dimensions.filter(item => item.key.startsWith('attributes.'))) coverage.push({ field: dimension.key, present: rows.filter(row => valueFor(row, dimension.key) != null).length, total: rows.length });
  const currencyNote = !comparable ? ` ${CURRENCY_LIMITATION}` : rows.length && currencyFor(rows[0]) === null ? ' Currency is unspecified for every loan; the source must establish common units before interpreting monetary results.' : ' Monetary results use the single supplied currency; no conversion is performed.';
  const snapshotNote = 'Supplied snapshot values, not historical reconstructed balances. Missing values are excluded; consult coverage before interpreting partial totals.';
  const groups = [['OPEN', open], ['CLOSED', closed]];
  const charts = [
    bar('status', 'Loan status', snapshotNote, ['OPEN', 'CLOSED'], [{ name: 'Loans', data: rows.length ? [open.length, closed.length] : [] }]),
    groupedChart('open-closed', 'Open / closed comparison', snapshotNote, groups, [['amount', 'Invested'], ['outstanding', 'Outstanding'], ['netEarned', 'Net earned']]),
    bar('realized-xirr', 'Actual cash-flow XIRR (%)', `ACT/365 through ${asOf}. No outstanding balance or forecast added. Open-loan results are incomplete-life cash-flow returns, not total investment performance. Each included loan requires a valid funding outflow on or before its first receipt, within the cutoff. Cash-flow coverage counts loans meeting this requirement, not proof of a complete history. Missing funding, invalid flows, ambiguous signs, or out-of-range roots are unavailable.`, ['All loans', 'Open', 'Closed'], [{ name: 'XIRR (%)', data: [summary.xirrPercent, comparable ? realizedRate(open, cutoff) : null, summary.closedXirrPercent] }]),
    groupedChart('receipts-fees', 'Receipts, earnings and fees', snapshotNote + ' Fees are shown as supplied; never subtracted a second time from net earned.', groups, [['principalReceived', 'Principal received'], ['interestReceived', 'Interest received'], ['fees', 'Fees'], ['netReceived', 'Net received'], ['netEarned', 'Net earned']]),
    groupedChart('overdue', 'Reported delinquency', 'Days past due as supplied; the as-of setting does not age or infer delinquency. Missing is not current.', groupRows(rows, row => !finite(row.daysPastDue) || row.daysPastDue < 0 ? 'Missing' : row.daysPastDue === 0 ? 'Current (0)' : row.daysPastDue <= 30 ? '1–30 days' : row.daysPastDue <= 60 ? '31–60 days' : row.daysPastDue <= 90 ? '61–90 days' : '91+ days'), [['count', 'Loans']]),
    groupedChart('apr', 'Supplied APR distribution', 'Quoted APR is not realized yield. Missing APR stays in its own group.', groupRows(rows, row => bucket(row.apr, [5, 10, 15, 20, 30, 50], '%')), [['count', 'Loans']]),
    groupedChart('tenure', 'Supplied tenure distribution', 'Contractual tenure in months; no dates are inferred.', groupRows(rows, row => bucket(row.tenureMonths, [3, 6, 12, 24, 36, 60], ' months')), [['count', 'Loans']]),
    groupedChart('cohort', 'Disbursement cohorts', 'Calendar month of supplied disbursement date. Cohorts differ in age and are not causal comparisons. Missing dates remain separate.', groupRows(rows, row => dateDay(row.disbursementDate) === null ? 'Missing' : row.disbursementDate.slice(0, 7)), [['amount', 'Invested'], ['outstanding', 'Outstanding'], ['netEarned', 'Net earned']])
  ];
  const exposures = rows.filter(row => finite(row.outstanding) && row.outstanding >= 0).sort((a, b) => b.outstanding - a.outstanding || String(a.id).localeCompare(String(b.id)));
  const top = exposures.slice(0, 20);
  charts.push(bar('exposure', 'Largest reported outstanding exposures', `Largest ${top.length} supplied non-negative loan balances. Missing balances are excluded. Exposure is per loan, not per borrower.`, top.map(row => row.id), [{ name: 'Outstanding', data: top.map(row => row.outstanding) }]));
  const exposureTotal = total(exposures, 'outstanding');
  const completeExposure = exposures.length === rows.length && exposureTotal > 0;
  const concentrationLabels = top.map(row => row.id);
  const shares = completeExposure ? top.map(row => row.outstanding / exposureTotal * 100) : [];
  if (completeExposure && exposures.length > top.length) {
    concentrationLabels.push('Other loans');
    shares.push(total(exposures.slice(20), 'outstanding') / exposureTotal * 100);
  }
  charts.push(bar('concentration', 'Outstanding concentration (%)', 'Loan-level shares require complete outstanding balances. HHI is the sum of squared shares on the 0–10,000 scale; it is not borrower-level concentration.', concentrationLabels, [{ name: 'Outstanding share (%)', data: shares }], completeExposure ? undefined : 'Complete non-negative outstanding balances and a positive total are required.'));
  const earnings = rows.filter(row => finite(row.netEarned)).sort((a, b) => b.netEarned - a.netEarned || String(a.id).localeCompare(String(b.id)));
  const earningsShown = earnings.length > 20 ? [...earnings.slice(0, 10), ...earnings.slice(-10)] : earnings;
  charts.push(bar('earnings', 'Reported net earnings by loan', 'For more than 20 observed loans, shows the ten highest and ten lowest supplied values. Not an annualized return.', earningsShown.map(row => row.id), [{ name: 'Net earned', data: earningsShown.map(row => row.netEarned) }]));
  const monthlyFlows = new Map();
  for (const row of rows) for (const flow of row.cashflows ?? []) {
    const day = dateDay(flow?.date);
    if (day === null || day > cutoff || !finite(flow?.amount)) continue;
    const month = flow.date.slice(0, 7);
    if (!monthlyFlows.has(month)) monthlyFlows.set(month, { incoming: 0, outgoing: 0 });
    const sums = monthlyFlows.get(month);
    if (flow.amount >= 0) sums.incoming += flow.amount; else sums.outgoing += flow.amount;
  }
  const months = [...monthlyFlows.keys()].sort();
  charts.push(bar('cashflows', 'Actual dated cash flows', `Supplied signed cash flows through ${asOf}, grouped by month. No schedules, forecasts, or synthetic terminal values; consult cash-flow coverage.`, months, [{ name: 'Inflows', data: months.map(month => monthlyFlows.get(month).incoming) }, { name: 'Outflows', data: months.map(month => monthlyFlows.get(month).outgoing) }]));
  for (const dimension of dimensions.filter(item => item.key.startsWith('attributes.') && item.key !== 'attributes.riskBand')) {
    const grouped = compareDimension(rows, dimension.key);
    charts.push(bar(`dimension-${dimension.key}`, `Invested by ${dimension.label}`, 'Supplied financial dimension only. Missing values remain separate. Associations are descriptive, not causal; totals may be partial.', grouped.map(group => group.label), [{ name: 'Invested', data: grouped.map(group => group.invested) }]));
  }
  charts.push(bar('data-coverage', 'Observed field coverage', 'Supplied valid values versus missing values. Coverage does not establish accuracy or completeness of a cash-flow history.', coverage.map(item => item.field), [
    { name: 'Present', stack: 'coverage', data: coverage.map(item => item.present) },
    { name: 'Missing', stack: 'coverage', data: coverage.map(item => item.total - item.present) }
  ]));
  charts.push(bar('outcome-coverage', 'Observed NPA label coverage', OUTCOME_NOTE, ['Eligible labels', 'Missing or excluded labels'], [{ name: 'Loans', data: rows.length ? [observed.knownOutcomes, observed.missingOutcomes] : [] }]));
  charts.push(bar('observed-outcomes', 'Observed NPA outcomes', OUTCOME_NOTE, ['NPA', 'Non-NPA'], [{ name: 'Loans', data: observed.suppressed ? [null, null] : [observed.npaCount, observed.knownOutcomes - observed.npaCount] }], observed.suppressed ? 'At least 10 known eligible outcomes are required; consult label coverage.' : undefined));
  const cohorts = groupRows(rows, row => dateDay(row.disbursementDate) === null ? 'Missing' : row.disbursementDate.slice(0, 7));
  charts.push(groupedChart('cohort-counts', 'Cohort loan counts', 'Supplied disbursement month, including missing dates. Different cohort ages prevent like-for-like lifetime comparisons.', cohorts, [['count', 'Loans']]));
  const cohortOutcomes = cohorts.map(([, members]) => outcomeCounts(members, outcomes));
  const cohortChart = bar('cohort-outcomes', 'Observed NPA rate by cohort (%)', OUTCOME_NOTE, cohorts.map(([label]) => label), [{ name: 'Observed NPA (%)', data: cohortOutcomes.map(item => item.npaRate) }], cohortOutcomes.some(item => !item.suppressed) ? undefined : 'No cohort has at least 10 known eligible outcomes.');
  cohortChart.coverage = cohortOutcomes.map((item, index) => ({ group: cohorts[index][0], present: item.knownOutcomes, total: item.total }));
  cohortChart.coverageLabel = 'Known outcomes';
  charts.push(cohortChart);
  for (const dimension of Object.keys(DEMOGRAPHICS)) {
    const comparisons = demographicComparisons.filter(item => item.dimension === dimension);
    charts.push(bar(`demographic-${dimension}`, `Observed NPA by ${dimension} (%)`, OUTCOME_NOTE + ' Unknown demographic labels remain a separate group; consult the comparison table for missing-label coverage.', comparisons.map(item => item.group), [{ name: 'Observed NPA (%)', data: comparisons.map(item => item.npaRate) }], comparisons.some(item => !item.suppressed) ? undefined : 'No group has at least 10 known eligible outcomes.'));
  }
  charts.push(groupedChart('risk-probability', 'Supplied default probability distribution', 'Supplied model probabilities are predictions, not observed outcomes or realized NPA rates. Missing predictions remain separate.', groupRows(rows, row => bucket(finite(row.attributes?.defaultProbability) && row.attributes.defaultProbability >= 0 && row.attributes.defaultProbability <= 1 ? row.attributes.defaultProbability * 100 : null, [1, 5, 10, 25, 50], '%')), [['count', 'Loans']]));
  const nonmonetary = new Set(['status', 'overdue', 'apr', 'tenure', 'data-coverage', 'outcome-coverage', 'observed-outcomes', 'cohort-counts', 'cohort-outcomes', 'risk-probability', ...Object.keys(DEMOGRAPHICS).map(key => `demographic-${key}`)]);
  for (const chart of charts) {
    chart.category ??= chart.id.startsWith('demographic-') || ['outcome-coverage', 'observed-outcomes'].includes(chart.id) ? 'outcomes' : chart.id.startsWith('cohort') ? 'cohorts' : ['status', 'data-coverage'].includes(chart.id) ? 'coverage' : ['exposure', 'concentration'].includes(chart.id) ? 'exposure' : chart.id === 'overdue' ? 'delinquency' : chart.id.startsWith('dimension-') || ['apr', 'tenure', 'risk-probability'].includes(chart.id) ? 'risk' : 'receipts';
    if (nonmonetary.has(chart.id) || chart.monetary === false) continue;
    chart.description += currencyNote;
    if (!comparable) {
      chart.unavailableReason = CURRENCY_LIMITATION;
      chart.option.xAxis.data = [];
      for (const series of chart.option.series) series.data = [];
    }
  }
  const catalog = comparisonCatalog(rows, outcomes, comparable, currencyNote, snapshotNote);
  charts.push(...catalog.charts);
  const monetary = field => comparable ? total(rows, field) : null;
  const moneyNote = snapshotNote + currencyNote;
  const percent = (numerator, denominator) => denominator > 0 ? numerator / denominator * 100 : null;
  const dpdKnown = rows.filter(row => finite(row.daysPastDue) && row.daysPastDue >= 0);
  const dpdOverdue = dpdKnown.filter(row => row.daysPastDue > 0);
  const dpdSevere = dpdKnown.filter(row => row.daysPastDue > 90);
  const positiveExposure = completeExposure ? exposures.filter(row => row.outstanding > 0) : [];
  const feesKnown = rows.filter(row => finite(row.fees));
  const cashflowCoverage = coverage.find(item => item.field === 'cashflows').present;
  const insights = [
    { id: 'loan-count', title: 'Loans in this snapshot', value: summary.count, kind: 'count', note: `${summary.openCount} open and ${summary.closedCount} closed; supplied statuses only.` },
    { id: 'invested', title: 'Reported principal invested', value: summary.invested, kind: 'money', note: moneyNote },
    { id: 'principal-received', title: 'Reported principal received', value: monetary('principalReceived'), kind: 'money', note: moneyNote },
    { id: 'interest-received', title: 'Reported interest received', value: monetary('interestReceived'), kind: 'money', note: moneyNote },
    { id: 'fees', title: 'Reported fees', value: monetary('fees'), kind: 'money', note: `${feesKnown.length} of ${rows.length} loans report fees. Supplied signs preserved; never deducted again from net earned.` + currencyNote },
    { id: 'net-received', title: 'Reported net receipts', value: monetary('netReceived'), kind: 'money', note: moneyNote },
    { id: 'net-earned', title: 'Reported net earnings', value: summary.netEarned, kind: 'money', note: moneyNote },
    { id: 'outstanding', title: 'Reported outstanding principal', value: summary.outstanding, kind: 'money', note: moneyNote },
    { id: 'largest-exposure', title: 'Largest loan exposure share', value: comparable && completeExposure ? percent(top[0].outstanding, exposureTotal) : null, kind: 'percent', note: 'Requires complete non-negative outstanding balances and positive total; loan-level, not borrower-level concentration.' + currencyNote },
    { id: 'effective-loans', title: 'Effective equal-sized exposures', value: summary.concentrationHHI > 0 ? 10000 / summary.concentrationHHI : null, kind: 'number', note: `${positiveExposure.length} positive loan balances. Inverse squared exposure shares; not a borrower diversification measure.` + currencyNote },
    { id: 'dpd-coverage', title: 'Reported delinquency coverage', value: percent(dpdKnown.length, rows.length), kind: 'percent', note: `${dpdKnown.length} known and ${rows.length - dpdKnown.length} missing or invalid DPD values. Missing never means current.` },
    { id: 'overdue-rate', title: 'Overdue among known DPD', value: percent(dpdOverdue.length, dpdKnown.length), kind: 'percent', note: `${dpdOverdue.length} overdue of ${dpdKnown.length} known DPD values. Snapshot delinquency, not lifetime NPA.` },
    { id: 'severe-dpd', title: 'More than 90 days past due', value: dpdKnown.length ? dpdSevere.length : null, kind: 'count', note: `${dpdKnown.length} loans have known DPD. This observation is not an inferred NPA label.` },
    { id: 'cashflow-coverage', title: 'Usable funding history coverage', value: percent(cashflowCoverage, rows.length), kind: 'percent', note: `${cashflowCoverage} loans have valid funding preceding receipts through ${asOf}. This does not prove complete cash-flow histories.` },
    { id: 'closed-xirr', title: 'Closed-loan realized XIRR', value: summary.closedXirrPercent, kind: 'percent', note: 'ACT/365 actual cash flows only; unavailable for incomplete funding histories, ambiguous roots or incompatible currencies.' + currencyNote },
    { id: 'outcome-coverage', title: 'Observed NPA label coverage', value: percent(observed.knownOutcomes, rows.length), kind: 'percent', note: `${observed.knownOutcomes} eligible labels; ${observed.missingOutcomes} missing or excluded. ${OUTCOME_NOTE}` },
    { id: 'observed-npa', title: 'Observed NPA rate', value: observed.npaRate, kind: 'percent', note: OUTCOME_NOTE },
    { id: 'observed-npa-count', title: 'Observed NPA count', value: observed.npaCount, kind: 'count', note: OUTCOME_NOTE }
  ];
  for (const metric of COMPARISON_METRICS.filter(item => item.numerator)) {
    const ratio = matchedRatio(rows, metric.numerator, metric.denominator);
    insights.push({ id: metric.key === 'principalRecovery' ? 'principal-recovery' : `ratio-${metric.key}`, title: metric.label, value: comparable ? ratio.value : null, kind: 'percent', note: `${ratio.present} of ${rows.length} loans have matched valid inputs. ${RATIO_NOTE}` + currencyNote });
  }
  const reference = buildReferenceCharts(rows, { asOf, comparable, currencyNote, outcomes, usableFlows: (row) => usableFlows(row, cutoff), realizedRate: (members) => realizedRate(members, cutoff) });
  charts.push(...reference.charts);
  return { summary, coverage, charts, dimensions, insights, demographicComparisons, referenceRequirements: reference.requirements, unavailableComparisons: catalog.unavailable, comparisonCatalog: { maximumCharts: 150, maximumGroupsPerChart: COMPARISON_GROUP_LIMIT, generatedCharts: catalog.charts.length } };
}
