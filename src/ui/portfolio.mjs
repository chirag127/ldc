import { compareDimension } from '../analysis.mjs';
import { createPrivateLedger, parsePrivateCrosswalk, MAX_PRIVATE_IDENTITY_BYTES } from './private-ledger.mjs';
import { parseImport } from '../imports.mjs';
import { el, append, button, fmt, integer, table, panel, notice, pill, metric, pagination } from './dom.mjs';

const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;

/** Read private responses incrementally; neither headers nor character counts establish a byte bound. */
export async function readSavedResponse(response, maxBytes) {
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('Saved data access denied. Sign in through Access, or pair the local browser in Integration guide, then retry.');
    throw new Error('Saved data is unavailable on the protected backend.');
  }
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw new Error('Saved data did not return JSON. Sign in through Access and retry.');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Saved response exceeds its size limit.');
  }
  if (!response.body) throw new Error('Saved response is empty.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('Saved response exceeds its size limit.');
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

export function parsePortfolioManifest(text) {
  const invalid = () => { throw new Error('Portfolio manifest is invalid. Current data is unchanged.'); };
  let value;
  try { value = JSON.parse(text); } catch { invalid(); }
  const capture = (entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.capturedAt !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.test(entry.capturedAt)
      || !Number.isFinite(Date.parse(entry.capturedAt))
      || new Date(entry.capturedAt).toISOString().slice(0, 10) !== entry.capturedAt.slice(0, 10)
      || !Number.isInteger(entry.rowCount) || entry.rowCount < 0 || entry.rowCount > 10_000) invalid();
    return { capturedAt: new Date(entry.capturedAt).toISOString(), rowCount: entry.rowCount };
  };
  if (!value || value.ok !== true || !Array.isArray(value.limitations) || value.limitations.length > 32
    || value.limitations.some((item) => typeof item !== 'string' || !item.trim() || item.length > 2000)) invalid();
  if (Object.hasOwn(value, 'generation') && (typeof value.generation !== 'string' || value.generation.length !== 36
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.generation))) invalid();
  const current = capture(value.current);
  const history = value.history === null ? null : capture(value.history);
  if (history && Date.parse(history.capturedAt) >= Date.parse(current.capturedAt)) invalid();
  return { ok: true, current, history, limitations: value.limitations, ...(Object.hasOwn(value, 'generation') ? { generation: value.generation } : {}) };
}

/** All-or-nothing workspace preparation; generation checks also cover transports ignoring abort. */
export function createPortfolioLoader({ enabled, fetcher = globalThis.fetch, commit }) {
  let generation = 0;
  let controller = null;
  const cancel = () => { generation++; controller?.abort(); controller = null; };
  const request = async (path, maxBytes, signal, pinnedGeneration) => readSavedResponse(await fetcher(path, {
    signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json', ...(pinnedGeneration ? { 'X-LDC-Generation': pinnedGeneration } : {}) },
  }), maxBytes);
  return {
    cancel,
    async load() {
      if (!enabled) return false;
      cancel();
      controller = new AbortController();
      const token = generation;
      const signal = controller.signal;
      const pair = async (kind, expected, pinnedGeneration) => {
        const snapshotText = await request(`/api/portfolio/${kind}/snapshot`, MAX_SNAPSHOT_BYTES, signal, pinnedGeneration);
        if (token !== generation) return null;
        let snapshot;
        try {
          snapshot = parseImport(snapshotText);
          if (snapshot.reconciliation || snapshot.capturedAt !== expected.capturedAt || snapshot.rows.length !== expected.rowCount) throw new Error();
        } catch { throw new Error('Portfolio snapshot does not match its manifest. Current data is unchanged.'); }
        const identityText = await request(`/api/portfolio/${kind}/identity`, MAX_PRIVATE_IDENTITY_BYTES, signal, pinnedGeneration);
        if (token !== generation) return null;
        try { parsePrivateCrosswalk(identityText, snapshot); }
        catch { throw new Error('Private identity could not be matched. Current data is unchanged.'); }
        return { snapshot, identityText };
      };
      try {
        const text = await request('/api/portfolio', 64 * 1024, signal);
        if (token !== generation) return false;
        const manifest = parsePortfolioManifest(text);
        const current = await pair('current', manifest.current, manifest.generation);
        if (token !== generation) return false;
        const history = manifest.history ? await pair('history', manifest.history, manifest.generation) : null;
        if (token !== generation) return false;
        commit(current.snapshot, current.identityText, history, manifest);
        controller = null;
        return true;
      } catch (error) {
        if (token !== generation) return false;
        controller?.abort();
        controller = null;
        throw error;
      }
    },
  };
}

