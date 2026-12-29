import { el, append, button, table, panel, notice, pagination } from './dom.mjs';
import { canonicalSnapshotContent } from '../imports.mjs';

const MAX_BYTES = 5 * 1024 * 1024;
// Includes escaped canonical snapshot content plus the separate private links.
export const MAX_PRIVATE_IDENTITY_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 10_000;
const EXACT = 'exact-source-loan-id';
const OBSERVATION = 'snapshot-local-observation-not-loan-identity';
const NUMBERS = ['sourceOutstanding', 'sourcePrincipalReceived', 'sourceDaysPastDue', 'sourceReportedNpaAmount', 'sourceReportedNpaRecovered'];
const FIELDS = new Set(['normalizedId', 'sourceLoanId', 'sourceBorrowerName', 'sourceRow', 'identityKind', 'sourceList', 'sourceStatus', 'numericEvidence', ...NUMBERS]);
const fail = (message) => { throw new Error(message); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function text(value, max, required = false) {
  if (value == null && !required) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) fail('Invalid private linkage text field.');
  return value;
}
function capture(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.test(value)) fail('Private linkage needs a valid capture timestamp.');
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value.slice(0, 10)) fail('Private linkage needs a valid capture timestamp.');
  return parsed.toISOString();
}

/** Strict, all-or-nothing linkage to one already-imported snapshot. No identities enter analytics. */
export function parsePrivateCrosswalk(inputText, snapshot) {
  if (typeof inputText !== 'string' || !inputText.length || inputText.length > MAX_PRIVATE_IDENTITY_BYTES || new TextEncoder().encode(inputText).byteLength > MAX_PRIVATE_IDENTITY_BYTES) fail('Private linkage must be JSON no larger than 10 MiB.');
  if (!snapshot || snapshot.reconciliation || !snapshot.capturedAt) fail('Import one dated snapshot before its private linkage; reconciled selections are not supported.');
  let input;
  try { input = JSON.parse(inputText); } catch { fail('Private linkage is not valid JSON.'); }
  if (!record(input) || input.schema !== 'ldc-private-ledger-links/v1' || Object.keys(input).some((key) => !['schema', 'capturedAt', 'identityKind', 'snapshotContent', 'links'].includes(key))) fail('Unsupported private linkage schema.');
  if (typeof input.snapshotContent !== 'string' || input.snapshotContent.length > MAX_BYTES || new TextEncoder().encode(input.snapshotContent).byteLength > MAX_BYTES || input.snapshotContent !== canonicalSnapshotContent(snapshot)) fail('Private linkage normalized snapshot content does not match the snapshot.');
  const capturedAt = capture(input.capturedAt);
  if (capturedAt !== snapshot.capturedAt) fail('Private linkage capture timestamp does not match the snapshot.');
  if (![EXACT, OBSERVATION].includes(input.identityKind)) fail('Unsupported private linkage identity kind.');
  if (!Array.isArray(input.links) || input.links.length > MAX_ROWS || input.links.length !== snapshot.rows.length) fail('Private linkage must cover every snapshot row exactly once (at most 10,000 rows).');
  const rows = new Map(snapshot.rows.map((row) => [row.id, row]));
  if (rows.size !== snapshot.rows.length) fail('Snapshot contains duplicate IDs.');
  const links = new Map();
  const positions = new Set();
  for (const entry of input.links) {
    if (!record(entry) || Object.keys(entry).some((key) => !FIELDS.has(key))) fail('Unsupported private linkage row fields.');
    const normalizedId = text(entry.normalizedId, 128, true);
    if (!rows.has(normalizedId) || links.has(normalizedId)) fail('Private linkage contains duplicate or unknown normalized IDs.');
    if (!Number.isInteger(entry.sourceRow) || entry.sourceRow < 1 || entry.sourceRow > snapshot.rows.length || positions.has(entry.sourceRow)) fail('Private linkage contains invalid or duplicate source row positions.');
    positions.add(entry.sourceRow);
    if (entry.identityKind !== undefined && entry.identityKind !== input.identityKind) fail('Private linkage identity kinds do not match.');
    const sourceLoanId = text(entry.sourceLoanId, 128);
    if (entry.sourceBorrowerName !== undefined && (typeof entry.sourceBorrowerName !== 'string' || entry.sourceBorrowerName.length > 512)) fail('Invalid private borrower name field.');
    if (entry.numericEvidence !== undefined && (typeof entry.numericEvidence !== 'string' || entry.numericEvidence.length > 1024)) fail('Invalid private evidence text field.');
    const sourceBorrowerName = entry.sourceBorrowerName ?? null;
    if (input.identityKind === EXACT && (sourceLoanId !== normalizedId || normalizedId.startsWith('observation:'))) fail('Source loan ID must match the exact normalized ID, never an observation position.');
    if (input.identityKind === OBSERVATION && (entry.identityKind !== OBSERVATION || entry.sourceLoanId !== null || entry.sourceBorrowerName !== undefined || entry.numericEvidence !== undefined || !/^observation:[a-f0-9]{24}:[1-9]\d*$/.test(normalizedId) || Number(normalizedId.split(':')[2]) !== entry.sourceRow)) fail('Observation positions are not authoritative borrower or loan identities.');
    if (!['OPEN', 'CLOSED', 'Open', 'Closed'].includes(entry.sourceList) || entry.sourceList.toUpperCase() !== rows.get(normalizedId).status) fail('Private linkage source list does not match the snapshot.');
    if (entry.sourceStatus != null && !['Active', 'Closed', 'NPA'].includes(entry.sourceStatus)) fail('Unsupported private source status.');
    const row = rows.get(normalizedId);
    if (input.identityKind === EXACT) {
      const expectedNpa = entry.sourceStatus === 'NPA' ? true : entry.sourceStatus === 'Closed' ? false : null;
      if (!['Active', 'Closed', 'NPA'].includes(entry.sourceStatus) || (row.outcome?.npa ?? null) !== expectedNpa || row.outcome?.observedAt !== capturedAt.slice(0, 10)) fail('Historical status and observation date do not match the snapshot.');
    } else if (entry.sourceStatus != null || entry.sourceDaysPastDue != null) fail('Observation captures do not supply historical status or DPD evidence.');
    const link = { normalizedId, sourceLoanId, sourceBorrowerName, sourceRow: entry.sourceRow, sourceList: entry.sourceList, sourceStatus: entry.sourceStatus ?? null, numericEvidence: entry.numericEvidence ?? null, identityKind: input.identityKind, capturedAt };
    for (const key of NUMBERS) {
      const value = entry[key];
      if (value != null && (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e12)) fail('Private linkage numeric evidence must be finite and bounded.');
      link[key] = value ?? null;
    }
    for (const [source, normalized] of [['sourceOutstanding', 'outstanding'], ['sourcePrincipalReceived', 'principalReceived'], ['sourceDaysPastDue', 'daysPastDue']]) {
      const value = link[source];
      const expected = input.identityKind === EXACT && value === 0 ? null : value;
      if (expected !== (row[normalized] ?? null)) fail('Private repayment evidence does not match the snapshot values.');
    }
    links.set(normalizedId, Object.freeze(link));
  }
  return links;
}

