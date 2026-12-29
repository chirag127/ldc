import { evaluatePolicy } from '../analysis.mjs';
import { el, append, button, table, panel, notice, pill, pagination, download, fmt } from './dom.mjs';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const FREQUENCIES = ['daily', 'weekly', 'fortnightly', 'monthly', 'quarterly', 'semiannual', 'annual', 'bullet'];
const COHORTS = [
  { id: 'apr', title: 'APR', field: 'apr', cuts: [5, 10, 15, 20, 30, 50], suffix: '%', question: 'How does reported delinquency differ across quoted APR bands? APR is not realized yield.' },
  { id: 'tenure', title: 'Contractual tenure', field: 'tenureMonths', cuts: [3, 6, 12, 24, 36, 60], suffix: ' months', question: 'Do tenure bands have comparable DPD coverage and observed principal receipts? Contractual tenure is not elapsed follow-up.' },
  { id: 'ticket', title: 'Invested ticket', field: 'amount', cuts: [1000, 2500, 5000, 10000, 25000, 50000, 100000], suffix: '', question: 'Are observations concentrated in particular invested-ticket bands? Amounts use supplied currency units, not converted values.' },
  { id: 'frequency', title: 'Repayment frequency', question: 'Do supplied repayment schedules differ in observed DPD and principal coverage? No frequency is inferred from tenure or receipts.' },
];

function cohortIndex(row, specification) {
  if (specification.id === 'frequency') {
    const value = row.attributes?.repaymentFrequency;
    const index = typeof value === 'string' ? FREQUENCIES.indexOf(value.trim().toLowerCase()) : -1;
    return index < 0 ? FREQUENCIES.length : index;
  }
  const value = row[specification.field];
  if (!finite(value) || value < 0) return specification.cuts.length + 1;
  const index = specification.cuts.findIndex(cut => value < cut);
  return index < 0 ? specification.cuts.length : index;
}

/** Descriptive cohorts from one already-filtered capture; never reads historical rows. */
export function financialCohorts(rows) {
  const currencies = new Set(rows.map(row => {
    const value = row.attributes?.currency;
    return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : null;
  }));
  const comparable = currencies.size <= 1;
  const currency = currencies.values().next().value ?? null;
  const comparisons = COHORTS.map(specification => {
    const labels = specification.id === 'frequency' ? [...FREQUENCIES, 'Missing / invalid'] : [
      ...specification.cuts.map((cut, index) => `${index ? specification.cuts[index - 1] : 0}–<${cut}${specification.suffix}`),
      `${specification.cuts.at(-1)}+${specification.suffix}`, 'Missing / invalid',
    ];
    const groups = new Map();
    if (specification.id !== 'ticket' || comparable) for (const row of rows) {
      const index = cohortIndex(row, specification);
      if (!groups.has(index)) groups.set(index, { label: labels[index], loans: 0, dpdKnown: 0, overdue: 0, principalPresent: 0, principalReceived: null });
      const group = groups.get(index);
      group.loans++;
      if (finite(row.daysPastDue) && row.daysPastDue >= 0) {
        group.dpdKnown++;
        if (row.daysPastDue > 0) group.overdue++;
      }
      if (finite(row.principalReceived)) {
        group.principalPresent++;
        // Keep overflow unavailable, rather than restarting a partial sum.
        group.principalReceived = (group.principalReceived ?? 0) + row.principalReceived;
      }
    }
    return { ...specification, groups: [...groups].sort(([a], [b]) => a - b).map(([, group]) => ({
      ...group,
      dpdMissing: group.loans - group.dpdKnown,
      overdue: group.dpdKnown ? group.overdue : null,
      overduePercent: group.dpdKnown ? group.overdue / group.dpdKnown * 100 : null,
      principalMissing: group.loans - group.principalPresent,
      principalReceived: comparable && finite(group.principalReceived) ? group.principalReceived : null,
    })) };
  });
  return { comparable, currency, comparisons };
}

