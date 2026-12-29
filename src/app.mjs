import { parseImport, reconcileSnapshots } from './imports.mjs';
import { analyze, evaluatePolicy } from './analysis.mjs';
import { $, el, integer, download } from './ui/dom.mjs';
import { createCharts } from './ui/charts.mjs';
import { createPortfolioViews, createSavedDatasetLoader } from './ui/portfolio.mjs';
import { createResearchViews } from './ui/research.mjs';
import { createGuideView } from './ui/guide.mjs';
import { mountConnection } from './ui/connection.mjs';
const routes = {
  overview: ['Overview', 'A grounded view of your portfolio. Every number comes from your snapshot.'],
  loans: ['Loan ledger', 'Inspect individual loans, actual cash flows, and missing fields.'],
  explore: ['Explore data', 'Compare the financial dimensions supplied in your snapshot.'],
  policy: ['Policy research', 'Test transparent rules against imported data, not live lending opportunities.'],
  automation: ['Local automation', 'Repeat analysis locally while this page is open. No logins or background sync.'],
  guide: ['Integration guide', 'Know what is supported, what is local, and what remains unverified.'],
};
const today = () => new Date().toISOString().slice(0, 10);
const state = {
  snapshot: null, result: null, rows: [], page: 1, policyPage: 1, dimension: '',
  chartPage: 1, chartSearch: '', chartCategory: 'all',
  filters: { asOf: today(), status: 'ALL', from: '', to: '', search: '' },
  policy: { minApr: 0, maxTenureMonths: 120, maxDaysPastDue: 0, minCreditScore: 0 },
  policyResults: [], interval: 300, timer: null, runs: [], latestReport: null,
};
const charts = createCharts();
const portfolioViews = createPortfolioViews({ state, render, openImport, downloadTemplate, chartPanel: charts.chartPanel });
const researchViews = createResearchViews({ state, render, emptyState: portfolioViews.emptyState, statusMessage, runLocal, startAutomation, stopAutomation });
const views = {
  overview: portfolioViews.overviewView, loans: portfolioViews.loansView, explore: portfolioViews.exploreView,
  policy: researchViews.policyView, automation: researchViews.automationView, guide: createGuideView({ downloadTemplate }),
};
let importBusy = false;
let importGeneration = 0;
let connection = null;
let savedDatasets = null;
let activeSavedId = null;
let savedLoading = false;