export function filterPrivateLinks(rows, links, filters) {
  const needle = (filters.search || '').toLocaleLowerCase();
  return rows.flatMap((row) => {
    const link = links.get(row.id);
    if (!link || (filters.npa && link.sourceStatus !== 'NPA') || (filters.dpd && !(link.sourceDaysPastDue > 0)) || (filters.outstanding && !(link.sourceOutstanding > 0))) return [];
    if (needle && ![link.normalizedId, link.sourceLoanId, link.sourceBorrowerName].some((value) => value?.toLocaleLowerCase().includes(needle))) return [];
    return [link];
  });
}

/** Owns private data separately from snapshot/report state, including pending file reads. */
export function createPrivateLedgerSession(getSnapshot) {
  let links = new Map();
  let attachedSnapshot = null;
  let generation = 0;
  const cancel = () => { generation++; };
  const clear = () => { cancel(); links = new Map(); attachedSnapshot = null; };
  const replace = (inputText) => {
    cancel();
    const snapshot = getSnapshot();
    const next = parsePrivateCrosswalk(inputText, snapshot);
    links = next;
    attachedSnapshot = snapshot;
    return links.size;
  };
  return {
    clear, replace, cancel,
    entries() { return attachedSnapshot === getSnapshot() ? links : new Map(); },
    async load(file) {
      const token = ++generation;
      const snapshot = getSnapshot();
      if (!file || !Number.isFinite(file.size) || file.size < 1 || file.size > MAX_PRIVATE_IDENTITY_BYTES) fail('Choose one private JSON linkage file no larger than 10 MiB.');
      let inputText;
      try { inputText = await file.text(); }
      catch {
        if (token !== generation || snapshot !== getSnapshot()) return false;
        fail('The private file could not be read. Existing linkage is unchanged.');
      }
      if (token !== generation || snapshot !== getSnapshot()) return false;
      const next = parsePrivateCrosswalk(inputText, snapshot);
      links = next;
      attachedSnapshot = snapshot;
      return true;
    },
  };
}