// One classification per analyzer contract; no quotas or inferred replacement plots.
const PORTFOLIO_TABS = [
  { id: 'returns', label: 'Returns & NPA' },
  { id: 'exposure', label: 'Exposure' },
  { id: 'repayment', label: 'Repayment & reconciliation' },
  { id: 'earnings', label: 'Earnings & fees' },
  { id: 'risk', label: 'Delinquency & risk' },
  { id: 'tenure', label: 'Tenure & cohorts' },
  { id: 'history', label: 'Historical evidence' },
  { id: 'coverage', label: 'Coverage' },
];
const RETURN_GROUPS = [
  ['Closed actual pooled XIRR', ['tenure', 'frequency', 'ticket', 'apr', 'score', 'cohort'].map(id => `reference-closed-actual-xirr-${id}`)],
  ['Closed net earned / invested', ['tenure', 'frequency', 'ticket', 'apr', 'score'].map(id => `reference-closed-${id}-netEarned-over-amount`)],
  ['Closed fees / invested', ['tenure', 'frequency', 'ticket', 'apr', 'score'].map(id => `reference-closed-${id}-fees-over-amount`)],
  ['All-status net earned / invested', ['reference-tenure-netEarned-over-amount', 'reference-frequency-netEarned-over-amount', 'reference-amount-band-netEarned-over-amount']],
  ['All-status fees / invested', ['reference-tenure-fees-over-amount', 'reference-frequency-fees-over-amount']],
  ['All-status principal recovery', ['reference-tenure-principalReceived-over-amount', 'reference-frequency-principalReceived-over-amount']],
  ['All-status actual cash-flow XIRR — open lives may be incomplete', ['reference-actual-xirr-tenure', 'reference-actual-xirr-frequency', 'reference-actual-xirr-cohort', 'reference-actual-xirr-distribution']],
];
const RETURN_IDS = new Set(RETURN_GROUPS.flatMap(([, ids]) => ids));
const NPA_IDS = new Set(['reference-npa-tenure', 'reference-npa-ticket', 'reference-npa-frequency', 'reference-npa-score', 'reference-npa-apr', 'reference-npa-grade', 'cohort-outcomes', 'reference-score-tenure-npa', 'reference-amount-score-npa', 'reference-grade-tenure-npa', 'reference-frequency-tenure-npa', 'reference-ticket-tenure-npa', 'reference-apr-tenure-npa', 'reference-cohort-score-npa', 'reference-npa-category-coverage']);
const CHART_TABS = new Map([
  ...['status', 'open-closed', 'exposure', 'concentration'].map((id) => [id, 'exposure']),
  ['cashflows', 'repayment'],
  ...['receipts-fees', 'earnings', 'realized-xirr'].map((id) => [id, 'earnings']),
  ...['apr', 'risk-probability'].map((id) => [id, 'risk']),
  ...['tenure', 'cohort', 'cohort-counts'].map((id) => [id, 'tenure']),
  ...['overdue', 'outcome-coverage', 'observed-outcomes', 'cohort-outcomes', 'demographic-ageBand', 'demographic-incomeBand', 'demographic-gender', 'demographic-borrowerType'].map((id) => [id, 'history']),
  ['data-coverage', 'coverage'],
]);
const COMPARISON_DIMENSIONS = new Map([
  ['status', 'Status comparisons'], ['cohort', 'Disbursement-month comparisons'], ['tenure', 'Tenure-band comparisons'],
  ['apr', 'APR-band comparisons'], ['creditScore', 'Credit-score comparisons'], ['riskBand', 'Risk-band comparisons'],
  ['ageBand', 'Descriptive age-band comparisons'], ['incomeBand', 'Descriptive income-band comparisons'],
  ['gender', 'Descriptive gender comparisons'], ['borrowerType', 'Descriptive borrower-type comparisons'],
]);
const COMPARISON_TABS = new Map([
  ...['amount', 'outstanding'].map((metric) => [metric, 'exposure']),
  ...['principalReceived', 'netReceived', 'principalRecovery', 'receiptsToInvested'].map((metric) => [metric, 'repayment']),
  ...['interestReceived', 'fees', 'netEarned', 'interestToInvested', 'feesToInvested', 'feesToInterest', 'earnedToInvested'].map((metric) => [metric, 'earnings']),
  ...['npaCount', 'npaRate'].map((metric) => [metric, 'history']),
]);
function chartTab(chart) {
  if (chart.id?.startsWith('reference-')) return PORTFOLIO_TABS.some((tab) => tab.id === chart.tab) ? chart.tab : null;
  if (chart.comparison) {
    const { dimension, metric } = chart.comparison;
    if (!COMPARISON_DIMENSIONS.has(dimension) || !COMPARISON_TABS.has(metric)) return null;
    if (metric === 'npaCount' || metric === 'npaRate') return 'history';
    if (dimension === 'tenure' || dimension === 'cohort') return 'tenure';
    if (['apr', 'creditScore', 'riskBand'].includes(dimension)) return 'risk';
    return COMPARISON_TABS.get(metric);
  }
  return CHART_TABS.get(chart.id) || (chart.id?.startsWith('dimension-attributes.') ? 'risk' : null);
}