function statusMessage(text, error = false) {
  $('session-status').textContent = text;
  $('session-status').classList.toggle('is-error', error);
}
function openImport() { savedDatasets?.cancel(); portfolioViews.cancelPrivateLedgerImport(); $('import-error').textContent = ''; $('import-dialog').showModal(); }
function downloadTemplate() {
  download('ldc-empty-template.json', { schema: 'ldc-analysis/v1', source: 'manual-local-import', capturedAt: null, complete: false, loans: [] });
}
function minimizedSnapshot() {
  const { source, scope, capturedAt, complete, rows, reconciliation } = state.snapshot;
  return { schemaVersion: 1, source, scope, capturedAt, complete, rows, ...(reconciliation ? { reconciliation } : {}) };
}
function filteredRows() {
  const { status, from, to, search } = state.filters;
  const needle = search.toLocaleLowerCase();
  return state.snapshot.rows.filter((row) =>
    (status === 'ALL' || row.status === status)
    && (!needle || row.id.toLocaleLowerCase().includes(needle))
    && (!from || (row.disbursementDate !== null && row.disbursementDate >= from))
    && (!to || (row.disbursementDate !== null && row.disbursementDate <= to)));
}
function reanalyze() {
  if (!state.snapshot) return;
  state.rows = filteredRows();
  state.result = analyze(state.rows, { asOf: state.filters.asOf });
  state.policyResults = evaluatePolicy(state.rows, state.policy);
  state.latestReport = null;
}
function importText(text) {
  savedDatasets?.cancel();
  if (!text.trim()) throw new Error('Choose a JSON file or paste a snapshot first.');
  if (text.length > 5 * 1024 * 1024) throw new Error('The snapshot is too large. Use a JSON file of at most 5 MiB.');
  acceptSnapshot(parseImport(text));
}
function acceptSnapshot(parsed, saved = null) {
  if (!saved && state.snapshot && !window.confirm('Replace the current snapshot? The current snapshot will not be merged with this import. Download it first if you need to keep it.')) return;
  const asOf = saved ? parsed.capturedAt.slice(0, 10) : state.filters.asOf;
  // Build the next analysis before replacing the current in-memory snapshot.
  const result = analyze(parsed.rows, { asOf });
  const policyResults = evaluatePolicy(parsed.rows, state.policy);
  stopAutomation();
  portfolioViews.clearPrivateLedger();
  state.snapshot = parsed;
  activeSavedId = saved?.id ?? null;
  if (saved) portfolioViews.replacePrivateLedger(saved.identityText);
  state.filters = { asOf, status: 'ALL', from: '', to: '', search: '' };
  state.rows = parsed.rows;
  state.result = result;
  state.policyResults = policyResults;
  state.page = 1;
  state.policyPage = 1;
  state.dimension = '';
  state.chartPage = 1;
  state.chartSearch = '';
  state.chartCategory = 'all';
  state.runs = [];
  state.latestReport = null;
  syncFilterControls();
  $('import-text').value = '';
  $('import-file').value = '';
  $('import-dialog').close();
  const reconciliationNote = parsed.reconciliation
    ? `Reconciled ${integer.format(parsed.reconciliation.sourceCount)} selected snapshots; ${integer.format(parsed.reconciliation.duplicateCount)} equivalent duplicate rows collapsed. ` : '';
  statusMessage(saved
    ? `Loaded ${saved.id === 'november' ? 'November' : 'October'} saved snapshot and matching private identities. ${integer.format(parsed.rows.length)} loans; analysis as of capture date ${asOf}. Protected backend files are retained; browser analysis stays in memory.`
    : `${reconciliationNote}Imported ${integer.format(parsed.rows.length)} loans. ${parsed.complete ? 'Snapshot marked complete by its source.' : 'Snapshot completeness is not confirmed.'} Data is held only in this session.`);
  render();
}
function syncFilterControls() {
  $('as-of').value = state.filters.asOf;
  $('status-filter').value = state.filters.status;
  $('date-from').value = state.filters.from;
  $('date-to').value = state.filters.to;
  $('search-filter').value = state.filters.search;
}
function createReport(trigger) {
  reanalyze();
  const timestamp = new Date().toISOString();
  state.latestReport = {
    schema: 'ldc-local-report/v1', generatedAt: timestamp, trigger, researchOnly: true,
    snapshot: { source: state.snapshot.source, scope: state.snapshot.scope, capturedAt: state.snapshot.capturedAt, complete: state.snapshot.complete, totalRows: state.snapshot.rows.length },
    filters: { ...state.filters }, summary: state.result.summary, coverage: state.result.coverage,
    policy: { ...state.policy }, policyCounts: state.policyResults.reduce((counts, entry) => { counts[entry.status]++; return counts; }, { PASS: 0, FAIL: 0, UNKNOWN: 0 }),
  };
  state.runs.unshift({ timestamp, trigger, count: state.rows.length });
  state.runs.length = Math.min(state.runs.length, 20);
  return state.latestReport;
}
function runLocal(trigger = 'manual') {
  if (!state.snapshot) return;
  try {
    createReport(trigger);
    if (route() === 'automation') render();
    statusMessage(`Local analysis completed at ${new Date().toLocaleTimeString()} for ${state.rows.length} filtered loans. Report ready in memory; nothing was fetched or sent.`);
  } catch {
    stopAutomation();
    statusMessage('Local analysis could not complete. Automatic runs have been stopped; adjust your scope or import a new snapshot.', true);
    if (route() === 'automation') render();
  }
}
function stopAutomation() {
  clearInterval(state.timer);
  state.timer = null;
}
function startAutomation() {
  stopAutomation();
  if (!state.snapshot) return;
  state.timer = setInterval(() => {
    if (document.visibilityState === 'visible') runLocal('page-open interval');
  }, state.interval * 1000);
}
function route() { const hash = location.hash.slice(1); return Object.hasOwn(routes, hash) ? hash : 'overview'; }
function render() {
  // A replaced ledger control must never finish an earlier asynchronous file read.
  portfolioViews.cancelPrivateLedgerImport();
  connection?.destroy();
  connection = null;
  charts.dispose();
  const current = route();
  $('page-title').textContent = routes[current][0];
  $('breadcrumb-title').textContent = routes[current][0];
  $('page-description').textContent = routes[current][1];
  document.title = `${routes[current][0]} · LDC`;
  document.querySelectorAll('[data-route]').forEach((link) => {
    if (link.dataset.route === current) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
  });
  $('download-snapshot').disabled = !state.snapshot;
  $('clear-data').disabled = !state.snapshot && !savedLoading;
  $('filters').hidden = current === 'guide';
  $('local-import-status').textContent = state.snapshot
    ? `Available · ${integer.format(state.snapshot.rows.length)} ${activeSavedId ? 'saved' : 'imported'} loans in browser memory.${activeSavedId ? ' Protected backend copy retained.' : ''}`
    : 'Available · no snapshot imported.';
  $('view').replaceChildren(views[current]());
  if (current === 'guide' && document.documentElement.dataset.localApi === 'enabled') {
    connection = mountConnection($('view'));
  }
  charts.flush();
}