export function createPrivateLedger({ state, render }) {
  const session = createPrivateLedgerSession(() => state.snapshot);
  const filters = { search: '', npa: false, dpd: false, outstanding: false, page: 1 };
  let message = '';
  let error = false;
  let viewGeneration = 0;
  function clear() {
    session.clear();
    Object.assign(filters, { search: '', npa: false, dpd: false, outstanding: false, page: 1 });
    message = ''; error = false; viewGeneration++;
  }
  function cancel() {
    session.cancel();
    viewGeneration++;
  }
  function replace(inputText) {
    cancel();
    const count = session.replace(inputText);
    Object.assign(filters, { search: '', npa: false, dpd: false, outstanding: false, page: 1 });
    message = `Matched ${count} private rows locally. No identities were added to analytics or exports.`;
    error = false;
    return count;
  }
  function view() {
    cancel();
    const p = panel('Private identifiable repayment ledger', 'Optional local identity crosswalk. Names and source loan IDs remain in memory only and are excluded from snapshot, report and chart exports.');
    p.id = 'private-ledger';
    p.append(notice('Use the identity file produced for this exact snapshot and capture timestamp. Names are source-supplied, may be placeholders, and are not independently verified. November observation IDs are NOT authoritative borrower or loan identities. No cross-date borrower matching is performed.', true));
    const label = el('label', '', 'Import matching private identity crosswalk (up to 10 MiB)');
    const file = el('input'); file.type = 'file'; file.accept = '.json,application/json'; file.id = 'private-ledger-file';
    file.setAttribute('aria-describedby', 'private-ledger-status'); label.append(file);
    const status = el('p', error ? 'is-error' : 'muted', message || 'No private file selected. Snapshot imports and charts are unchanged.');
    status.id = 'private-ledger-status'; status.setAttribute('role', 'status');
    const cancelImport = () => {
      cancel();
      message = 'Private import cancelled. Existing linkage is unchanged.';
      error = false;
      render();
    };
    file.addEventListener('cancel', cancelImport);
    file.addEventListener('change', async () => {
      const selected = file.files?.[0];
      if (!selected) { cancelImport(); return; }
      const generation = viewGeneration;
      file.disabled = true;
      try {
        if (await session.load(selected) && generation === viewGeneration) {
          message = `Matched ${session.entries().size} private rows locally. No identities were added to analytics or exports.`;
          error = false; filters.page = 1;
          render();
        }
      } catch (failure) {
        if (generation === viewGeneration) {
          message = failure.message || 'Private linkage could not be imported. Existing linkage is unchanged.';
          error = true;
          status.textContent = `${message} Existing linkage is unchanged.`;
          status.className = 'is-error';
        }
      } finally { file.value = ''; file.disabled = false; }
    });
    const cancelButton = button('Cancel private import', cancelImport);
    cancelButton.id = 'private-ledger-cancel';
    const clearButton = button('Clear private identities', () => { clear(); render(); });
    clearButton.id = 'private-ledger-clear';
    p.append(append(el('div', 'toolbar'), label, cancelButton, clearButton), status);
    const form = el('form', 'toolbar'); form.setAttribute('aria-label', 'Filter private ledger');
    const searchLabel = el('label', '', 'Find source borrower or exact loan ID');
    const search = el('input'); search.type = 'search'; search.id = 'private-ledger-search'; search.value = filters.search;
    searchLabel.append(search); form.append(searchLabel);
    const controls = [];
    for (const [key, title] of [['npa', 'Source NPA status only'], ['dpd', 'Positive historical DPD only'], ['outstanding', 'Positive source outstanding only']]) {
      const wrapper = el('label', '', title);
      const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.id = `private-ledger-${key}`; checkbox.checked = filters[key];
      checkbox.addEventListener('change', () => { filters[key] = checkbox.checked; filters.search = search.value.trim(); filters.page = 1; render(); document.getElementById(checkbox.id)?.focus(); });
      wrapper.prepend(checkbox); form.append(wrapper); controls.push([key, checkbox]);
    }
    const apply = el('button', 'button', 'Search private ledger'); apply.type = 'submit'; form.append(apply);
    form.addEventListener('submit', (event) => { event.preventDefault(); filters.search = search.value.trim(); for (const [key, control] of controls) filters[key] = control.checked; filters.page = 1; render(); document.getElementById('private-ledger-search')?.focus(); });
    form.append(button('Reset private filters', () => { Object.assign(filters, { search: '', npa: false, dpd: false, outstanding: false, page: 1 }); render(); }));
    p.append(form, notice('These independent filters intersect and affect only this private table. Source NPA means explicit historical source status NPA, not positive outstanding, a reported NPA amount or list membership. None of source NPA, positive historical DPD or outstanding alone proves present default or nonpayment. Source amounts below are cumulative capture-date evidence, not dated investor payments; zeros may be generator defaults, not proof of repayment.', true));
    const links = session.entries();
    if (!links.size) { p.append(notice('Import the matching private identity file to view source borrower names and repayment evidence.', true)); return p; }
    const filtered = filterPrivateLinks(state.rows, links, filters);
    const pager = pagination(filters, filtered.length, 'page', render);
    const count = el('p', 'muted', `${filtered.length} matching private rows within ${state.rows.length} portfolio-filtered rows. Evidence is as of the source capture, not today.`); count.id = 'private-ledger-results'; p.append(count);
    const rows = filtered.slice((filters.page - 1) * 25, filters.page * 25).map((link) => [
      link.normalizedId, link.sourceBorrowerName, link.sourceLoanId,
      link.identityKind === OBSERVATION ? 'Observation position only — NOT authoritative borrower or loan identity' : 'Exact source loan ID; source identity not independently verified',
      link.capturedAt, link.sourceRow, link.sourceList, link.sourceStatus, link.sourceDaysPastDue, link.sourceOutstanding, link.sourcePrincipalReceived, link.sourceReportedNpaAmount, link.sourceReportedNpaRecovered,
      link.numericEvidence || 'Source-reported capture values only; no dated payment ledger supplied.',
    ]);
    p.append(table(['Normalized ID', 'Source borrower name', 'Source loan ID', 'Identity qualification', 'Evidence captured at', 'Source row', 'Source list', 'Source status (historical)', 'Source DPD (historical)', 'Source outstanding', 'Source principal received', 'Source NPA amount', 'Source NPA recovered', 'Evidence limitations'], rows, 'Private source repayment reconciliation'), pager);
    return p;
  }
  return { view, clear, cancel, replace };
}
