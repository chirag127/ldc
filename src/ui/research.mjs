import { evaluatePolicy } from '../analysis.mjs';
import { el, append, button, table, panel, notice, pill, pagination, download } from './dom.mjs';

export function createResearchViews({ state, render, emptyState, statusMessage, runLocal, startAutomation, stopAutomation }) {
  function policyExport() {
    download('ldc-policy-research.json', { schema: 'ldc-policy-research/v1', generatedAt: new Date().toISOString(), researchOnly: true, filters: state.filters, policy: state.policy, results: state.policyResults });
  }
  function policyView() {
    const node = el('div');
    node.append(notice('Research only — not investment advice or a live loan recommendation. These illustrative rule settings do not guarantee returns or establish causal underwriting value. Missing required data never passes.'));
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
    const submit = el('button', 'button primary', 'Evaluate rules'); submit.type = 'submit'; submit.disabled = !state.snapshot;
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
  function automationView() {
    const node = el('div');
    const p = panel('A repeatable local review', 'Re-analyze the current imported snapshot and active filters. Every run generates a new summary report in memory.');
    p.append(notice('This is not a live connector. It cannot discover new loans, sign in, sync accounts, read email or OTPs, lend money, or make payments. No scheduled task survives closing this page.', true));
    const controls = el('div', 'toolbar');
    const run = button('Run analysis now', () => runLocal(), 'button primary'); run.disabled = !state.snapshot;
    const exportReport = button('Download latest report', () => download('ldc-local-report.json', state.latestReport)); exportReport.disabled = !state.latestReport;
    controls.append(run, exportReport);
    p.append(controls);
    const label = el('label', 'check-label');
    const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.id = 'auto-enable'; checkbox.checked = state.timer !== null; checkbox.disabled = !state.snapshot;
    label.append(checkbox, document.createTextNode('Opt in to re-analysis while this page is open and visible'));
    checkbox.addEventListener('change', () => { if (checkbox.checked) startAutomation(); else stopAutomation(); render(); });
    p.append(label);
    const intervalLabel = el('label', '', 'Repeat interval');
    const select = el('select'); select.id = 'auto-interval';
    [[60, 'Every minute'], [300, 'Every 5 minutes'], [900, 'Every 15 minutes']].forEach(([value, text]) => { const option = el('option', '', text); option.value = String(value); select.append(option); });
    select.value = String(state.interval);
    select.addEventListener('change', () => { state.interval = Number(select.value); if (state.timer !== null) startAutomation(); render(); });
    intervalLabel.append(select);
    p.append(append(el('div', 'toolbar'), intervalLabel));
    p.append(el('div', 'automation-state', state.timer !== null ? `Enabled · every ${state.interval / 60} minute(s). Hidden tabs skip runs; browser scheduling may delay execution. Reports stay in memory until explicitly downloaded.` : 'Automatic re-analysis is off. Enable it explicitly for this page session.'));
    node.append(p);
    const log = panel('Recent local runs', 'Most recent 20 runs in this session. Importing or clearing a snapshot resets this history.');
    if (!state.runs.length) log.append(el('p', 'muted', 'No runs yet. Import a snapshot and choose “Run analysis now”.'));
    else log.append(table(['Completed', 'Trigger', 'Loans in scope'], state.runs.map((run) => [new Date(run.timestamp).toLocaleString(), run.trigger, run.count]), 'Local re-analysis history'));
    node.append(log);
    if (!state.snapshot) node.append(emptyState());
    return node;
  }

  return { policyView, automationView };
}