function invalidatePendingImport() {
  importGeneration++;
  importBusy = false;
  $('import-paste').disabled = false;
  $('import-file').disabled = false;
}
$('open-import').addEventListener('click', openImport);
$('close-import').addEventListener('click', () => { invalidatePendingImport(); $('import-dialog').close(); });
$('import-dialog').addEventListener('cancel', invalidatePendingImport);
$('import-dialog').addEventListener('close', () => { invalidatePendingImport(); $('import-text').value = ''; $('import-file').value = ''; });
$('download-template').addEventListener('click', downloadTemplate);
$('import-paste').addEventListener('click', () => {
  if (importBusy) return;
  try { importText($('import-text').value); } catch (error) { $('import-error').textContent = error.message || 'The snapshot could not be imported.'; }
});
$('import-file').multiple = true;
$('import-file').setAttribute('aria-label', 'Choose JSON snapshots to import or explicitly reconcile');
const importHelp = el('p', 'muted', 'Choose one JSON snapshot, or select up to 100 files together to explicitly reconcile active and closed loan exports. Each file must be at most 5 MiB. Equivalent duplicate rows collapse; conflicting loan IDs reject the entire selection. Nothing is merged with the current session automatically.');
importHelp.id = 'import-selection-help';
$('import-file').setAttribute('aria-describedby', importHelp.id);
$('import-file').closest('label').after(importHelp);
$('import-file').addEventListener('change', async (event) => {
  const files = Array.from(event.target.files);
  if (!files.length || importBusy) return;
  savedDatasets?.cancel();
  $('import-error').textContent = '';
  if (files.length > 100 || files.some((file) => file.size > 5 * 1024 * 1024)) {
    $('import-error').textContent = 'Select at most 100 JSON files, each no larger than 5 MiB.';
    event.target.value = '';
    return;
  }
  if (files.length > 1 && !window.confirm(`Reconcile these ${files.length} selected snapshots? Equivalent duplicate loans will be counted once. Conflicting loan records will reject the entire selection. Balances and receipts will never be summed across duplicate loans. This does not certify portfolio completeness.`)) {
    event.target.value = '';
    return;
  }
  const generation = ++importGeneration;
  importBusy = true;
  $('import-paste').disabled = true;
  $('import-file').disabled = true;
  try {
    const snapshots = [];
    for (const file of files) {
      const text = await file.text();
      if (generation !== importGeneration || !$('import-dialog').open) return;
      snapshots.push(parseImport(text));
    }
    acceptSnapshot(snapshots.length === 1 ? snapshots[0] : reconcileSnapshots(snapshots));
  } catch (error) {
    if (generation === importGeneration && $('import-dialog').open) $('import-error').textContent = error.message || 'The file could not be read.';
  } finally {
    if (generation === importGeneration) {
      importBusy = false;
      $('import-paste').disabled = false;
      $('import-file').disabled = false;
    }
  }
});
// A manual private-ledger action takes precedence over an in-flight saved selection.
$('view').addEventListener('click', (event) => {
  if (['private-ledger-file', 'private-ledger-clear', 'private-ledger-cancel'].includes(event.target.id)) savedDatasets?.cancel();
}, { capture: true });
$('view').addEventListener('change', (event) => {
  if (event.target.id === 'private-ledger-file') savedDatasets?.cancel();
}, { capture: true });
$('download-snapshot').addEventListener('click', () => {
  if (state.snapshot) download('ldc-minimized-snapshot.json', minimizedSnapshot());
});
$('clear-data').addEventListener('click', () => {
  if (!window.confirm('Clear this session? Imported data and local reports will be removed from memory. Previously downloaded files are not deleted.')) return;
  invalidatePendingImport();
  savedDatasets?.cancel();
  activeSavedId = null;
  portfolioViews.clearPrivateLedger();
  stopAutomation(); state.snapshot = null; state.result = null; state.rows = []; state.policyResults = []; state.runs = []; state.latestReport = null; state.page = 1; state.policyPage = 1; state.dimension = '';
  state.chartPage = 1; state.chartSearch = ''; state.chartCategory = 'all';
  state.filters = { asOf: today(), status: 'ALL', from: '', to: '', search: '' };
  syncFilterControls(); statusMessage('Session cleared. No imported data remains in the app. Protected saved files are not deleted and will reload on refresh.'); render();
});
$('filters').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!$('filters').reportValidity()) return;
  const from = $('date-from').value; const to = $('date-to').value;
  if (from && to && from > to) { statusMessage('The disbursement start date must not be after the end date.', true); return; }
  state.filters = { asOf: $('as-of').value, status: $('status-filter').value, from, to, search: $('search-filter').value.trim() };
  state.page = 1; state.policyPage = 1; state.chartPage = 1; reanalyze(); render();
  statusMessage(state.snapshot ? `Filters applied: ${state.rows.length} of ${state.snapshot.rows.length} loans in scope.` : 'Filters applied. Import a snapshot to begin analysis.');
});
$('reset-filters').addEventListener('click', () => {
  const asOf = activeSavedId ? state.snapshot.capturedAt.slice(0, 10) : today();
  state.filters = { asOf, status: 'ALL', from: '', to: '', search: '' };
  state.page = 1; state.policyPage = 1; state.chartPage = 1; syncFilterControls(); reanalyze(); render(); statusMessage(`Filters reset. As-of is ${asOf}; all snapshot loans are in scope.`);
});
window.addEventListener('hashchange', () => { render(); $('main').focus({ preventScroll: true }); });
window.addEventListener('pagehide', () => { savedDatasets?.cancel(); invalidatePendingImport(); portfolioViews.cancelPrivateLedgerImport(); stopAutomation(); charts.dispose(); });
window.addEventListener('pageshow', (event) => { if (event.persisted) render(); });
syncFilterControls();
render();
if (document.documentElement.dataset.localApi === 'enabled') savedDatasets = mountSavedDatasets();

