const finite = value => typeof value === 'number' && Number.isFinite(value);
const safe = value => finite(value) ? value : null;
const DAY = 86400000;
const GROUP_LIMIT = 24;
const HISTOGRAM_LIMIT = 22;
const POINT_LIMIT = 256;
const SNAPSHOT = 'Supplied snapshot values only; missing values are excluded, never zero. Signed fees and earnings are retained; fees are never deducted again from net values.';
const ASSOCIATION = 'Descriptive associations only, not causal findings or lending recommendations.';
const OUTCOME = 'Only dated, sourced observed labels through the as-of date qualify. Cells require at least 10 known labels; missing labels are not non-NPA. DPD never establishes lifetime NPA.';
const BOUNDS = 'At most 24 groups; excess categories are combined, not discarded.';
const MONEY_FIELDS = ['amount', 'outstanding', 'principalReceived', 'interestReceived', 'netReceived', 'netEarned', 'fees'];
const LABEL = { amount: 'Invested', outstanding: 'Outstanding', principalReceived: 'Principal received', interestReceived: 'Interest received', netReceived: 'Net receipts', netEarned: 'Supplied net earnings', fees: 'Fees', apr: 'APR (%)', tenureMonths: 'Tenure (months)', creditScore: 'Supplied credit score', daysPastDue: 'Supplied DPD' };
const MISSING = 'Missing';

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const stamp = Date.parse(`${value}T00:00:00.000Z`);
  return finite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value ? stamp / DAY : null;
}
function sum(values) {
  let result = 0, count = 0;
  for (const value of values) if (finite(value)) { result += value; count++; }
  return count ? safe(result) : null;
}
function field(row, key) { return key === 'creditScore' ? row.attributes?.creditScore : row[key]; }
function category(value) { return typeof value === 'string' && value.trim() ? value.trim() : MISSING; }
function numericLabel(value) { return finite(value) && value >= 0 ? String(value) : MISSING; }
function month(row) { return day(row.disbursementDate) === null ? MISSING : row.disbursementDate.slice(0, 7); }
function compare(a, b) {
  if (a === MISSING) return b === MISSING ? 0 : 1;
  if (b === MISSING) return -1;
  return a.localeCompare(b, 'en', { numeric: true });
}
function groups(rows, getLabel, limit = GROUP_LIMIT, contiguous = false) {
  const map = new Map();
  for (const row of rows) {
    const label = getLabel(row);
    if (!map.has(label)) map.set(label, []);
    map.get(label).push(row);
  }
  const all = [...map].sort(([a], [b]) => compare(a, b));
  if (all.length <= limit) return all;
  const missing = all.at(-1)[0] === MISSING ? all.pop() : null;
  const capacity = limit - (missing ? 1 : 0);
  let result;
  if (contiguous) {
    result = [];
    const width = Math.ceil(all.length / capacity);
    for (let i = 0; i < all.length; i += width) {
      const part = all.slice(i, i + width);
      result.push([part.length === 1 ? part[0][0] : `${part[0][0]} … ${part.at(-1)[0]}`, part.flatMap(([, members]) => members)]);
    }
  } else {
    result = all.slice(0, capacity - 1);
    let other = 'Other groups (combined)';
    while (map.has(other)) other += ' *';
    result.push([other, all.slice(capacity - 1).flatMap(([, members]) => members)]);
  }
  if (missing) result.push(missing);
  return result;
}
function band(value, cuts) {
  if (!finite(value)) return MISSING;
  let previous = '-∞';
  for (const cut of cuts) {
    if (value < cut) return `[${previous}, ${cut})`;
    previous = cut;
  }
  return `[${previous}, +∞)`;
}
const ticketBand = row => band(row.amount, [0, 1000, 2500, 5000, 10000, 25000, 50000, 100000]);
const scoreBand = row => band(row.attributes?.creditScore, [0, 500, 600, 650, 700, 750, 800, 900]);
const npaTicketBand = row => finite(row.amount) && row.amount >= 0 ? ticketBand(row) : MISSING;
const npaScoreBand = row => finite(row.attributes?.creditScore) && row.attributes.creditScore >= 0 ? scoreBand(row) : MISSING;
const npaAprBand = row => finite(row.apr) && row.apr >= 0 ? band(row.apr, [0, 5, 10, 15, 20, 30, 50]) : MISSING;
const dpdBand = row => !finite(row.daysPastDue) || row.daysPastDue < 0 ? MISSING : row.daysPastDue === 0 ? '0' : row.daysPastDue <= 30 ? '1–30' : row.daysPastDue <= 60 ? '31–60' : row.daysPastDue <= 90 ? '61–90' : '91+';
const tenure = row => numericLabel(row.tenureMonths);
const grade = row => category(row.attributes?.riskGrade);
const frequency = row => category(row.attributes?.repaymentFrequency);
function quantile(sorted, p) {
  const position = (sorted.length - 1) * p, lo = Math.floor(position), fraction = position - lo;
  return safe(sorted[lo] * (1 - fraction) + sorted[Math.ceil(position)] * fraction);
}
function ratio(members, numerator, denominator) {
  const matched = members.filter(row => finite(row[numerator]) && finite(row[denominator]) && row[denominator] > 0);
  const n = sum(matched.map(row => row[numerator])), d = sum(matched.map(row => row[denominator]));
  return { value: d > 0 ? safe(n / d * 100) : null, count: matched.length };
}
function histogram(values) {
  const sorted = values.filter(finite).sort((a, b) => a - b);
  if (!sorted.length) return [];
  const min = sorted[0], max = sorted.at(-1);
  if (min === max) return [{ min, max, count: sorted.length }];
  const count = Math.min(HISTOGRAM_LIMIT, Math.ceil(Math.sqrt(sorted.length)));
  // Scaling before subtraction avoids overflow for large signed finite inputs.
  const scale = Math.max(Math.abs(min), Math.abs(max), 1);
  const span = max / scale - min / scale;
  const bins = Array.from({ length: count }, (_, i) => ({ min: safe((min / scale + span * i / count) * scale), max: safe((min / scale + span * (i + 1) / count) * scale), count: 0 }));
  bins[0].min = min; bins.at(-1).max = max;
  for (const value of sorted) bins[Math.min(count - 1, Math.floor((value / scale - min / scale) / span * count))].count++;
  return bins;
}
function eligibleOutcome(row, context, cutoff) {
  const mapped = context.outcomes?.get(row), outcome = row.outcome;
  if (typeof mapped !== 'boolean' || !outcome || mapped !== outcome.npa) return null;
  const observed = day(outcome.observedAt);
  if (observed === null || observed > cutoff || outcome.observedAt < '1900-01-01' || outcome.observedAt > '2200-12-31') return null;
  if (typeof outcome.source !== 'string' || !outcome.source.trim() || outcome.source.length > 120 || /[\u0000-\u001f\u007f]/.test(outcome.source) || /\b(?:predicted|prediction|forecast|model|proxy)\b/i.test(outcome.source)) return null;
  for (const key of ['actual', 'observed']) if (Object.hasOwn(outcome, key) && outcome[key] !== true) return null;
  if (Object.hasOwn(outcome, 'type') && !['ACTUAL', 'OBSERVED'].includes(outcome.type)) return null;
  return mapped;
}
const SEMANTIC_REQUIREMENTS = [
  ['reported-anr', 'Reported ANR distributions, percentiles, ECDF, spreads and comparisons', ['reportedAnr', 'platformAggregateAnr'], 'APR, supplied earnings ratios and actual XIRR are not reported ANR.'],
  ['gross-receipts', 'Gross receipts comparisons', ['grossReceived'], 'Net receipts do not establish gross receipts.'],
  ['npa-principal', 'NPA principal, write-off, recovery and loss severity', ['npaAmount', 'writeOffPrincipal'], 'Boolean observed NPA does not establish a monetary loss.'],
  ['contract-schedule', 'Maturity, installment, EMI and future-interest/fee charts', ['maturityDate', 'installments', 'emi', 'futureInterest', 'futureFees'], 'No contractual schedule or projections are reconstructed.'],
  ['event-dates', 'Prepayment, default-event timing and DPD at write-off', ['prepaymentDate', 'defaultEventDate', 'dpdAtWriteOff'], 'Snapshot closure and DPD do not establish these events.'],
  ['longitudinal', 'Repeated-date vintage, roll-rate, cure and migration curves', ['datedLoanObservations', 'eventHistory'], 'One capture is not a longitudinal history; captures are never merged.'],
  ['geography', 'State/city/tier maps, treemaps and concentration', ['state', 'city', 'cityTier'], 'Coarse region is not precise geography.'],
  ['borrower-details', 'Exact age/income, residence and profession comparisons', ['age', 'income', 'residence', 'profession'], 'Coarse demographic categories cannot substitute; no demographic lending recommendations.'],
  ['sanctioned-amount', 'Borrower sanctioned amount and loan/income comparisons', ['borrowerAmount', 'annualIncome'], 'Investor ticket size is not borrower sanctioned principal.'],
  ['foir', 'FOIR comparisons', ['foir'], 'Debt-to-income is not automatically fixed-obligation-to-income.'],
  ['distinct-scores', 'Bureau-versus-platform score comparisons', ['bureauScore', 'platformScore'], 'A generic supplied credit score cannot identify two distinct scoring systems.'],
  ['borrower-linkage', 'Repeat borrower and borrower concentration', ['stableBorrowerId'], 'Loan IDs cannot establish borrower linkage.'],
  ['model-evaluation', 'Model evaluation, calibration and policy backtests', ['evaluationArtifacts', 'outOfSamplePredictions', 'policyBacktest'], 'Observed labels alone do not establish an evaluated model or policy.'],
  ['marketplace', 'Marketplace funding and listing availability', ['remainingFunding', 'listingAvailability'], 'Portfolio snapshots do not establish marketplace inventory.'],
  ['scenarios', 'Expected returns, reinvestment, Monte Carlo and scenario XIRR', ['scenarioAssumptions', 'reinvestmentAssumptions', 'simulationModel'], 'No expected cash flows, loss scenarios or investment recommendations are invented.'],
  ['impairment', 'Impairment stacks, rates and expected loss', ['impairmentDefinition', 'observedImpairment'], 'DPD and observed NPA are not an unspecified impairment measure.'],
  ['exposure-time', 'Hazard and capital-time returns', ['eventDates', 'exposureHistory', 'realizedProfitContract'], 'Snapshot outcomes do not establish event-time exposure or realized economic profit.'],
  ['agnes-payload', 'Additional payload-defined Categories charts', ['authorizedChartDefinitions'], 'Individual reference payload definitions were not inspected; their semantic inputs remain unresolved.']
];