/** Preserve analyzer objects. History is explicit and never falls back to current data. */
export function selectPortfolioCharts(result, tabId, historyResult = null) {
  if (!PORTFOLIO_TABS.some((tab) => tab.id === tabId)) return [];
  if (tabId === 'returns') {
    const available = new Map(selectPortfolioCharts(result, 'earnings').filter(chart => RETURN_IDS.has(chart.id)).map(chart => [chart.id, chart]));
    return [...RETURN_IDS].filter(id => available.has(id)).map(id => available.get(id));
  }
  const selected = [];
  const seen = new Set();
  const source = tabId === 'history' ? historyResult : result;
  for (const chart of source?.charts || []) {
    if (seen.has(chart.id) || chart.suppressed || chartTab(chart) !== tabId) continue;
    if (chart.unavailableReason) {
      // Keep wholly suppressed cohort coverage as a notice/table, never a plot.
      if (chart.id !== 'cohort-outcomes' || !chart.coverage?.some(item => item.total > 0)
        || !chart.option?.series?.length || !chart.option.series.every(series => series.data?.every(value => value === null))) continue;
      seen.add(chart.id);
      selected.push(chart);
      continue;
    }
    const labels = chart.option?.xAxis?.data || [];
    const known = (index) => !labels.length || !['missing', 'unknown', ''].includes(String(labels[index] ?? '').trim().toLowerCase());
    if (chart.id?.startsWith('reference-')) {
      if ((tabId === 'history') !== (chart.scope === 'history')) continue;
      const visual = chart.visual;
      const supported = visual?.kind === 'heatmap'
        ? visual.cells.some((cell) => Number.isFinite(cell.value) && !['missing', 'unknown', ''].includes(String(visual.xLabels[cell.x] ?? '').trim().toLowerCase()) && !['missing', 'unknown', ''].includes(String(visual.yLabels[cell.y] ?? '').trim().toLowerCase()))
        : visual?.kind === 'box'
          ? visual.groups.some((group) => [group.min, group.q1, group.median, group.q3, group.max].every(Number.isFinite))
          : (chart.option?.series || []).some((series) => series.data?.some((value, index) => known(index) && (Array.isArray(value) ? value.length >= 2 && value.every(Number.isFinite) : Number.isFinite(value))));
      if (!supported) continue;
      seen.add(chart.id);
      selected.push(chart);
      continue;
    }
    if (!(chart.option?.series || []).some((series) => series.data?.some((value, index) => Number.isFinite(value) && known(index)))) continue;
    seen.add(chart.id);
    selected.push(chart);
  }
  return selected;
}

/** A single dated evidence source; never mix historical and current outcomes. */
export function selectOverviewNpa(result, historyResult = null) {
  const source = historyResult ?? result;
  const charts = selectPortfolioCharts(null, 'history', source).filter(chart => NPA_IDS.has(chart.id));
  const order = [...NPA_IDS];
  charts.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const unavailable = (source?.referenceRequirements || []).filter(item => NPA_IDS.has(item.id));
  return { charts, unavailable, historical: historyResult != null };
}