export function createResearchViews({ state, render, emptyState, statusMessage, runLocal, startAutomation, stopAutomation }) {
  function policyExport() {
    download('ldc-policy-research.json', { schema: 'ldc-policy-research/v1', generatedAt: new Date().toISOString(), researchOnly: true, filters: state.filters, policy: state.policy, results: state.policyResults });
  }
  function comparisonView() {
    const evidence = financialCohorts(state.rows);
    const section = panel('Financial cohort research', 'Start with evidence and coverage, then explore illustrative rules below. These are descriptive comparisons, not rankings or lending recommendations.');
    section.append(el('p', 'rule-note', `${state.rows.length} loans in the current filtered capture. Observation capture: ${state.snapshot.capturedAt ?? 'Not available'}. Analysis as-of: ${state.filters.asOf}. The as-of setting does not age DPD or reconstruct snapshot balances. Historical captures are not joined or summed here.`));
    section.append(el('p', 'rule-note', 'Each loan appears once per dimension; do not sum across dimensions. Bands are lower-inclusive and upper-exclusive; missing or invalid categories stay separate. Small samples, different loan ages, status mix, selection and missing observations can explain differences. Use the existing status/date filters to refine the question; no demographic or protected-attribute proxies are used.'));
    const insights = (state.result?.insights ?? []).filter(item => ['dpd-coverage', 'overdue-rate', 'principal-recovery'].includes(item.id));
    if (insights.length) section.append(table(['Current filtered evidence', 'Value', 'Interpretation'], insights.map(item => [item.title, fmt(item.value, item.kind === 'percent' ? '%' : ''), item.note]), 'Current filtered analysis evidence'));
    section.append(notice(!evidence.comparable
      ? 'Monetary totals and invested-ticket bands are unavailable: currencies are mixed, or specified and unspecified currencies are mixed. Principal field coverage remains visible; no exchange rate is assumed.'
      : evidence.currency
        ? `Principal amounts and ticket bands use ${evidence.currency}; no currency conversion is performed.`
        : 'Currency is unspecified. The source must establish common units before interpreting principal amounts or invested-ticket bands.', true));
    section.append(el('p', 'rule-note', 'DPD is supplied snapshot delinquency, not a default or loss label. Overdue means DPD > 0 among finite non-negative DPD observations only. Principal received is a partial sum of finite supplied receipts, with signs retained; missing receipts never become zero. Receipts are not profit, recovery forecasts or proof that a loan is fully repaid.'));
    for (const comparison of evidence.comparisons) {
      const group = el('section');
      group.append(el('h3', '', comparison.title), el('p', 'muted', comparison.question));
      if (comparison.id === 'ticket' && !evidence.comparable) group.append(el('p', 'muted', 'Invested-ticket comparison unavailable without comparable currency units.'));
      else group.append(table(['Financial category', 'Loans', 'Known DPD', 'Missing / invalid DPD', 'Overdue / known DPD (%)', 'Principal received (partial sum)', 'Known principal', 'Missing principal'], comparison.groups.map(item => [
        item.label, item.loans, item.dpdKnown, item.dpdMissing,
        item.overdue === null ? 'Not available' : `${item.overdue} / ${item.dpdKnown} (${fmt(item.overduePercent)}%)`,
        item.principalReceived, item.principalPresent, item.principalMissing,
      ]), `${comparison.title}: observed evidence in the current filtered capture`));
      section.append(group);
    }
    return section;
  }
  function policyView() {
    const node = el('div');
    node.append(notice('Research only — not investment advice or a live loan recommendation. Observed associations do not establish causal underwriting value or guarantee future returns. Missing required data never passes.'));
    if (state.snapshot) node.append(comparisonView());
    const p = panel('Rule laboratory', 'Adjust financial thresholds, then evaluate the loans in your current filtered scope. Defaults are illustrative, not recommended thresholds.');
    const form = el('form', 'policy-form');
    const fields = [
      ['minApr', 'Minimum APR (%)', 0, 1000, 0.1],
      ['maxTenureMonths', 'Maximum tenure (months)', 0, 1200, 1],
      ['maxDaysPastDue', 'Maximum days past due', 0, 100000, 1],
      ['minCreditScore', 'Minimum credit score', 0, 1000, 1],
    ];
    for (const [key, title, min, max, step] of fields) {
      const label = el('label', '', title);
      const input = el('input');
      input.type = 'number'; input.name = key; input.id = `policy-${key}`; input.min = String(min); input.max = String(max); input.step = String(step); input.required = true; input.value = String(state.policy[key]);
      label.append(input); form.append(label);
    }
    const submit = el('button', 'button primary', 'Evaluate rules'); submit.id = 'policy-evaluate'; submit.type = 'submit'; submit.disabled = !state.snapshot;
    form.append(submit);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      state.policy = Object.fromEntries(fields.map(([key]) => [key, Number(form.elements.namedItem(key).value)]));
      state.policyResults = evaluatePolicy(state.rows, state.policy);
      state.policyPage = 1; state.latestReport = null; render();
      statusMessage(`Research rules evaluated for ${state.rows.length} filtered loans. Unknown values never pass.`);
    });
    p.append(form, el('p', 'rule-note', 'Only explicit financial fields are used. No demographic or protected-attribute proxies are added by this policy. A FAIL reflects an observed failed rule; UNKNOWN indicates insufficient required data without an observed failure.'));
    node.append(p);
    if (!state.snapshot) { node.append(emptyState()); return node; }
    const results = panel('Research results', 'PASS means these imported observations meet these rules only. It says nothing about future performance.');
    const counts = { PASS: 0, FAIL: 0, UNKNOWN: 0 };
    state.policyResults.forEach((result) => counts[result.status]++);
    results.append(append(el('div', 'toolbar'), pill(`${counts.PASS} pass`, 'good'), pill(`${counts.FAIL} fail`, 'bad'), pill(`${counts.UNKNOWN} unknown`, 'warn'), button('Export policy results', policyExport)));
    const pager = pagination(state, state.policyResults.length, 'policyPage', render);
    const entries = state.policyResults.slice((state.policyPage - 1) * 25, state.policyPage * 25);
    results.append(table(['Loan ID', 'Result', 'Reasons'], entries.map((entry) => [entry.id, pill(entry.status, entry.status === 'PASS' ? 'good' : entry.status === 'FAIL' ? 'bad' : 'warn'), el('span', 'wrap-cell', entry.reasons.join('; ') || 'All configured rules met.')]), 'Policy evaluation for filtered loans'), pager);
    node.append(results);
    return node;
  }
  function updateAutomationView(root) {
    root.querySelector('#auto-run').disabled = !state.snapshot;
    root.querySelector('#auto-download').disabled = !state.latestReport;
    const checkbox = root.querySelector('#auto-enable');
    checkbox.checked = state.timer !== null;
    checkbox.disabled = !state.snapshot;
    root.querySelector('#auto-state').textContent = state.timer !== null
      ? `Enabled · every ${state.interval / 60} minute(s). Hidden tabs skip runs; browser scheduling may delay execution. Reports stay in memory until explicitly downloaded.`
      : 'Automatic re-analysis is off. Enable it explicitly for this page session.';
    const results = root.querySelector('#auto-log-results');
    if (!state.runs.length) {
      results.replaceChildren(el('p', 'muted', 'No runs yet. Import a snapshot and choose “Run analysis now”.'));
    } else {
      const history = table(['Completed', 'Trigger', 'Loans in scope'], state.runs.map(run => [new Date(run.timestamp).toLocaleString(), run.trigger, run.count]), 'Local re-analysis history');
      const existing = results.querySelector('.table-wrap');
      // Keep the focusable scroll region in place even while its rows change.
      if (existing) existing.replaceChildren(history.firstElementChild);
      else results.replaceChildren(history);
    }
  }
  function automationView() {
    const node = el('div');
    const p = panel('A repeatable local review', 'Re-analyze the current imported snapshot and active filters. Every run generates a new summary report in memory.');
    p.append(notice('This is not a live connector. It cannot discover new loans, sign in, sync accounts, read email or OTPs, lend money, or make payments. No scheduled task survives closing this page.', true));
    const controls = el('div', 'toolbar');
    const run = button('Run analysis now', () => runLocal(), 'button primary'); run.id = 'auto-run'; run.disabled = !state.snapshot;
    const exportReport = button('Download latest report', () => download('ldc-local-report.json', state.latestReport)); exportReport.id = 'auto-download'; exportReport.disabled = !state.latestReport;
    controls.append(run, exportReport);
    p.append(controls);
    const label = el('label', 'check-label');
    const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.id = 'auto-enable'; checkbox.checked = state.timer !== null; checkbox.disabled = !state.snapshot;
    label.append(checkbox, document.createTextNode('Opt in to re-analysis while this page is open and visible'));
    checkbox.addEventListener('change', () => { if (checkbox.checked) startAutomation(); else stopAutomation(); updateAutomationView(node); });
    p.append(label);
    const intervalLabel = el('label', '', 'Repeat interval');
    const select = el('select'); select.id = 'auto-interval';
    [[60, 'Every minute'], [300, 'Every 5 minutes'], [900, 'Every 15 minutes']].forEach(([value, text]) => { const option = el('option', '', text); option.value = String(value); select.append(option); });
    select.value = String(state.interval);
    select.addEventListener('change', () => { state.interval = Number(select.value); if (state.timer !== null) startAutomation(); updateAutomationView(node); });
    intervalLabel.append(select);
    p.append(append(el('div', 'toolbar'), intervalLabel));
    const automationState = el('div', 'automation-state'); automationState.id = 'auto-state';
    p.append(automationState);
    node.append(p);
    const log = panel('Recent local runs', 'Most recent 20 runs in this session. Importing or clearing a snapshot resets this history.');
    const results = el('div'); results.id = 'auto-log-results';
    log.append(results);
    node.append(log);
    if (!state.snapshot) node.append(emptyState());
    updateAutomationView(node);
    return node;
  }

  return { policyView, automationView, updateAutomationView };
}
