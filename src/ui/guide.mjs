import { el, button, table, panel, notice } from './dom.mjs';

export function createGuideView({ downloadTemplate }) {
  function guideView() {
    const node = el('div');
    const localBridge = document.documentElement.dataset.localApi === 'enabled';
    node.append(notice(localBridge
      ? 'The local API bridge is available below after pairing. Upstream authentication and compatibility remain unverified; local imports work independently.'
      : 'This static website supports local imports only. Run the local Python bridge for explicitly authorized API reads; upstream compatibility remains unverified.'));
    const p = panel('A safe integration path', 'Start with a snapshot you are authorized to use; inspect the coverage before interpreting the results.');
    const list = el('ol', 'guide-list');
    [
      'If your source requires authentication, sign in yourself through its normal interface. This app does not log in, extract OTPs, inspect email, or handle credentials.',
      'Create a supported JSON snapshot using your own authorized data. Do not provide private names, email addresses, phone numbers, addresses, account identifiers, or authentication material.',
      'Import one snapshot. Review the import report, capture date, completeness declaration, field coverage, and any parser warnings.',
      'Use as-of, status, disbursement dates, and loan-ID filters to define the research scope. Filters apply to charts, the ledger, explorer, policy research, and local reports.',
      'Download a minimized snapshot only when you intend to keep a local file. Closing or clearing the page removes the app’s in-memory data; downloaded files are not deleted.',
    ].forEach((text) => list.append(el('li', '', text)));
    p.append(list, button('Download empty JSON template', downloadTemplate));
    node.append(p);
    const formats = panel('Supported data contract', 'Three app-specific adapters. No CSV or arbitrary platform export detection.');
    formats.append(table(['Format', 'Top-level loan collection'], [['ldc-analysis/v1', 'loans'], ['ldc-portfolio-capture/v1', 'Adapter-defined capture snapshot'], ['schemaVersion: 1', 'rows (privacy-minimized snapshot)']], 'Supported local import formats'));
    formats.append(el('p', 'rule-note', 'The template intentionally contains no loans. A normalized loan includes id, OPEN/CLOSED status, amount, outstanding, received principal/interest, fees, net received/earned, tenureMonths, apr, ISO dates, daysPastDue, actual signed cashflows, and supported financial attributes. Missing values remain null. Duplicate IDs and invalid values are rejected.'));
    node.append(formats);
    const boundaries = panel('How to interpret the analysis', 'Evidence before conclusions.');
    const bullets = el('ul', 'guide-list');
    [
      'Totals reflect known supplied values only. Partial coverage is flagged; missing does not mean zero. Use consistent monetary units in a snapshot.',
      'XIRR uses actual signed and dated investor cash flows only, up to the as-of date. No principal, repayments, terminal values, or forecasts are invented. Multiple or invalid solutions remain unavailable.',
      'Imported balances, overdue observations, and statuses describe the captured snapshot, not a reconstructed historical portfolio. Filtering as-of does not recreate past balances.',
      'Dimension comparisons describe associations in the selected observations. They do not establish causal relationships or validate a lending strategy.',
      'Policy rules are research thresholds. Missing required observations cannot pass. There are no recommended live loans, lending actions, payments, or guarantees.',
      'All processing is local to this page. There is no background service, cloud account, persistent browser storage, telemetry, or automatic download.',
    ].forEach((text) => bullets.append(el('li', '', text)));
    boundaries.append(bullets);
    node.append(boundaries);
    return node;
  }

  return guideView;
}
