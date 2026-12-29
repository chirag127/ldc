import { compareDimension } from '../analysis.mjs';
import { createPrivateLedger, parsePrivateCrosswalk, MAX_PRIVATE_IDENTITY_BYTES } from './private-ledger.mjs';
import { parseImport } from '../imports.mjs';
import { el, append, button, fmt, textValue, integer, table, panel, notice, pill, metric, pagination } from './dom.mjs';

const SAVED_IDS = new Set(['november', 'october']);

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

export function parseSavedCatalogue(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('Saved dataset catalogue is invalid.'); }
  if (!value || !Array.isArray(value.datasets) || value.datasets.length > 2
    || value.datasets.some((entry) => !entry || !SAVED_IDS.has(entry.id) || typeof entry.label !== 'string' || !entry.label.trim() || entry.label.length > 80)
    || new Set(value.datasets.map((entry) => entry.id)).size !== value.datasets.length
    || (value.default !== null && !value.datasets.some((entry) => entry.id === value.default))
    || (value.default === null && value.datasets.length)) throw new Error('Saved dataset catalogue is invalid.');
  return { datasets: value.datasets.map(({ id, label }) => ({ id, label })), default: value.default };
}

/** All-or-nothing preparation; cancellation also works with transports that ignore abort. */
export function createSavedDatasetLoader({ enabled, fetcher = globalThis.fetch, commit }) {
  let generation = 0;
  let controller = null;
  const cancel = () => { generation++; controller?.abort(); controller = null; };
  const request = async (path, maxBytes, signal) => readSavedResponse(await fetcher(path, {
    signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' },
  }), maxBytes);
  const begin = () => { cancel(); controller = new AbortController(); return { token: generation, signal: controller.signal }; };
  return {
    cancel,
    async catalogue() {
      if (!enabled) return null;
      const { token, signal } = begin();
      try {
        const text = await request('/api/datasets', 16 * 1024, signal);
        if (token !== generation) return null;
        return parseSavedCatalogue(text);
      } catch (error) { if (token !== generation) return null; throw error; }
    },
    async load(id) {
      if (!enabled) return false;
      const { token, signal } = begin();
      try {
        if (!SAVED_IDS.has(id)) throw new Error('Choose an available saved dataset.');
        const snapshotText = await request(`/api/datasets/${id}/snapshot`, 5 * 1024 * 1024, signal);
        if (token !== generation) return false;
        let snapshot;
        try {
          snapshot = parseImport(snapshotText);
          if (!snapshot.capturedAt || snapshot.reconciliation) throw new Error();
        } catch { throw new Error('Saved snapshot is invalid or lacks a single capture date. Current data is unchanged.'); }
        let identityText;
        try {
          identityText = await request(`/api/datasets/${id}/identity`, MAX_PRIVATE_IDENTITY_BYTES, signal);
          if (token !== generation) return false;
          parsePrivateCrosswalk(identityText, snapshot);
        } catch (error) {
          if (token !== generation) return false;
          throw new Error(`Private identity could not be loaded or matched. Current data is unchanged. ${error.message?.startsWith('Saved data access denied.') ? error.message : ''}`.trim());
        }
        if (token !== generation) return false;
        commit(snapshot, identityText, id);
        return true;
      } catch (error) { if (token !== generation) return false; throw error; }
    },
  };
}