/** Pure builders over one supplied capture. Historical-only metadata is consumed by
 * the caller to select a separate historical result, never to join captures. */
export function buildReferenceCharts(rows, context = {}) {
  if (!Array.isArray(rows)) throw new TypeError('Reference charts require normalized rows.');
  const cutoff = day(context.asOf);
  if (cutoff === null) throw new TypeError('Reference charts require a valid as-of date.');
  const currencies = new Set(rows.map(row => category(row.attributes?.currency).toUpperCase()));
  const comparable = context.comparable !== false && currencies.size <= 1;
  const currencyReason = 'Monetary results require comparable currencies; specified and unspecified currencies cannot be mixed. No exchange rates are assumed.';
  const charts = [], requirements = [];
  function unavailable(id, family, fields, reason, scope = 'current', table) {
    requirements.push({ id: `reference-${id}`, family, fields, reason, scope, ...(table ? { table } : {}) });
  }
  for (const [id, family, fields, reason] of SEMANTIC_REQUIREMENTS) unavailable(id, family, fields, reason, ['longitudinal', 'event-dates', 'impairment', 'exposure-time', 'npa-principal'].includes(id) ? 'history' : 'current');
  function add({ id, title, tab, scope = 'current', monetary = false, fields = [], description = '', option, visual, table, supported = true }) {
    if (monetary && !comparable) { unavailable(id, title, fields, currencyReason, scope); return; }
    if (!supported) { unavailable(id, title, fields, `No eligible supplied observations satisfy this chart's requirements. ${description}`, scope, table); return; }
    charts.push({ id: `reference-${id}`, title, tab, scope, monetary, description: `${description} ${ASSOCIATION}${monetary ? ` ${context.currencyNote || ''}` : ''}`, ...(option ? { option } : {}), ...(visual ? { visual } : {}), table });
  }
  function categorical(spec, labels, series, table, type = 'bar') {
    add({ ...spec, option: { xAxis: { type: 'category', data: labels }, yAxis: { type: 'value' }, series: series.map(item => ({ type, ...item })) }, table, supported: series.some(s => s.data.some(finite)) && spec.supported !== false });
  }
  function distribution(id, title, tab, members, getter, fields, monetary = false, note = '') {
    const values = members.map(getter).filter(finite), bins = histogram(values);
    categorical({ id, title, tab, fields, monetary, description: `${SNAPSHOT} ${note} ${values.length} of ${members.length} eligible-scope rows have valid values. At most ${HISTOGRAM_LIMIT} equal-width bins, left-inclusive/right-exclusive except the inclusive final maximum; no outliers discarded.` }, bins.map(b => b.min === b.max ? String(b.min) : `${b.min} … ${b.max}`), [{ name: 'Loans', data: bins.map(b => b.count) }], { headers: ['Minimum (inclusive)', 'Maximum (final inclusive)', 'Loans'], rows: bins.map(b => [b.min, b.max, b.count]) });
  }
  distribution('amount-distribution', 'Invested ticket distribution', 'exposure', rows, row => row.amount, ['amount'], true);
  distribution('outstanding-distribution', 'Open outstanding distribution', 'exposure', rows.filter(row => row.status === 'OPEN'), row => row.outstanding, ['status', 'outstanding'], true);
  distribution('fees-distribution', 'Supplied fee distribution', 'earnings', rows, row => row.fees, ['fees'], true);
  distribution('closed-earnings-distribution', 'Closed supplied earnings distribution', 'earnings', rows.filter(row => row.status === 'CLOSED'), row => row.netEarned, ['status', 'netEarned'], true);
  distribution('credit-score-distribution', 'Supplied credit score distribution', 'risk', rows, row => row.attributes?.creditScore, ['attributes.creditScore']);
  for (const [id, key, title] of [['fee-ratio', 'fees', 'Fees / invested'], ['earnings-ratio', 'netEarned', 'Supplied earnings / invested']]) distribution(`${id}-distribution`, `${title} distribution (%)`, 'earnings', rows, row => finite(row[key]) && finite(row.amount) && row.amount > 0 ? safe(row[key] / row.amount * 100) : null, [key, 'amount'], true, 'Matched per-loan ratio, not annualized; strictly positive invested denominator required.');
  distribution('closed-holding-distribution', 'Valid closed holding days', 'tenure', rows.filter(row => row.status === 'CLOSED'), row => {
    const start = day(row.disbursementDate), end = day(row.closureDate);
    return start !== null && end !== null && start <= end && end <= cutoff ? end - start : null;
  }, ['status', 'disbursementDate', 'closureDate'], false, 'Actual supplied closure minus disbursement date; no active-life approximation.');
  const rate = members => comparable && typeof context.realizedRate === 'function' ? safe(context.realizedRate(members)) : null;
  distribution('actual-xirr-distribution', 'Actual per-loan cash-flow XIRR (%)', 'earnings', rows, row => rate([row]), ['cashflows'], true, 'ACT/365 actual dated funding and receipts only; invalid histories and ambiguous roots are unavailable. Open-loan lives may be incomplete.');

  const closedDimensions = [
    ['tenure', 'exact tenure', tenure, ['tenureMonths']],
    ['frequency', 'repayment frequency', frequency, ['attributes.repaymentFrequency']],
    ['ticket', 'invested ticket band', row => finite(row.amount) && row.amount >= 0 ? ticketBand(row) : MISSING, ['amount']],
    ['apr', 'quoted APR band (%)', row => finite(row.apr) && row.apr >= 0 ? band(row.apr, [0, 5, 10, 15, 20, 30, 50]) : MISSING, ['apr']],
    ['score', 'supplied credit-score band', row => finite(row.attributes?.creditScore) && row.attributes.creditScore >= 0 ? scoreBand(row) : MISSING, ['attributes.creditScore']],
    ['cohort', 'origination cohort', month, ['disbursementDate']],
  ];
  // Eligibility comes from the analyzer's actual funding-history contract, not
  // from the existence of an individual XIRR root or reconstructed snapshot flows.
  const fundedClosed = new Set();
  if (comparable && typeof context.usableFlows === 'function') for (const row of rows) {
    if (row.status === 'CLOSED' && context.usableFlows(row) !== null) fundedClosed.add(row);
  }
  const source = 'Current supplied capture';
  for (const [id, name, getLabel, fields] of closedDimensions) {
    const grouped = groups(rows, getLabel);
    const evidence = grouped.map(([label, members]) => {
      const closed = members.filter(row => row.status === 'CLOSED');
      const eligible = closed.filter(row => fundedClosed.has(row));
      return { label, total: members.length, closed, eligible, value: eligible.length ? rate(eligible) : null };
    });
    categorical({ id: `closed-actual-xirr-${id}`, title: `Closed actual pooled XIRR by ${name} (%)`, tab: 'earnings', monetary: true,
      fields: [...fields, 'status', 'cashflows'], supported: evidence.some(item => item.label !== MISSING && finite(item.value)),
      description: `ACT/365 pooled actual dated funding and receipts through ${context.asOf}, on eligible CLOSED loans only; never an average of per-loan XIRRs. Missing or invalid funding histories are excluded and counted separately. Funding-history eligibility does not guarantee both signs or an unambiguous pooled root. No open lives, synthetic flows, projections or outstanding terminal values. Closure status and usable history do not certify source completeness. ${BOUNDS}` },
    evidence.map(item => item.label), [{ name: 'Closed pooled XIRR (%)', data: evidence.map(item => item.value) }],
    { headers: [name, 'Closed pooled XIRR (%)', 'Total loans', 'Closed loans', 'Eligible funding histories', 'Excluded closed histories', 'Other statuses excluded', 'Source', 'As of'],
      rows: evidence.map(item => [item.label, item.value, item.total, item.closed.length, item.eligible.length, item.closed.length - item.eligible.length, item.total - item.closed.length, source, context.asOf]) });
    if (id === 'cohort') continue;
    for (const [key, title] of [['netEarned', 'Supplied net earned'], ['fees', 'Fees']]) {
      const values = evidence.map(item => ratio(item.closed, key, 'amount'));
      categorical({ id: `closed-${id}-${key}-over-amount`, title: `Closed ${title.toLowerCase()} / invested by ${name} (%)`, tab: 'earnings', monetary: true,
        fields: [...fields, 'status', key, 'amount'], supported: evidence.some((item, i) => item.label !== MISSING && finite(values[i].value)),
        description: `CLOSED loans only. Ratio of sums on the same matched finite ${key} and strictly positive invested amounts, not an average of loan ratios and not annualized XIRR. Signed values retained; fees are never deducted again from supplied net earnings. Missing inputs excluded, never zero. These current-capture ratios are not historical NPA outcomes. ${BOUNDS}` },
      evidence.map(item => item.label), [{ name: 'Closed matched ratio (%)', data: values.map(item => item.value) }],
      { headers: [name, 'Ratio (%)', 'Total loans', 'Closed loans', 'Matched closed loans', 'Excluded closed inputs', 'Matched numerator', 'Matched invested', 'Source', 'As of'],
        rows: evidence.map((item, i) => {
          const matched = item.closed.filter(row => finite(row[key]) && finite(row.amount) && row.amount > 0);
          return [item.label, values[i].value, item.total, item.closed.length, values[i].count, item.closed.length - values[i].count, sum(matched.map(row => row[key])), sum(matched.map(row => row.amount)), source, context.asOf];
        }) });
    }
  }

  const dimensionSpecs = [['tenure', 'exact tenure', tenure, 'tenure', ['tenureMonths']], ['frequency', 'repayment frequency', frequency, 'repayment', ['attributes.repaymentFrequency']], ['amount-band', 'invested amount band', ticketBand, 'exposure', ['amount']]];
  const ratios = [['principalReceived', 'amount'], ['interestReceived', 'amount'], ['fees', 'amount'], ['fees', 'interestReceived'], ['netReceived', 'amount'], ['netEarned', 'amount']];
  for (const [id, name, getLabel, tab, dimensionFields] of dimensionSpecs) {
    const grouped = groups(rows, getLabel), labels = grouped.map(([label]) => label), known = labels.some(label => label !== MISSING);
    categorical({ id: `${id}-count`, title: `Loan counts by ${name}`, tab, monetary: id === 'amount-band', fields: dimensionFields, supported: known, description: BOUNDS }, labels, [{ name: 'Loans', data: grouped.map(([, members]) => members.length) }], { headers: [name, 'Loans'], rows: grouped.map(([label, members]) => [label, members.length]) });
    for (const metric of MONEY_FIELDS) {
      const data = grouped.map(([, members]) => sum(members.map(row => row[metric])));
      categorical({ id: `${id}-${metric}`, title: `${LABEL[metric]} by ${name}`, tab: metric === 'fees' || metric === 'netEarned' || metric === 'interestReceived' ? 'earnings' : tab, monetary: true, fields: [...dimensionFields, metric], supported: known, description: `${SNAPSHOT} ${BOUNDS}` }, labels, [{ name: LABEL[metric], data }], { headers: [name, LABEL[metric], 'Present', 'Loans'], rows: grouped.map(([label, members], i) => [label, data[i], members.filter(row => finite(row[metric])).length, members.length]) });
    }
    for (const [numerator, denominator] of ratios) {
      const values = grouped.map(([, members]) => ratio(members, numerator, denominator));
      categorical({ id: `${id}-${numerator}-over-${denominator}`, title: `${LABEL[numerator]} / ${LABEL[denominator]} by ${name} (%)`, tab: 'earnings', monetary: true, fields: [...dimensionFields, numerator, denominator], supported: known, description: `Ratio of sums on the same matched rows, not average loan ratios. Strictly positive denominators; signs retained. Not annualized. ${BOUNDS}` }, labels, [{ name: 'Matched ratio (%)', data: values.map(v => v.value) }], { headers: [name, 'Ratio (%)', 'Matched', 'Loans'], rows: grouped.map(([label, members], i) => [label, values[i].value, values[i].count, members.length]) });
    }
  }
  const averageDimensions = [['cohort', 'origination cohort', month, ['disbursementDate']], ...dimensionSpecs.map(([id, name, fn, , fields]) => [id, name, fn, fields]), ['risk-grade', 'supplied risk grade', grade, ['attributes.riskGrade']], ['status', 'status', row => category(row.status), ['status']], ...['riskBand', 'interestType', 'securityType', 'creditGrade'].map(key => [key, `supplied ${key}`, row => category(row.attributes?.[key]), [`attributes.${key}`]])];
  for (const [id, name, fn, fields] of averageDimensions) {
    const grouped = groups(rows, fn);
    const values = grouped.map(([, members]) => { const known = members.filter(row => finite(row.amount)), total = sum(known.map(row => row.amount)); return known.length && total !== null ? safe(total / known.length) : null; });
    categorical({ id: `average-ticket-${id}`, title: `Average ticket by ${name}`, tab: id === 'cohort' || id === 'tenure' ? 'tenure' : 'exposure', monetary: true, fields: [...fields, 'amount'], supported: grouped.some(([label]) => label !== MISSING), description: `${SNAPSHOT} Arithmetic mean of finite supplied amounts. ${BOUNDS}` }, grouped.map(([label]) => label), [{ name: 'Average invested', data: values }], { headers: [name, 'Average invested', 'Present', 'Loans'], rows: grouped.map(([label, members], i) => [label, values[i], members.filter(row => finite(row.amount)).length, members.length]) });
  }
  const dated = rows.filter(row => day(row.disbursementDate) !== null);
  const daily = groups(dated, row => row.disbursementDate, 60, true);
  categorical({ id: 'daily-deployment', title: 'Daily deployment', tab: 'exposure', monetary: true, fields: ['disbursementDate', 'amount'], description: `${SNAPSHOT} Supplied disbursement date; ${rows.length - dated.length} rows lack a valid date. At most 60 contiguous date ranges; exact totals retained, not a cash-flow timeline.` }, daily.map(([label]) => label), [{ name: 'Invested', data: daily.map(([, members]) => sum(members.map(row => row.amount))) }], { headers: ['Date or date range', 'Invested', 'Present', 'Loans'], rows: daily.map(([label, members]) => [label, sum(members.map(row => row.amount)), members.filter(row => finite(row.amount)).length, members.length]) }, 'line');
  const ticketValues = rows.map(row => row.amount).filter(finite).sort((a, b) => a - b);
  const ecdfGroups = [];
  for (const value of ticketValues) {
    if (ecdfGroups.at(-1)?.value === value) ecdfGroups.at(-1).count++;
    else ecdfGroups.push({ value, count: 1 });
  }
  const ecdf = [], width = Math.max(1, Math.ceil(ecdfGroups.length / 128));
  let cumulative = 0;
  for (let i = 0; i < ecdfGroups.length; i += width) {
    const part = ecdfGroups.slice(i, i + width), count = sum(part.map(p => p.count)); cumulative += count;
    ecdf.push([part[0].value, part.at(-1).value, count, cumulative, cumulative / ticketValues.length * 100]);
  }
  add({ id: 'ticket-ecdf', title: 'Invested ticket ECDF (%)', tab: 'exposure', monetary: true, fields: ['amount'], supported: ecdf.some(row => finite(row[4])), description: 'At most 128 ordered ranges of distinct ticket values; each point is the exact cumulative fraction at the range maximum. Ties retained; no observations sampled away.', option: { xAxis: { type: 'value' }, yAxis: { type: 'value' }, series: [{ type: 'line', step: 'end', name: 'Cumulative loans (%)', data: ecdf.map(row => [row[1], row[4]]) }] }, table: { headers: ['Minimum ticket', 'Maximum ticket', 'Loans in range', 'Cumulative loans', 'Cumulative (%)'], rows: ecdf } });

  const cohorts = groups(dated, month, GROUP_LIMIT, true);
  const cohortLabels = cohorts.map(([label]) => label);
  categorical({ id: 'cohort-fees-interest', title: 'Fees and interest by origination cohort', tab: 'earnings', monetary: true, fields: ['disbursementDate', 'fees', 'interestReceived'], description: `${SNAPSHOT} Grouped by origination, not receipt date. ${BOUNDS}` }, cohortLabels, ['fees', 'interestReceived'].map(key => ({ name: LABEL[key], data: cohorts.map(([, members]) => sum(members.map(row => row[key]))) })), { headers: ['Origination cohort', 'Fees', 'Interest received', 'Fee observations', 'Interest observations', 'Loans'], rows: cohorts.map(([label, members]) => [label, sum(members.map(row => row.fees)), sum(members.map(row => row.interestReceived)), members.filter(row => finite(row.fees)).length, members.filter(row => finite(row.interestReceived)).length, members.length]) });
  const cumulativeSeries = MONEY_FIELDS.map(key => {
    let running = null;
    return { name: LABEL[key], data: cohorts.map(([, members]) => { const value = sum(members.map(row => row[key])); if (value !== null) running = safe((running ?? 0) + value); return running; }) };
  });
  categorical({ id: 'cumulative-cohort-totals', title: 'Cumulative origination-cohort totals', tab: 'tenure', monetary: true, fields: ['disbursementDate', ...MONEY_FIELDS], description: `${SNAPSHOT} Cumulative totals ordered by origination cohort, NOT a payment timeline, cash-flow history or reconstructed balance history. ${rows.length - dated.length} rows with missing dates are excluded. At most 24 contiguous cohort ranges.` }, cohortLabels, cumulativeSeries, { headers: ['Origination cohort', ...MONEY_FIELDS.map(key => LABEL[key]), ...MONEY_FIELDS.map(key => `${LABEL[key]} present in cohort`)], rows: cohorts.map(([label, members], i) => [label, ...cumulativeSeries.map(s => s.data[i]), ...MONEY_FIELDS.map(key => members.filter(row => finite(row[key])).length)]) }, 'line');
  for (const [id, name, fn, fields] of [['tenure', 'exact tenure', tenure, ['tenureMonths']], ['cohort', 'origination cohort', month, ['disbursementDate']], ['frequency', 'repayment frequency', frequency, ['attributes.repaymentFrequency']]]) {
    const grouped = groups(rows, fn), rates = grouped.map(([, members]) => rate(members));
    categorical({ id: `actual-xirr-${id}`, title: `Actual cash-flow XIRR by ${name} (%)`, tab: 'earnings', monetary: true, fields: [...fields, 'cashflows'], supported: grouped.some(([label]) => label !== MISSING), description: `ACT/365 actual dated flows through ${context.asOf}. Every included loan must have usable funding history; no projections or outstanding terminal values. Open-loan lives may be incomplete. ${BOUNDS}` }, grouped.map(([label]) => label), [{ name: 'Actual XIRR (%)', data: rates }], { headers: [name, 'Actual XIRR (%)', 'Loans'], rows: grouped.map(([label, members], i) => [label, rates[i], members.length]) });
  }
  for (const [id, name, fn] of [['tenure', 'tenure', tenure], ['month', 'origination month', month]]) {
    const grouped = groups(rows, fn), values = grouped.map(([label, members]) => [label, sum(members.map(row => row.amount))]);
    const valid = rows.length > 0 && rows.every(row => finite(row.amount) && row.amount >= 0) && values.every(([, value]) => finite(value)) && sum(values.map(([, value]) => value)) > 0;
    const ordered = [...values].sort((a, b) => b[1] - a[1] || compare(a[0], b[0])), total = sum(values.map(([, value]) => value));
    let cumulative = 0;
    const data = ordered.map(([, value]) => { cumulative += value; return valid ? safe(cumulative / total * 100) : null; });
    categorical({ id: `${id}-pareto`, title: `Invested capital Pareto by ${name}`, tab: 'exposure', monetary: true, fields: ['amount', id === 'tenure' ? 'tenureMonths' : 'disbursementDate'], supported: valid && grouped.some(([label]) => label !== MISSING), description: `Requires complete nonnegative invested amounts and positive total. Groups ranked by capital, with exact combined tails. ${BOUNDS}` }, ordered.map(([label]) => label), [{ name: 'Cumulative capital (%)', data }], { headers: [name, 'Invested', 'Cumulative capital (%)'], rows: ordered.map(([label, value], i) => [label, value, data[i]]) }, 'line');
    if (id === 'tenure') {
      // Lorenz uses original exact groups: display aggregation must not change inequality.
      const exact = groups(rows, fn, Number.MAX_SAFE_INTEGER).map(([label, members]) => [label, sum(members.map(row => row.amount))]).sort((a, b) => a[1] - b[1] || compare(a[0], b[0]));
      let accumulated = 0;
      const points = [[0, 0, 0, 0]], stride = Math.max(1, Math.ceil(exact.length / 128));
      for (let i = 0; i < exact.length; i++) {
        accumulated += exact[i][1];
        if ((i + 1) % stride === 0 || i === exact.length - 1) points.push([i + 1, (i + 1) / exact.length * 100, safe(accumulated), valid ? safe(accumulated / total * 100) : null]);
      }
      add({ id: 'tenure-lorenz', title: 'Invested capital Lorenz across exact tenure groups', tab: 'exposure', monetary: true, fields: ['amount', 'tenureMonths'], supported: valid && exact.some(([label]) => label !== MISSING), description: 'Exact tenure groups ordered by capital, including missing tenure separately. Complete nonnegative invested amounts and positive total required. At most 129 cumulative points; all groups contribute.', option: { xAxis: { type: 'value' }, yAxis: { type: 'value' }, series: [{ type: 'line', name: 'Cumulative capital (%)', data: points.map(p => [p[1], p[3]]) }, { type: 'line', name: 'Equality (%)', data: points.map(p => [p[1], p[1]]) }] }, table: { headers: ['Cumulative groups', 'Groups (%)', 'Cumulative invested', 'Capital (%)'], rows: points } });
    }
  }

  const outcomes = new Map(rows.map(row => [row, eligibleOutcome(row, context, cutoff)]));
  const npaDimensions = [
    ['tenure', 'exact contractual tenure (months)', tenure, ['tenureMonths'], false],
    ['ticket', 'invested ticket band', npaTicketBand, ['amount'], true],
    ['frequency', 'supplied repayment frequency', frequency, ['attributes.repaymentFrequency'], false],
    ['score', 'supplied credit-score band', npaScoreBand, ['attributes.creditScore'], false],
    ['apr', 'quoted APR band (%)', npaAprBand, ['apr'], false],
    ['grade', 'supplied risk grade', grade, ['attributes.riskGrade'], false],
    ['cohort', 'origination cohort', month, ['disbursementDate'], false],
  ];
  const coverage = npaDimensions.filter(([, , , , monetary]) => comparable || !monetary).map(([, title, getLabel]) => {
    const members = rows.filter(row => getLabel(row) !== MISSING);
    const known = members.filter(row => typeof outcomes.get(row) === 'boolean').length;
    return [title, known, members.length - known, members.length, rows.length - members.length];
  });
  const plottedCoverage = coverage.filter(row => row[3] > 0);
  categorical({ id: 'npa-category-coverage', title: 'Observed outcome label coverage by financial category', tab: 'history', scope: 'history',
    fields: ['outcome', ...npaDimensions.filter(([, , , , monetary]) => comparable || !monetary).flatMap(([, , , fields]) => fields)],
    description: `Through ${context.asOf}. Known and missing/excluded labels are counted only among loans with a supplied valid category; total is their sum. Missing category inputs and categories without supplied values are shown in the table. Categories overlap and must not be summed. ${comparable ? '' : 'Ticket is excluded because currencies are incompatible. '}No NPA rates or outcomes are inferred from missing labels.` },
  plottedCoverage.map(row => row[0]), [
    { name: 'Known outcomes', data: plottedCoverage.map(row => row[1]) },
    { name: 'Missing / excluded outcomes', data: plottedCoverage.map(row => row[2]) },
    { name: 'Total loans with category', data: plottedCoverage.map(row => row[3]) },
  ], { headers: ['Financial category', 'Known outcomes', 'Missing / excluded outcomes', 'Total loans with category', 'Missing category inputs'], rows: coverage });
  for (const [id, title, getLabel, fields, monetary] of npaDimensions.filter(([id]) => id !== 'cohort')) {
    const grouped = groups(rows, getLabel);
    const evidence = grouped.map(([label, members]) => {
      let known = 0, npa = 0;
      for (const row of members) {
        const value = outcomes.get(row);
        if (typeof value === 'boolean') { known++; if (value) npa++; }
      }
      return [label, known >= 10 ? npa : null, known, members.length - known, members.length, known >= 10 ? npa / known * 100 : null];
    });
    categorical({ id: `npa-${id}`, title: `Observed NPA rate by ${title}`, tab: 'history', scope: 'history', monetary,
      fields: [...fields, 'outcome'], supported: evidence.some(row => row[0] !== MISSING && finite(row[5])),
      description: `${OUTCOME} NPA rate = observed NPA / known eligible outcomes, not all loans. Groups below 10 known outcomes show coverage only. Different loan ages, follow-up, selection and missing labels prevent causal or future-risk conclusions. ${BOUNDS}` },
    evidence.map(row => row[0]), [{ name: 'Observed NPA (%)', data: evidence.map(row => row[5]) }],
    { headers: ['Financial category', 'Observed NPA loans', 'Known outcomes', 'Missing / excluded outcomes', 'Total loans', 'Observed NPA (%)'], rows: evidence });
  }
  function scatter(id, title, xKey, yKey, tab, monetary, scope = 'current') {
    const points = rows.map(row => [field(row, xKey), field(row, yKey)]).filter(([x, y]) => finite(x) && finite(y) && (yKey !== 'daysPastDue' || y >= 0));
    const known = points.length;
    let aggregates;
    if (points.length <= POINT_LIMIT) {
      const map = new Map();
      for (const [x, y] of points) { const key = `${x},${y}`; if (!map.has(key)) map.set(key, [x, x, y, y, 0, x, y]); map.get(key)[4]++; }
      aggregates = [...map.values()].sort((a, b) => a[0] - b[0] || a[2] - b[2]);
    } else {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const [x, y] of points) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
      const sx = Math.max(Math.abs(minX), Math.abs(maxX), 1), sy = Math.max(Math.abs(minY), Math.abs(maxY), 1);
      const index = (v, min, max, scale) => min === max ? 0 : Math.min(15, Math.floor((v / scale - min / scale) / (max / scale - min / scale) * 16));
      const map = new Map();
      for (const [x, y] of points) {
        const ix = index(x, minX, maxX, sx), iy = index(y, minY, maxY, sy), key = ix * 16 + iy;
        if (!map.has(key)) map.set(key, [x, x, y, y, 0, 0, 0]);
        const a = map.get(key); a[0] = Math.min(a[0], x); a[1] = Math.max(a[1], x); a[2] = Math.min(a[2], y); a[3] = Math.max(a[3], y); a[4]++; a[5] += x / sx; a[6] += y / sy;
      }
      aggregates = [...map].sort(([a], [b]) => a - b).map(([, a]) => [...a.slice(0, 5), safe(a[5] / a[4] * sx), safe(a[6] / a[4] * sy)]);
    }
    add({ id, title, tab, scope, monetary, fields: [xKey === 'creditScore' ? 'attributes.creditScore' : xKey, yKey === 'creditScore' ? 'attributes.creditScore' : yKey], supported: known > 0, description: `${known} of ${rows.length} rows have matched inputs. Up to 256 exact points, otherwise deterministic 16 × 16 density bins represented by their means; table retains exact observed ranges and counts. ${SNAPSHOT}`, option: { xAxis: { type: 'value', name: LABEL[xKey] }, yAxis: { type: 'value', name: LABEL[yKey] }, series: [{ type: 'scatter', name: 'Matched observations', data: aggregates.map(a => [a[5], a[6], a[4]]) }] }, table: { headers: ['X minimum', 'X maximum', 'Y minimum', 'Y maximum', 'Matched loans', 'X mean', 'Y mean'], rows: aggregates } });
  }
  scatter('amount-apr', 'Invested amount versus APR', 'amount', 'apr', 'risk', true);
  scatter('tenure-apr', 'Tenure versus APR', 'tenureMonths', 'apr', 'tenure', false);
  scatter('score-apr', 'Supplied score versus APR', 'creditScore', 'apr', 'risk', false);
  scatter('fees-interest', 'Fees versus interest received', 'fees', 'interestReceived', 'earnings', true);
  scatter('amount-earnings', 'Invested amount versus supplied earnings', 'amount', 'netEarned', 'earnings', true);
  scatter('score-dpd', 'Historical supplied score versus DPD', 'creditScore', 'daysPastDue', 'history', false, 'history');
  function box(id, title, fn, key, tab, monetary, dimensionField) {
    const grouped = groups(rows, fn), all = grouped.map(([label, members]) => {
      const values = members.map(row => field(row, key)).filter(finite).sort((a, b) => a - b);
      return { label, count: values.length, min: values.length >= 5 ? values[0] : null, q1: values.length >= 5 ? quantile(values, .25) : null, median: values.length >= 5 ? quantile(values, .5) : null, q3: values.length >= 5 ? quantile(values, .75) : null, max: values.length >= 5 ? values.at(-1) : null, total: members.length };
    });
    add({ id, title, tab, monetary, fields: [dimensionField, key === 'creditScore' ? 'attributes.creditScore' : key], description: `At least 5 finite values per group. Linear interpolated quartiles; actual minimum and maximum retained, no outlier clipping. ${BOUNDS}`, supported: all.some(g => g.label !== MISSING && g.count >= 5), visual: { kind: 'box', groups: all.filter(g => g.count >= 5).map(({ total, ...g }) => g), unit: key === 'apr' ? '%' : key === 'creditScore' ? 'score' : 'money' }, table: { headers: ['Group', 'Minimum', 'Q1', 'Median', 'Q3', 'Maximum', 'Present', 'Loans'], rows: all.map(g => [g.label, g.min, g.q1, g.median, g.q3, g.max, g.count, g.total]) } });
  }
  box('apr-tenure-box', 'APR spread by exact tenure', tenure, 'apr', 'tenure', false, 'tenureMonths');
  box('fees-tenure-box', 'Fee spread by exact tenure', tenure, 'fees', 'earnings', true, 'tenureMonths');
  box('amount-grade-box', 'Invested ticket spread by supplied risk grade', grade, 'amount', 'risk', true, 'attributes.riskGrade');
  box('score-grade-box', 'Supplied score spread by supplied risk grade', grade, 'creditScore', 'risk', false, 'attributes.riskGrade');
  function matrix(id, title, xFn, yFn, metric, fields, history = false, monetary = false) {
    const xGroups = groups(rows, xFn, 16), yGroups = groups(rows, yFn, 16);
    const xIndex = new Map(), yIndex = new Map();
    xGroups.forEach(([, members], i) => members.forEach(row => xIndex.set(row, i)));
    yGroups.forEach(([, members], i) => members.forEach(row => yIndex.set(row, i)));
    const cellMembers = Array.from({ length: xGroups.length * yGroups.length }, () => []);
    for (const row of rows) cellMembers[yIndex.get(row) * xGroups.length + xIndex.get(row)].push(row);
    const cells = [], tableRows = [];
    for (let y = 0; y < yGroups.length; y++) for (let x = 0; x < xGroups.length; x++) {
      const members = cellMembers[y * xGroups.length + x], known = metric === 'outcome' ? members.filter(row => typeof outcomes.get(row) === 'boolean') : metric === 'count' ? members : members.filter(row => finite(row[metric]));
      const value = metric === 'outcome' ? known.length >= 10 ? known.filter(row => outcomes.get(row)).length / known.length * 100 : null : metric === 'count' ? members.length : sum(known.map(row => row[metric]));
      cells.push({ x, y, value: safe(value), count: known.length });
      tableRows.push([xGroups[x][0], yGroups[y][0], safe(value), known.length, members.length]);
    }
    const supported = cells.some(c => finite(c.value) && c.count > 0 && xGroups[c.x][0] !== MISSING && yGroups[c.y][0] !== MISSING);
    add({ id, title, tab: history ? 'history' : 'tenure', scope: history ? 'history' : 'current', monetary, fields, supported, description: `${metric === 'outcome' ? `${OUTCOME} Analysis as of ${context.asOf}. Differences in follow-up, loan age, selection and missing labels limit comparison; these are not predictions.` : SNAPSHOT} At most 16 groups per axis; combined tails retain all rows. Empty count cells are zero; missing monetary observations and suppressed outcome cells are null.`, visual: { kind: 'heatmap', xLabels: xGroups.map(([label]) => label), yLabels: yGroups.map(([label]) => label), cells, unit: metric === 'outcome' ? '%' : metric === 'count' ? 'loans' : 'money' }, table: { headers: ['X group', 'Y group', metric === 'outcome' ? 'Observed NPA (%)' : metric === 'count' ? 'Loans' : LABEL[metric], metric === 'outcome' ? 'Known labels' : 'Present', 'Loans'], rows: tableRows } });
  }
  matrix('month-tenure-count', 'Origination month × tenure: loan count', month, tenure, 'count', ['disbursementDate', 'tenureMonths']);
  matrix('month-tenure-capital', 'Origination month × tenure: invested capital', month, tenure, 'amount', ['disbursementDate', 'tenureMonths', 'amount'], false, true);
  matrix('month-dpd-count', 'Historical origination month × DPD: loan count', month, dpdBand, 'count', ['disbursementDate', 'daysPastDue'], true);
  matrix('dpd-tenure-count', 'Historical DPD × tenure: loan count', dpdBand, tenure, 'count', ['daysPastDue', 'tenureMonths'], true);
  matrix('dpd-ticket-outstanding', 'Historical DPD × ticket: outstanding', dpdBand, ticketBand, 'outstanding', ['daysPastDue', 'amount', 'outstanding'], true, true);
  matrix('score-tenure-npa', 'Historical score × tenure: observed NPA', scoreBand, tenure, 'outcome', ['attributes.creditScore', 'tenureMonths', 'outcome'], true);
  matrix('amount-score-npa', 'Historical invested amount × score: observed NPA', ticketBand, scoreBand, 'outcome', ['amount', 'attributes.creditScore', 'outcome'], true, true);
  matrix('grade-tenure-npa', 'Historical risk grade × tenure: observed NPA', grade, tenure, 'outcome', ['attributes.riskGrade', 'tenureMonths', 'outcome'], true);
  matrix('frequency-tenure-npa', 'Historical repayment frequency × tenure: observed NPA', frequency, tenure, 'outcome', ['attributes.repaymentFrequency', 'tenureMonths', 'outcome'], true);
  matrix('ticket-tenure-npa', 'Historical invested ticket × tenure: observed NPA', npaTicketBand, tenure, 'outcome', ['amount', 'tenureMonths', 'outcome'], true, true);
  matrix('apr-tenure-npa', 'Historical APR × tenure: observed NPA', npaAprBand, tenure, 'outcome', ['apr', 'tenureMonths', 'outcome'], true);
  matrix('cohort-score-npa', 'Historical origination cohort × score: observed NPA', month, npaScoreBand, 'outcome', ['disbursementDate', 'attributes.creditScore', 'outcome'], true);

  function correlation(history) {
    const keys = [...MONEY_FIELDS, 'tenureMonths', 'apr', 'creditScore', ...(history ? ['daysPastDue'] : [])].filter(key => comparable || !MONEY_FIELDS.includes(key));
    const cells = [], tableRows = [];
    for (let y = 0; y < keys.length; y++) for (let x = 0; x < keys.length; x++) {
      const matched = rows.map(row => [field(row, keys[x]), field(row, keys[y])]).filter(([a, b]) => finite(a) && finite(b) && (keys[x] !== 'daysPastDue' || a >= 0) && (keys[y] !== 'daysPastDue' || b >= 0));
      let value = null, reason = matched.length < 10 ? 'Fewer than 10 matched observations' : '';
      if (matched.length >= 10) {
        let sx = 1, sy = 1;
        for (const [a, b] of matched) { sx = Math.max(sx, Math.abs(a)); sy = Math.max(sy, Math.abs(b)); }
        const meanX = sum(matched.map(([a]) => a / sx)) / matched.length, meanY = sum(matched.map(([, b]) => b / sy)) / matched.length;
        let xx = 0, yy = 0, xy = 0;
        for (const [a, b] of matched) { const dx = a / sx - meanX, dy = b / sy - meanY; xx += dx * dx; yy += dy * dy; xy += dx * dy; }
        if (matched.every(([a]) => a === matched[0][0]) || matched.every(([, b]) => b === matched[0][1]) || !(xx > 0 && yy > 0)) reason = 'Constant variance';
        else value = safe(Math.max(-1, Math.min(1, xy / Math.sqrt(xx * yy))));
      }
      cells.push({ x, y, value, count: matched.length }); tableRows.push([LABEL[keys[x]], LABEL[keys[y]], value, matched.length, reason || null]);
    }
    add({ id: history ? 'historical-correlations' : 'supplied-correlations', title: history ? 'Historical supplied-field correlations (including DPD)' : 'Supplied-field correlations', tab: history ? 'history' : 'risk', scope: history ? 'history' : 'current', fields: keys.map(key => key === 'creditScore' ? 'attributes.creditScore' : key), supported: cells.some(c => finite(c.value)), description: 'Pairwise-matched Pearson correlations, minimum 10 observations per cell. Constant variance and insufficient samples are unavailable; each cell has its own denominator. Monetary fields excluded for incompatible currencies. DPD appears only in the historical version.', visual: { kind: 'heatmap', xLabels: keys.map(key => LABEL[key]), yLabels: keys.map(key => LABEL[key]), cells, unit: 'correlation' }, table: { headers: ['X field', 'Y field', 'Pearson r', 'Matched loans', 'Unavailable reason'], rows: tableRows } });
    if (!comparable) unavailable(history ? 'historical-monetary-correlations' : 'monetary-correlations', 'Monetary supplied-field correlations', MONEY_FIELDS, currencyReason, history ? 'history' : 'current');
  }
  correlation(false); correlation(true);
  return { charts, requirements };
}