export function createPortfolioViews({ state, render, openImport, downloadTemplate, chartPanel }) {
  const privateLedger = createPrivateLedger({ state, render });
  const historicalLedger = createPrivateLedger({ state: {
    get snapshot() { return state.history?.snapshot || null; },
    get rows() { return state.history?.snapshot.rows || []; },
  }, render });
  const clearPrivateLedger = () => { privateLedger.clear(); historicalLedger.clear(); };
  const cancelPrivateLedgerImport = () => { privateLedger.cancel(); historicalLedger.cancel(); };
  function emptyState() {
    const node = el('section', 'empty-state');
    node.append(el('h2', '', 'Your portfolio story starts with your data'));
    node.append(el('p', '', 'Import a supported JSON snapshot to see your holdings, returns coverage, and financial patterns. No demo balances. No inferred cash flows.'));
    node.append(append(el('div', 'toolbar'), button('Import a snapshot', openImport, 'button primary'), button('Get empty template', downloadTemplate)));
    return node;
  }
  function steps() {
    const node = el('div', 'steps');
    [
      ['01', 'Import privately', 'Use a local JSON snapshot. Imported data stays in memory until you clear or close the page.'],
      ['02', 'Inspect coverage', 'Missing fields stay missing. Review completeness before interpreting totals or returns.'],
      ['03', 'Ask better questions', 'Explore supplied dimensions and test explicit research rules. Nothing executes a loan or payment.'],
    ].forEach(([n, title, copy]) => node.append(append(el('section', 'panel'), el('span', 'step-number', n), el('h3', '', title), el('p', '', copy))));
    return node;
  }
  function importReport() {
    const p = panel('Import report', 'A single snapshot or an explicitly reconciled file selection. Completeness is a source declaration, not an independent audit.');
    const s = state.snapshot;
    const meta = el('dl', 'report-meta');
    [['Source', s.source], ['Scope', s.scope], ['Captured at', s.capturedAt || 'Not supplied'], ['Snapshot completeness', s.complete ? 'Declared complete' : 'Incomplete or not confirmed'], ['Rows in scope', `${state.rows.length} of ${s.rows.length}`]].forEach(([label, value]) => append(meta, el('dt', '', label), el('dd', '', value)));
    p.append(meta);
    if (s.reconciliation) {
      const reconciliation = s.reconciliation;
      p.append(notice(`${integer.format(reconciliation.sourceCount)} selected snapshots · ${integer.format(reconciliation.inputCount)} input rows · ${integer.format(reconciliation.uniqueCount)} unique loans · ${integer.format(reconciliation.duplicateCount)} equivalent duplicate rows collapsed. Reconciliation does not establish completeness. These counts describe the full import, before portfolio filters.`, true));
      p.append(table(['Source', 'Scope', 'Captured at', 'Source completeness', 'Input rows', 'Unique rows contributed', 'Duplicate rows collapsed'], reconciliation.sources.map((source) => [
        source.source, source.scope, source.capturedAt || 'Not supplied', source.complete ? 'Declared complete' : 'Incomplete or not confirmed', source.inputCount, source.uniqueCount, source.duplicateCount,
      ]), 'Reconciliation provenance — all selected sources before portfolio filters'));
    }
    if (s.warnings.length) {
      const list = el('ul', 'report-warnings');
      s.warnings.forEach((warning) => list.append(el('li', '', warning)));
      p.append(list);
    } else p.append(el('p', 'muted', 'No parser warnings. This does not verify the source data.'));
    return p;
  }
  function coverage() {
    const p = panel('Data coverage', 'Coverage is measured on filtered loans. Partial totals include known values only; they are not whole-portfolio totals.');
    const list = el('div', 'coverage-list');
    for (const item of state.result.coverage) {
      const row = el('div', 'coverage-item');
      row.append(el('strong', '', item.field));
      row.append(el('span', '', `${item.present} / ${item.total}`));
      row.append(document.createTextNode(item.total ? `${Math.round(item.present / item.total * 100)}% supplied` : 'No loans in scope'));
      const progress = el('progress');
      progress.max = Math.max(1, item.total);
      progress.value = item.present;
      progress.setAttribute('aria-label', `${item.field}: ${item.present} of ${item.total} present`);
      row.append(progress);
      list.append(row);
    }
    p.append(list);
    return p;
  }
  function coverageNote(field, fallback = '') {
    const c = state.result.coverage.find((entry) => entry.field === field);
    if (!c) return fallback;
    return c.present < c.total ? `Partial coverage: ${c.present}/${c.total} loans` : `${c.present}/${c.total} loans supplied`;
  }
  function scopeNote() {
    return `${integer.format(state.rows.length)} of ${integer.format(state.snapshot.rows.length)} imported loans in the current filtered scope · analysis as of ${state.filters.asOf}.`;
  }
  function insightCards(ids, result = state.result, description = scopeNote()) {
    const p = panel('Financial context', description);
    const selected = (result.insights || []).filter((insight) => ids.includes(insight.id) && Number.isFinite(insight.value));
    if (!selected.length) {
      p.append(notice('These financial measures are unavailable from the supplied fields. Missing values are not zero.', true));
      return p;
    }
    const grid = el('div', 'metric-grid secondary');
    for (const insight of selected) {
      const value = insight.kind === 'percent' ? fmt(insight.value, '%') : insight.kind === 'count' ? integer.format(insight.value) : fmt(insight.value);
      const units = insight.kind === 'currency' || insight.kind === 'money' ? 'Amounts in source units. ' : '';
      const card = metric(insight.title, value, `${units}${insight.note || ''}`);
      card.dataset.insightId = insight.id;
      grid.append(card);
    }
    p.append(grid);
    return p;
  }
  function financialInterpretation() {
    const p = panel('What the current figures establish', scopeNote());
    const values = new Map((state.result.insights || []).map((item) => [item.id, item.value]));
    const principal = state.result.summary.invested;
    const outstanding = state.result.summary.outstanding;
    const received = values.get('principal-received');
    const interest = values.get('interest-received');
    const fees = values.get('fees');
    const netReceived = values.get('net-received');
    const differences = [];
    if ([principal, received, outstanding].every(Number.isFinite)) {
      differences.push(['Principal less principal received less outstanding', principal - received - outstanding]);
    }
    if ([netReceived, received, interest, fees].every(Number.isFinite)) {
      differences.push(['Net receipts less (principal received + interest received − fees)', netReceived - (received + interest - fees)]);
    }
    if (differences.length) {
      p.append(table(['Arithmetic comparison', 'Unexplained difference (source units)'], differences, 'Current capture arithmetic checks — not a loss calculation'));
      p.append(el('p', 'rule-note', 'These are unexplained arithmetic differences between supplied aggregates, not realized losses, write-offs, or additional fees. Accounting definitions, timing, adjustments and matching field coverage are needed to reconcile them. Fees retain their supplied sign; this comparison does not deduct them again from reported net earnings.'));
    } else p.append(notice('Reconciliation differences cannot be calculated from the available comparable aggregates. Missing inputs are not zero.', true));
    const relevant = new Set(['amount', 'principalReceived', 'outstanding', 'interestReceived', 'fees', 'netReceived']);
    const partial = state.result.coverage.filter((item) => relevant.has(item.field) && item.present < item.total);
    if (partial.length) p.append(notice(`Some comparison inputs cover different subsets: ${partial.map((item) => `${item.field} ${item.present}/${item.total}`).join('; ')}. Differences between these partial totals cannot establish a portfolio-wide reconciliation.`, true));
    const recovery = values.get('principal-recovery');
    p.append(el('p', 'muted', Number.isFinite(recovery)
      ? `Reported principal recovery is ${fmt(recovery, '%')} on matched supplied inputs. This describes principal receipts relative to supplied principal, not annualized yield or final investment performance.`
      : 'Principal recovery is unavailable without matched supplied principal and receipt inputs. Receipt totals alone do not establish yield.'));
    return p;
  }
  function historyScope() {
    return state.history ? `Historical capture: ${state.history.snapshot.capturedAt} · ${integer.format(state.history.result.summary.count)} historical rows · separate from current balances. Current loan filters do not join captures.` : 'No historical capture is loaded.';
  }
  function demographicComparisons() {
    const p = panel('Historical demographic NPA comparisons', historyScope());
    if (!state.history) {
      p.append(notice('Historical outcome evidence is unavailable. No outcomes are inferred from the current capture.', true));
      return p;
    }
    p.append(notice('Descriptive associations only: not causal evidence, borrower rankings, or lending advice. Demographics are not used in lending decision rules. Observation windows and outcome-label coverage may differ between groups.', true));
    p.append(el('p', 'muted', 'NPA rate = explicitly observed NPA loans / known outcomes in that group. Outcomes missing or not observed by the analysis date are excluded from the denominator, not counted as non-NPA. Unknown demographics remain a separate group. Groups with fewer than 10 known outcomes have NPA counts and rates suppressed; coverage counts remain visible.'));
    const comparisons = state.history.result.demographicComparisons || [];
    if (!comparisons.length) {
      p.append(notice('No demographic comparisons are available from the historical coarse fields. Nothing is inferred from names or other personal data.', true));
      return p;
    }
    const labels = { ageBand: 'Age band', incomeBand: 'Income band', gender: 'Gender', borrowerType: 'Borrower type' };
    p.append(table(['Dimension', 'Group', 'Total loans', 'Known outcomes (denominator)', 'Missing outcomes', 'Observed NPA loans', 'NPA rate', 'Availability'], comparisons.map((group) => [
      labels[group.dimension] || group.dimension,
      group.group === 'Missing' ? 'Unknown / not supplied' : group.group,
      group.total, group.knownOutcomes, group.missingOutcomes,
      group.suppressed ? 'Unavailable — suppressed' : group.npaCount,
      group.suppressed ? 'Unavailable — suppressed' : fmt(group.npaRate, '%'),
      group.suppressed ? 'Suppressed: fewer than 10 known outcomes' : 'Descriptive observed outcomes only',
    ]), `Historical demographic NPA comparisons — ${state.history.snapshot.capturedAt}`));
    return p;
  }
  function recordsNeeded(tabId) {
    const records = {
      exposure: [['Borrower concentration', 'Requires stable borrower IDs linking all loans and complete, same-date outstanding balances. Names and loan-level concentration cannot establish borrower exposure.']],
      repayment: [['Scheduled versus actual payments', 'Requires versioned per-loan due dates and scheduled principal/interest, actual dated payments with allocations, stable loan IDs, reversals and adjustments. Cumulative receipts cannot establish missed instalments or reconcile timing.']],
      earnings: [['XIRR', 'Requires signed, dated investor funding outflows and receipts, consistent currency and complete fee/reversal treatment, with an unambiguous solution. APR, cumulative receipts and outstanding balances are not substitutes.']],
      risk: [['Roll rates', 'Requires repeated dated DPD states for the same stable loan IDs, consistent buckets and observation intervals, plus cures, closures and write-offs. A single DPD snapshot is not a transition matrix.']],
      tenure: [['Vintage curves', 'Requires origination dates and repeated dated balances, payments and outcomes for stable loan IDs at comparable months-on-book. Calendar cohorts alone are not vintage performance curves.']],
      history: [['Dated historical evidence', 'Outcome labels and supplied DPD describe only this capture. Separate current and historical captures without stable cross-capture IDs cannot establish roll rates, cures or vintage curves.']],
    };
    if (!records[tabId]) return null;
    const node = el('aside', 'portfolio-records');
    node.append(el('h3', '', 'Records needed'));
    for (const [title, copy] of records[tabId]) node.append(append(el('p'), el('strong', '', `${title}: `), document.createTextNode(copy)));
    const references = el('p', 'rule-note');
    const occ = el('a', '', 'OCC installment-lending handbook');
    occ.href = 'https://www.occ.gov/publications-and-resources/publications/comptrollers-handbook/files/installment-lending/pub-ch-installment-lending.pdf';
    const xirr = el('a', '', 'Microsoft XIRR documentation');
    xirr.href = 'https://support.microsoft.com/en-us/excel/functions/xirr-function';
    references.append(document.createTextNode('Method references: '), occ, document.createTextNode(' · '), xirr, document.createTextNode('. These explain data requirements, not regulatory compliance or lending recommendations.'));
    node.append(references);
    return node;
  }
  function chartGroups(charts) {
    const groups = new Map();
    for (const chart of charts) {
      const heading = chart.comparison ? COMPARISON_DIMENSIONS.get(chart.comparison.dimension) : 'Distributions and portfolio measures';
      if (!groups.has(heading)) groups.set(heading, []);
      groups.get(heading).push(chart);
    }
    const node = el('div');
    for (const [heading, members] of groups) {
      const section = el('section', 'portfolio-chart-section');
      const grid = el('div', 'chart-grid');
      section.append(el('h3', 'portfolio-group-heading', heading));
      for (const chart of members) grid.append(chartPanel(chart));
      section.append(grid);
      node.append(section);
    }
    return node;
  }
  function evidenceRequirements(items, caption) {
    const details = el('details');
    details.append(el('summary', '', `Unavailable comparisons (${items.length})`));
    details.append(table(['Comparison', 'Required fields', 'Reason'], items.map(item => [item.family, item.fields.join(', '), item.reason]), caption));
    for (const item of items) if (item.table) details.append(table(item.table.headers, item.table.rows, `${caption} — ${item.family}: exact coverage, no supported plot`));
    return details;
  }
  function returnsOverview() {
    const section = panel('Current-capture returns context', `Current capture: ${state.snapshot.capturedAt || 'Not supplied'} · ${scopeNote()} Closed pooled XIRR uses actual dated flows of eligible closed loans, never average loan XIRRs. Coverage counts do not certify source completeness. Net-earned, fee and recovery ratios are not annualized returns; fees are not deducted again. All-status comparisons can include incomplete open lives. Historical NPA remains separate. These comparisons do not identify optimal future lending.`);
    const charts = selectPortfolioCharts(state.result, 'returns');
    for (const [heading, ids] of RETURN_GROUPS) {
      const members = charts.filter(chart => ids.includes(chart.id));
      const group = el('section', 'portfolio-chart-section');
      group.append(el('h3', 'portfolio-group-heading', heading));
      if (members.length) {
        const grid = el('div', 'chart-grid');
        for (const chart of members) grid.append(chartPanel(chart));
        group.append(grid);
      } else group.append(el('p', 'muted', heading.includes('XIRR')
        ? 'Unavailable without eligible actual dated funding histories, receipts and an unambiguous pooled XIRR; closed comparisons exclude open loans. No forecasts or terminal balances are substituted. Exact unavailable-comparison coverage is shown below when supplied.'
        : 'No supported matched observations. Missing inputs are not zero.'));
      section.append(group);
    }
    const unavailable = (state.result.referenceRequirements || []).filter(item => RETURN_IDS.has(item.id));
    if (unavailable.length) section.append(evidenceRequirements(unavailable, 'Current capture — return comparison requirements'));
    return section;
  }
  function categoryTabs() {
    const node = el('section', 'portfolio-analysis');
    if (!PORTFOLIO_TABS.some((tab) => tab.id === state.portfolioTab)) state.portfolioTab = 'returns';
    const tabs = el('div', 'portfolio-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Portfolio analysis categories');
    const activate = (id) => {
      state.portfolioTab = id;
      render();
      document.getElementById(`portfolio-tab-${id}`)?.focus();
    };
    PORTFOLIO_TABS.forEach((tab, index) => {
      const control = button(tab.label, () => activate(tab.id), 'button portfolio-tab');
      control.id = `portfolio-tab-${tab.id}`;
      control.setAttribute('role', 'tab');
      control.setAttribute('aria-selected', String(tab.id === state.portfolioTab));
      control.setAttribute('aria-controls', `portfolio-panel-${tab.id}`);
      control.tabIndex = tab.id === state.portfolioTab ? 0 : -1;
      control.addEventListener('keydown', (event) => {
        let next;
        if (event.key === 'ArrowRight') next = (index + 1) % PORTFOLIO_TABS.length;
        if (event.key === 'ArrowLeft') next = (index + PORTFOLIO_TABS.length - 1) % PORTFOLIO_TABS.length;
        if (event.key === 'Home') next = 0;
        if (event.key === 'End') next = PORTFOLIO_TABS.length - 1;
        if (next !== undefined) { event.preventDefault(); activate(PORTFOLIO_TABS[next].id); }
      });
      tabs.append(control);
    });
    node.append(tabs);
    for (const tab of PORTFOLIO_TABS) {
      if (tab.id !== state.portfolioTab) continue;
      const content = el('div', 'portfolio-tabpanel');
      content.id = `portfolio-panel-${tab.id}`;
      content.setAttribute('role', 'tabpanel');
      content.setAttribute('aria-labelledby', `portfolio-tab-${tab.id}`);
      content.tabIndex = 0;
      node.append(content);
      const historical = tab.id === 'history';
      const result = historical ? state.history?.result : state.result;
      content.append(el('p', 'muted', historical ? historyScope() : `Current capture: ${state.snapshot.capturedAt || 'Not supplied'} · ${scopeNote()}`));
      if (tab.id === 'returns') {
        content.append(returnsOverview(), npaOverview());
        continue;
      }
      const needed = recordsNeeded(tab.id);
      if (needed) content.append(needed);
      if (historical) {
        content.append(notice('Historical outcomes are evidence from a separate capture, not current balances or a portfolio transition. Captures are never summed and no cross-capture loan identity is inferred.', true));
        if (!state.history) {
          content.append(notice('Historical evidence is unavailable. Importing current data does not establish past outcomes.', true));
          continue;
        }
        content.append(insightCards(['outcome-coverage', 'observed-npa', 'observed-npa-count', 'overdue-rate', 'severe-dpd', 'dpd-coverage'], result, historyScope()));
      } else if (tab.id === 'exposure') content.append(insightCards(['largest-exposure', 'effective-loans']));
      else if (tab.id === 'repayment') content.append(financialInterpretation(), insightCards(['principal-received', 'net-received', 'principal-recovery']));
      else if (tab.id === 'earnings') {
        content.append(insightCards(['interest-received', 'fees']));
        content.append(notice(Number.isFinite(result.summary.xirrPercent) ? 'Actual cash-flow XIRR uses supplied dated funding and receipts only, not forecasts or outstanding terminal values.' : 'Realized returns are unavailable without usable actual dated cash flows and an unambiguous XIRR. Receipt totals and recovery ratios are not annualized returns.', true));
      } else if (tab.id === 'risk') content.append(notice('Supplied APR, credit and risk attributes are current-capture descriptions, not realized returns or outcomes. Dated DPD and observed outcomes are shown only in Historical evidence; they are not current delinquency or inferred transitions.', true));
      const charts = selectPortfolioCharts(state.result, tab.id, state.history?.result).filter(chart => !historical || !NPA_IDS.has(chart.id));
      if (charts.length) content.append(chartGroups(charts));
      else content.append(notice('No supported charts are available for this category from the supplied fields. Missing observations are not inferred.', true));
      if (historical) {
        content.append(demographicComparisons());
        const ledger = panel('Historical private repayment evidence', historyScope());
        ledger.append(notice('This private table covers only the historical capture. Its own filters do not change current balances or establish cross-capture borrower matches. Source repayment amounts are cumulative observations, not a dated investor payment ledger.', true), historicalLedger.view());
        content.append(ledger);
      }
      if (tab.id === 'coverage') {
        content.append(coverage(), importReport());
        const requirements = state.result.referenceRequirements || [];
        if (requirements.length) {
          const missing = panel('Reference analyses requiring more records', 'These families are not plotted until their required evidence is supplied. Missing inputs are never replaced by forecasts or zeroes.');
          missing.append(table(['Family', 'Required fields', 'Reason'], requirements.map((item) => [item.family, item.fields.join(', '), item.reason]), 'Reference chart evidence requirements'));
          content.append(missing);
        }
      }
    }
    return node;
  }
  function npaOverview() {
    const selection = selectOverviewNpa(state.result, state.history?.result);
    const snapshot = selection.historical ? state.history.snapshot : state.snapshot;
    const source = selection.historical ? state.history.result : state.result;
    const section = panel('Which financial categories have more observed NPA?', `${selection.historical ? 'Historical' : 'Current filtered'} capture: ${snapshot.capturedAt || 'Not supplied'} · Source: ${snapshot.source || 'Not supplied'} · ${integer.format(source.summary.count)} loans in this evidence scope. ${selection.historical ? `Analysis as of ${snapshot.capturedAt?.slice(0, 10) || 'Not supplied'}. Current filters do not apply to this separate historical capture.` : `Analysis as of ${state.filters.asOf}.`}`);
    section.append(el('p', 'muted', 'NPA rate = observed NPA / known eligible labels in each group; missing labels are excluded, not counted as non-NPA. Rates below 10 known outcomes are suppressed as a display safeguard, not anonymization; overlapping groups may permit differencing. Compare denominators and follow-up, not counts alone. Dated associations are not predictions or lending recommendations; captures are never joined.'));
    if (selection.charts.length) {
      const grid = el('div', 'chart-grid');
      for (const chart of selection.charts) grid.append(chartPanel(chart));
      section.append(grid);
    }
    if (!selection.charts.some(chart => chart.id !== 'reference-npa-category-coverage' && !chart.unavailableReason)) section.append(notice('No financial category has enough eligible observed NPA labels to plot a rate. At least 10 known outcomes in a supplied category are required. Missing outcomes, DPD and outstanding balances are not converted into NPA labels.', true));
    if (selection.unavailable.length) section.append(evidenceRequirements(selection.unavailable, `${selection.historical ? 'Historical' : 'Current'} capture ${snapshot.capturedAt || 'Not supplied'} — NPA comparison requirements`));
    return section;
  }
  function overviewView() {
    if (!state.snapshot) return append(el('div'), emptyState(), steps());
    const node = el('div');
    const s = state.result.summary;
    node.append(append(el('div', 'metric-grid'),
      metric('Loans in scope', integer.format(s.count), `${s.openCount} open · ${s.closedCount} closed · current capture only`),
      metric('Invested principal', fmt(s.invested), coverageNote('amount', 'Known imported amounts · source units')),
      metric('Outstanding', fmt(s.outstanding), coverageNote('outstanding', 'Known imported outstanding · source units')),
      metric('Net earned', fmt(s.netEarned), coverageNote('netEarned', 'Known imported net earnings · source units'))));
    node.append(notice('Research only. No returns guarantee. Amounts use source units; do not mix currencies. Current balances and historical outcome evidence remain separate.', true));
    if (!state.snapshot.complete || state.result.coverage.some((c) => c.present < c.total)) node.append(notice('Coverage warning: this snapshot is incomplete or has missing fields. Displayed totals can be partial. Check the Coverage tab before drawing conclusions.'));
    if (!state.rows.length) node.append(notice('No loans match this scope. Reset filters or import a snapshot with loans.', true));
    node.append(categoryTabs());
    return node;
  }
  function loansView() {
    if (!state.snapshot) return emptyState();
    const p = panel('Loan-level detail', 'Snapshot values are reported as imported. Missing values are not treated as zero. Amounts are in source units.');
    const pager = pagination(state, state.rows.length, 'page', render);
    const rows = state.rows.slice((state.page - 1) * 25, state.page * 25).map((row) => {
      const details = el('details');
      details.append(el('summary', '', `${row.cashflows.length} actual flows`));
      details.append(table(['Date', 'Signed amount'], row.cashflows.map((flow) => [flow.date, flow.amount]), `Actual cash flows for ${row.id}`));
      if (Object.keys(row.attributes).length) details.append(table(['Supplied attribute', 'Value'], Object.entries(row.attributes), `Financial attributes for ${row.id}`));
      return [row.id, pill(row.status, row.status === 'CLOSED' ? '' : 'good'), row.amount, row.outstanding, row.netEarned, row.apr === null ? null : `${fmt(row.apr)}%`, row.tenureMonths, row.daysPastDue, row.disbursementDate, row.closureDate, details];
    });
    p.append(table(['Loan ID', 'Status', 'Amount', 'Outstanding', 'Net earned', 'APR', 'Tenure (months)', 'Days past due', 'Disbursed', 'Closed', 'Details'], rows, 'Filtered loan ledger'), pager);
    return append(el('div'), privateLedger.view(), p);
  }
  function exploreView() {
    if (!state.snapshot) return emptyState();
    const node = el('div');
    const p = panel('Dimension explorer', 'Explore supplied financial and risk dimensions. Associations are descriptive, not evidence of causation or underwriting effectiveness.');
    const dimensions = state.result.dimensions;
    if (!dimensions.length) {
      p.append(notice('No supplied financial dimensions are available in this scope.', true));
      return append(node, p, demographicComparisons(), coverage());
    }
    if (!dimensions.some((d) => d.key === state.dimension)) state.dimension = dimensions[0].key;
    const label = el('label', '', 'Compare by');
    const select = el('select');
    select.id = 'dimension-select';
    dimensions.forEach((d) => { const option = el('option', '', `${d.label} · ${d.type}`); option.value = d.key; select.append(option); });
    select.value = state.dimension;
    select.addEventListener('change', () => { state.dimension = select.value; render(); });
    label.append(select);
    p.append(append(el('div', 'toolbar'), label));
    const groups = compareDimension(state.rows, state.dimension);
    const description = 'Group totals use known inputs only. Missing dimension values remain an explicit group; missing monetary inputs are not zero.';
    p.append(notice(description, true));
    p.append(table(['Group', 'Loans', 'Invested', 'Net earned', 'Overdue'], groups.map((group) => [group.label, group.count, group.invested, group.netEarned, group.overdueCount]), 'Dimension comparison — all groups'));
    node.append(p);
    if (groups.length) {
      const plotted = groups.slice(0, 30);
      node.append(chartPanel({ title: 'Loans by dimension', description: groups.length > 30 ? 'First 30 groups shown. The table above includes every group.' : 'Loan counts for the selected dimension.', option: {
        tooltip: { trigger: 'axis', renderMode: 'richText' }, grid: { left: 48, right: 24, bottom: 75, top: 20 },
        xAxis: { type: 'category', data: plotted.map((group) => group.label), axisLabel: { rotate: 25, width: 100, overflow: 'truncate' } },
        yAxis: { type: 'value', minInterval: 1 }, series: [{ name: 'Loans', type: 'bar', data: plotted.map((group) => group.count), itemStyle: { color: '#14afbf', borderRadius: [4, 4, 0, 0] }, barMaxWidth: 42 }],
      } }));
    }
    node.append(demographicComparisons(), coverage());
    return node;
  }

  return { emptyState, overviewView, loansView, exploreView, clearPrivateLedger, cancelPrivateLedgerImport, replacePrivateLedger: privateLedger.replace, replaceHistoricalPrivateLedger: historicalLedger.replace };
}