export function createPortfolioViews({ state, render, openImport, downloadTemplate, chartPanel }) {
  const privateLedger = createPrivateLedger({ state, render });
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
  function insightCards() {
    const p = panel('Portfolio insights', scopeNote());
    p.append(notice('Descriptive research only, not causal evidence or lending advice. Missing inputs remain unavailable; partial amounts use known source values only.', true));
    if (!state.rows.length) {
      p.append(notice('No loans match the current filters. Reset the portfolio filters to see insights.', true));
      return p;
    }
    if (!state.result.insights?.length) {
      p.append(notice('No additional insights are available from the supplied fields. Review data coverage below.', true));
      return p;
    }
    const grid = el('div', 'metric-grid secondary');
    for (const insight of state.result.insights) {
      let value = textValue(insight.value);
      if (insight.kind === 'percent') value = fmt(insight.value, '%');
      else if (insight.kind === 'count' && Number.isFinite(insight.value)) value = integer.format(insight.value);
      const units = insight.kind === 'currency' || insight.kind === 'money' ? 'Amounts in source units. ' : '';
      const card = metric(insight.title, value, `${units}${insight.note || ''}`);
      card.dataset.insightId = insight.id;
      grid.append(card);
    }
    p.append(grid);
    return p;
  }
  function demographicComparisons() {
    const p = panel('Demographic NPA comparisons', scopeNote());
    p.append(notice('Descriptive associations only: not causal evidence, borrower rankings, or lending advice. Demographics are not used in lending decision rules. Observation windows and outcome-label coverage may differ between groups.', true));
    p.append(el('p', 'muted', 'NPA rate = explicitly observed NPA loans / known outcomes in that group. Outcomes missing or not observed by the analysis date are excluded from the denominator, not counted as non-NPA. Unknown demographics remain a separate group. Groups with fewer than 10 known outcomes have NPA counts and rates suppressed; coverage counts remain visible.'));
    const comparisons = state.result.demographicComparisons || [];
    if (!comparisons.length) {
      p.append(notice(state.rows.length ? 'No demographic comparisons are available from the supplied coarse demographic fields. Nothing is inferred from names or other personal data.' : 'No loans match the current filters. Reset the portfolio filters to compare observed outcomes.', true));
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
    ]), 'Demographic NPA comparisons — all groups in the filtered scope'));
    return p;
  }
  function chartCatalog() {
    const p = panel('Chart catalog', `${scopeNote()} Search and category filters below select charts, not loans. At most 12 chart panels are displayed per page.`);
    if (!state.rows.length) {
      p.append(notice('No loans match the current scope. Reset the portfolio filters or import loans to make charts available.', true));
      return p;
    }
    const catalog = state.result.charts;
    if (!catalog.length) {
      p.append(notice('No charts are available for the supplied fields. Review data coverage; no synthetic charts are generated.', true));
      return p;
    }
    const categoryOf = (chart) => (chart.category || 'Portfolio').toLocaleLowerCase();
    const categories = [...new Set(catalog.map(categoryOf))].sort();
    const categoryLabels = { coverage: 'Data coverage', cashflows: 'Cash flows', receipts: 'Receipts', exposure: 'Exposure', delinquency: 'Delinquency', cohorts: 'Cohorts', risk: 'Risk', outcomes: 'Observed outcomes', demographics: 'Demographics', portfolio: 'Portfolio' };
    if (state.chartCategory !== 'all' && !categories.includes(state.chartCategory)) state.chartCategory = 'all';
    const form = el('form', 'toolbar');
    form.setAttribute('role', 'search');
    form.setAttribute('aria-label', 'Search chart catalog');
    const searchLabel = el('label', '', 'Search charts');
    const search = el('input');
    search.id = 'chart-search';
    search.type = 'search';
    search.value = state.chartSearch;
    search.placeholder = 'Title, description, or category';
    searchLabel.append(search);
    const categoryLabel = el('label', '', 'Chart category');
    const category = el('select');
    category.id = 'chart-category';
    for (const key of ['all', ...categories]) {
      const option = el('option', '', key === 'all' ? 'All categories' : categoryLabels[key] || key);
      option.value = key;
      category.append(option);
    }
    category.value = state.chartCategory;
    categoryLabel.append(category);
    const rerenderCatalog = (focusId) => {
      render();
      document.getElementById(focusId)?.focus();
    };
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      state.chartSearch = search.value.trim();
      state.chartCategory = category.value;
      state.chartPage = 1;
      rerenderCatalog('chart-search');
    });
    category.addEventListener('change', () => {
      state.chartCategory = category.value;
      state.chartSearch = search.value.trim();
      state.chartPage = 1;
      rerenderCatalog('chart-category');
    });
    const submit = el('button', 'button', 'Search charts');
    submit.type = 'submit';
    const reset = button('Reset chart filters', () => {
      state.chartSearch = ''; state.chartCategory = 'all'; state.chartPage = 1;
      rerenderCatalog('chart-search');
    });
    form.append(searchLabel, categoryLabel, submit, reset);
    p.append(form);
    const needle = state.chartSearch.toLocaleLowerCase();
    const filtered = catalog.filter((chart) => (state.chartCategory === 'all' || categoryOf(chart) === state.chartCategory)
      && (!needle || `${chart.title} ${chart.description || ''} ${categoryOf(chart)} ${categoryLabels[categoryOf(chart)] || ''}`.toLocaleLowerCase().includes(needle)));
    const pages = Math.max(1, Math.ceil(filtered.length / 12));
    state.chartPage = Math.max(1, Math.min(state.chartPage, pages));
    const start = (state.chartPage - 1) * 12;
    const count = el('p', 'muted', filtered.length ? `${integer.format(filtered.length)} matching charts of ${integer.format(catalog.length)} · showing ${start + 1}–${Math.min(start + 12, filtered.length)} · page ${state.chartPage} of ${pages}` : `No matching charts among ${integer.format(catalog.length)} available charts.`);
    count.id = 'chart-results';
    count.tabIndex = -1;
    count.setAttribute('role', 'status');
    p.append(count);
    if (!filtered.length) {
      p.append(notice('No charts match this search and category. Reset chart filters or use a broader search; your portfolio filters are unchanged.', true));
      return p;
    }
    const grid = el('div', 'chart-grid');
    for (const chart of filtered.slice(start, start + 12)) grid.append(chartPanel(chart));
    p.append(grid);
    const pager = el('nav', 'pagination');
    pager.setAttribute('aria-label', 'Chart catalog pages');
    const previous = button('Previous charts', () => { state.chartPage--; rerenderCatalog('chart-results'); });
    const next = button('Next charts', () => { state.chartPage++; rerenderCatalog('chart-results'); });
    previous.disabled = state.chartPage <= 1;
    next.disabled = state.chartPage >= pages;
    pager.append(previous, el('span', '', `Page ${state.chartPage} of ${pages}`), next);
    p.append(pager);
    return p;
  }
  function overviewView() {
    if (!state.snapshot) return append(el('div'), emptyState(), steps());
    const node = el('div');
    const s = state.result.summary;
    node.append(append(el('div', 'metric-grid'),
      metric('Invested principal', fmt(s.invested), coverageNote('amount', 'Known imported amounts · source units')),
      metric('Outstanding', fmt(s.outstanding), coverageNote('outstanding', 'Known imported outstanding · source units')),
      metric('Net earned', fmt(s.netEarned), coverageNote('netEarned', 'Known imported net earnings · source units')),
      metric('Actual cash-flow XIRR', fmt(s.xirrPercent, '%'), 'Actual dated flows only · not a forecast')));
    node.append(append(el('div', 'metric-grid secondary'),
      metric('Loans in scope', integer.format(s.count), `${s.openCount} open · ${s.closedCount} closed`),
      metric('Closed-loan XIRR', fmt(s.closedXirrPercent, '%'), 'Closed subset · actual dated flows only'),
      metric('Overdue loans', textValue(s.overdueCount), coverageNote('daysPastDue', 'Known days-past-due observations')),
      metric('Concentration HHI', fmt(s.concentrationHHI), 'Imported amount concentration index')));
    node.append(notice('Research only. No returns guarantee. Amounts use the source’s units; do not mix currencies. XIRR is unavailable when actual flows are missing, invalid, or ambiguous. It is not an expected yield.', true));
    if (!state.snapshot.complete || state.result.coverage.some((c) => c.present < c.total)) node.append(notice('Coverage warning: this snapshot is incomplete or has missing fields. Displayed totals can be partial. Check the coverage panel before drawing conclusions.'));
    if (!state.rows.length) node.append(notice('No loans match this scope. Reset filters or import a snapshot with loans.', true));
    node.append(insightCards(), chartCatalog(), demographicComparisons(), coverage(), importReport());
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

  return { emptyState, overviewView, loansView, exploreView, clearPrivateLedger: privateLedger.clear, cancelPrivateLedgerImport: privateLedger.cancel, replacePrivateLedger: privateLedger.replace };
}