function mountSavedDatasets() {
  const section = el('section', 'panel');
  section.setAttribute('aria-labelledby', 'saved-datasets-title');
  const heading = el('h2', '', 'Saved datasets'); heading.id = 'saved-datasets-title';
  const label = el('label', '', 'Saved snapshot');
  const select = el('select'); select.id = 'saved-dataset'; select.disabled = true;
  select.setAttribute('aria-describedby', 'saved-datasets-status'); label.append(select);
  const load = el('button', 'button', 'Load saved dataset'); load.type = 'button';
  const status = el('p', 'muted'); status.id = 'saved-datasets-status'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  const toolbar = el('div', 'toolbar'); toolbar.append(label, load);
  section.append(heading, toolbar, status, el('p', 'muted', 'November and October are separate snapshots, never merged. Private source records remain on the protected backend; analysis and matching identities are held in browser memory. Refresh reloads the selected saved dataset. Manual imports are not uploaded.'));
  $('filters').before(section);
  let catalogue = null;
  let generation = 0;
  const say = (message, error = false) => { status.textContent = message; status.className = error ? 'is-error' : 'muted'; };
  const loader = createSavedDatasetLoader({ enabled: true, commit(snapshot, identityText, id) {
    acceptSnapshot(snapshot, { identityText, id });
  } });
  const cancel = () => {
    generation++; loader.cancel(); savedLoading = false; section.removeAttribute('aria-busy'); load.disabled = false;
    $('clear-data').disabled = !state.snapshot;
    say('Saved loading stopped. Current browser data is unchanged; choose Load saved dataset to retry.');
  };
  async function run() {
    const token = ++generation;
    loader.cancel();
    invalidatePendingImport();
    portfolioViews.cancelPrivateLedgerImport();
    savedLoading = true;
    section.setAttribute('aria-busy', 'true'); load.disabled = true;
    $('clear-data').disabled = false;
    say('Loading protected saved data… Current browser data remains unchanged until both files match.');
    try {
      if (!catalogue) {
        const next = await loader.catalogue();
        if (token !== generation || !next) return;
        catalogue = next;
        select.replaceChildren();
        for (const dataset of catalogue.datasets) { const option = el('option', '', dataset.label); option.value = dataset.id; select.append(option); }
        let selected = catalogue.default;
        try { const remembered = sessionStorage.getItem('ldc-saved-dataset'); if (catalogue.datasets.some(({ id }) => id === remembered)) selected = remembered; } catch { /* Storage can be disabled. */ }
        select.value = selected || ''; select.disabled = !catalogue.datasets.length;
      }
      if (!catalogue.datasets.length) { say('No complete saved datasets are available on the protected backend. Manual import remains available.'); catalogue = null; return; }
      const id = select.value;
      if (!catalogue.datasets.some((dataset) => dataset.id === id)) throw new Error('Choose an available saved dataset.');
      try { sessionStorage.setItem('ldc-saved-dataset', id); } catch { /* Remember only the selected ID, never financial data. */ }
      const loaded = await loader.load(id);
      if (token !== generation || !loaded) return;
      say(`Loaded ${catalogue.datasets.find((dataset) => dataset.id === id).label} snapshot and matching private identities. Analysis uses its capture date. Nothing was fetched from the upstream API.`);
    } catch (error) {
      if (token === generation) say(error.message || 'Saved dataset could not be loaded. Current browser data is unchanged.', true);
    } finally {
      if (token === generation) { savedLoading = false; section.removeAttribute('aria-busy'); load.disabled = false; $('clear-data').disabled = !state.snapshot; }
    }
  }
  select.addEventListener('change', run);
  load.addEventListener('click', run);
  void run();
  return { cancel };
}
