import { el, button, table, panel, notice } from './dom.mjs';

export function createGuideView({ downloadTemplate }) {
  function guideView() {
    const node = el('div');
    const localBridge = document.documentElement.dataset.localApi === 'enabled';
    node.append(notice(localBridge
      ? 'The Python API bridge is available below after pairing and any required hosted Access admission. Upstream authentication and compatibility remain unverified; local imports work independently.'
      : 'Offline static hosting supports manual imports in browser memory. An optional Access-protected Hono/D1 backend can serve a privately saved portfolio without upstream login or mailbox access. Hosting availability does not establish upstream authentication.'));
    const p = panel('A safe integration path', 'Start with a snapshot you are authorized to use; inspect the coverage before interpreting the results.');
    const list = el('ol', 'guide-list');
    [
      'If your source requires authentication, sign in yourself through its normal interface. This app does not log in, extract OTPs, inspect email, or handle credentials.',
      'Create a supported JSON snapshot using your own authorized data. Keep names and identity linkage out of the analytics snapshot: authorized private names may be loaded separately in Loan ledger using the exact matching dated identity file. Never import authentication material or unrelated contact/account details. Retained source loan IDs and financial values remain private.',
      'Import one snapshot. Review the import report, capture date, completeness declaration, field coverage, and any parser warnings.',
      'Use as-of, status, disbursement dates, and loan-ID filters to define the research scope. Filters apply to charts, the ledger, explorer, policy research, and local reports.',
      'Download a minimized snapshot only when you intend to keep a private local file. Clearing the session removes browser data, not downloads or a privately saved backend portfolio. Offline imports are held in memory; a configured private backend can load saved records again.',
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
      'Analysis runs in this page. Offline static imports remain in browser memory without persistent browser storage, telemetry, automatic uploads, or automatic downloads. A configured private Python/SQLite or Access-protected Hono/D1 backend stores portfolio records separately; clearing browser data does not delete that database. Private ledger identities are separate from snapshot/report exports, but exports can retain exact source loan IDs and must never be published.',
      'Unsupported analyses need the required dated records, exact linkage, and completeness evidence—not more charts, larger hosting quotas, or paid upgrades. Missing evidence remains unknown rather than being fabricated.',
      'Root and subpath static builds, Cloudflare assets, Netlify, and manual GitHub Pages publication serve offline imports only. Provider free-tier quotas are conditional, not permanent guarantees. Hosting configs are prepared options, not evidence of deployment; no paid upgrades or financial writes are authorized.',
      'Private references are inspiration only, never donor code or data. Local portal assets were incorrect; the home server fetched valid assets, but upstream authentication remains unverified. Access admission and offline success do not prove account access.',
    ].forEach((text) => bullets.append(el('li', '', text)));
    boundaries.append(bullets);
    node.append(boundaries);
    return node;
  }

  return guideView;
}
