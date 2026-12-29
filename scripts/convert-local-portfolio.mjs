#!/usr/bin/env node
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { canonicalSnapshotContent } from '../src/imports.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BYTES = 5 * 1024 * 1024;
// The private envelope contains both escaped canonical snapshot content and links.
export const MAX_PRIVATE_IDENTITY_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 10_000;
const fail = (message) => { throw new Error(message); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const money = (value, historical = false) => {
  if (value == null || (historical && value === 0)) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e12) fail('Invalid numeric source field.');
  return value;
};
const day = (value) => {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) fail('Invalid source date.');
  return value;
};
const timestamp = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value))) fail('Missing or invalid source capture timestamp.');
  day(value.slice(0, 10));
  return value;
};
function rowsOf(input, version) {
  if (!record(input) || input.schemaVersion !== version || !Array.isArray(input.rows) || input.rows.length > MAX_ROWS) fail('Unsupported or oversized source snapshot.');
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_BYTES) fail('Source snapshot exceeds 5 MiB.');
  return input.rows;
}
function ageBand(value) {
  if (value == null || value === 0) return 'unknown';
  if (!Number.isInteger(value) || value < 1 || value > 120) return 'unknown';
  return value < 18 ? 'under-18' : value < 25 ? '18-24' : value < 35 ? '25-34' : value < 45 ? '35-44' : value < 55 ? '45-54' : value < 65 ? '55-64' : '65+';
}
const COMMON_LIMITATIONS = [
  'Snapshots are separate populations: never join, reconcile or add their totals across capture dates.',
  'No dated investor transaction ledger is supplied. Cashflows, XIRR, APR, closure events and current NPA are not inferred.',
  'OPEN means source list membership, not delinquency or default. Outstanding principal is not the same as overdue principal.',
  'Unknown values remain unknown. Unsupported fields, forecasts, identifiers derived from people and arbitrary metadata are excluded from analytics.',
  'Private identity links are separate from analytics. Neither artifact is suitable for publication; original exports remain unchanged.',
];
function finish(rows, links, metadata, limitations) {
  const snapshot = { schema: 'ldc-analysis/v1', source: metadata.label, scope: metadata.scope, capturedAt: metadata.capturedAt, complete: false, loans: rows };
  // Validate the actual import contract without replacing sparse unknowns with defaults.
  const snapshotContent = canonicalSnapshotContent(snapshot);
  const counts = {
    records: rows.length,
    open: rows.filter((row) => row.status === 'OPEN').length,
    closed: rows.filter((row) => row.status === 'CLOSED').length,
    historicalNpa: rows.filter((row) => row.outcome?.npa === true).length,
    unknownNpa: rows.filter((row) => row.outcome?.npa == null).length,
  };
  return {
    snapshot,
    identity: { schema: 'ldc-private-ledger-links/v1', capturedAt: metadata.capturedAt, identityKind: metadata.identityKind, snapshotContent, links },
    provenance: { schema: 'ldc-local-conversion/v1', ...metadata, counts, limitations: [...COMMON_LIMITATIONS, ...limitations] },
  };
}

export function convertCurrent(input, summary) {
  const sourceRows = rowsOf(input, 1);
  if (!record(summary) || summary.schemaVersion !== 1 || !record(input.source) || !record(summary.source)) fail('Matching capture summary required.');
  const first = timestamp(input.source.firstCapturedAt);
  const last = timestamp(input.source.lastCapturedAt);
  if (first > last || input.source.kind !== 'offline-private-export' || ['kind', 'firstCapturedAt', 'lastCapturedAt'].some((key) => input.source[key] !== summary.source[key]) || input.scope !== 'captured-investment-type-only' || summary.scope !== input.scope) fail('Capture source mismatch.');
  if (summary.complete !== true || summary.expected !== sourceRows.length || summary.capturedUnique !== sourceRows.length || summary.missing !== 0 || ['duplicateRows', 'duplicatePages', 'conflictingRows', 'positionConflicts'].some((key) => summary[key] !== 0)) fail('Capture coverage mismatch.');
  const counts = { OPEN: 0, CLOSED: 0 };
  const namespace = digest(input).slice(0, 24);
  const links = [];
  const rows = sourceRows.map((row, index) => {
    if (!record(row) || !Object.hasOwn(counts, row.list)) fail('Unsupported current list membership.');
    counts[row.list] += 1;
    // These are observation positions, never authoritative loan/borrower IDs.
    const id = `observation:${namespace}:${index + 1}`;
    const normalized = { id, status: row.list, attributes: {} };
    for (const [target, source] of Object.entries({ amount: 'amount', outstanding: 'pos', principalReceived: 'principalReceived', interestReceived: 'interest', fees: 'fee', netReceived: 'netReceived', tenureMonths: 'tenure' })) normalized[target] = money(row[source]);
    normalized.netEarned = row.list === 'CLOSED' ? money(row.netEarned) : null;
    normalized.disbursementDate = day(row.disbursementDate);
    if (row.repay != null && !['DAILY', 'MONTHLY'].includes(row.repay)) fail('Unsupported current repayment category.');
    normalized.attributes.repaymentFrequency = row.repay?.toLowerCase() ?? null;
    links.push({ normalizedId: id, sourceRow: index + 1, sourceLoanId: null, identityKind: 'snapshot-local-observation-not-loan-identity', sourceList: row.list, sourceOutstanding: money(row.pos), sourcePrincipalReceived: money(row.principalReceived), sourceReportedNpaAmount: money(row.npaAmount), sourceReportedNpaRecovered: money(row.npaRecovered) });
    return normalized;
  });
  for (const [list, key] of [['OPEN', 'open'], ['CLOSED', 'closed']]) {
    const coverage = summary.coverage?.[key];
    if (!record(coverage) || coverage.expected !== counts[list] || coverage.capturedUnique !== counts[list] || coverage.missing !== 0) fail('Capture list coverage mismatch.');
  }
  return finish(rows, links, {
    label: 'November list capture; snapshot-local observation IDs; identity unverified',
    scope: 'captured-investment-type-only; not entire portfolio',
    capturedAt: last, firstCapturedAt: first, sourceFingerprint: digest(input),
    identityKind: 'snapshot-local-observation-not-loan-identity',
    sourceDeclaredComplete: true, sourceIdentityVerified: summary.identityVerified === true,
  }, [
    'Source asserts complete pagination only for its captured investment type. Account identity and whole-portfolio completeness are not established.',
    'No stable loan IDs survive. Observation IDs depend on this snapshot content and original row position; they must never be matched to historical borrowers.',
    'NPA amounts are retained only as source-reported private ledger values, not converted into current NPA outcomes.',
    'Expected returns, annualized/absolute returns, fee components, dates other than disbursement and principalDue are omitted; fee components are not added to total fees.',
    'No demographics, APR, DPD, closure dates or actual cashflows are supplied; open-loan netEarned is not inferred.',
  ]);
}

export function convertHistory(input, meta) {
  const sourceRows = rowsOf(input, 3);
  if (!record(meta) || meta.schemaVersion !== 3 || !Array.isArray(input.columns) || input.columns.length > 128 || new Set(input.columns).size !== input.columns.length || input.columns.some((column) => typeof column !== 'string')) fail('Unsupported historical column schema.');
  const capturedAt = timestamp(input.generatedAt);
  const asOf = day(input.asOf);
  if (!asOf || capturedAt.slice(0, 10) !== asOf || meta.generatedAt !== capturedAt || meta.asOf !== asOf || meta.counts?.loans !== sourceRows.length || !record(meta.dictionaries)) fail('Historical source metadata mismatch.');
  if (!Array.isArray(meta.columns) || meta.columns.length !== input.columns.length || meta.columns.some((column, index) => column?.key !== input.columns[index])) fail('Historical column metadata mismatch.');
  for (const key of ['id', 'listType', 'status']) if (!input.columns.includes(key)) fail('Required historical columns missing.');
  const dictionary = (key, value) => {
    const entries = meta.dictionaries[key];
    if (!Array.isArray(entries) || entries.length > 64 || entries.some((entry) => typeof entry !== 'string' || entry.length > 64)) fail('Unsupported categorical dictionary.');
    if (value == null) return null;
    if (!Number.isInteger(value) || value < 0 || value >= entries.length) fail('Invalid categorical source code.');
    return entries[value];
  };
  const links = [];
  const rows = sourceRows.map((values, index) => {
    if (!Array.isArray(values) || values.length !== input.columns.length) fail('Historical row width mismatch.');
    const row = Object.fromEntries(input.columns.map((key, position) => [key, values[position]]));
    const list = dictionary('listType', row.listType);
    if (!['Open', 'Closed'].includes(list)) fail('Unsupported historical list membership.');
    const sourceStatus = dictionary('status', row.status);
    if (!['Active', 'Closed', 'NPA'].includes(sourceStatus)) fail('Unsupported historical status category.');
    const gender = dictionary('gender', row.gender);
    const genders = { Male: 'male', Female: 'female', Other: 'other', Unknown: 'unknown' };
    const normalized = { id: row.id, status: list.toUpperCase(), attributes: {}, demographics: { ageBand: ageBand(row.age), gender: genders[gender] ?? 'unknown' } };
    for (const [target, source] of Object.entries({ amount: 'amount', outstanding: 'pos', principalReceived: 'principalRec', interestReceived: 'interestRec', fees: 'fee' })) normalized[target] = money(row[source], true);
    normalized.disbursementDate = day(row.disb);
    normalized.tenureMonths = row.tenure == null || row.tenure <= 1 ? null : money(row.tenure, true);
    normalized.daysPastDue = row.dpd == null || row.dpd === 0 ? null : money(row.dpd, true);
    normalized.attributes.creditScore = money(row.bureau, true);
    normalized.attributes.riskScore = money(row.score, true);
    // The source generator defaulted unknown statuses to Active; those are not proven non-NPA observations.
    normalized.outcome = { npa: sourceStatus === 'NPA' ? true : sourceStatus === 'Closed' ? false : null, observedAt: asOf, source: 'Historical source status as of capture; not current NPA' };
    links.push({ normalizedId: row.id, sourceLoanId: row.id, sourceRow: index + 1, ...(typeof row.name === 'string' && row.name.length <= 512 ? { sourceBorrowerName: row.name } : {}), sourceList: list, sourceStatus, sourceOutstanding: money(row.pos), sourcePrincipalReceived: money(row.principalRec), sourceDaysPastDue: money(row.dpd), sourceReportedNpaAmount: money(row.npaAmount), numericEvidence: 'Source zero values may be generator defaults; not proof of repayment or absence of delinquency.' });
    return normalized;
  });
  const result = finish(rows, links, {
    label: 'Historical columnar export; dated source NPA; zero defaults omitted',
    scope: 'historical manual-lending snapshot; not current portfolio',
    capturedAt, observedAt: asOf, sourceFingerprint: digest(input), identityKind: 'exact-source-loan-id',
    sourceDeclaredComplete: false,
  }, [
    'Exact supplied loan IDs are preserved privately. The identity crosswalk retains source row, exact loan ID, supplied borrower name and allowlisted source repayment evidence; proxy borrower keys are excluded. Names may include generator placeholders and are not independently verified borrower identity.',
    'OPEN/CLOSED comes exclusively from listType, independently of source status. Historical NPA comes from the dated source status dictionary, never from outstanding balance or OPEN membership.',
    'Source Active may represent a generator default: its NPA outcome remains unknown. Source Closed is historical non-NPA status, not proof of repayment completion.',
    'Historical zero numeric values may be generator defaults and are omitted. Tenure of one month is also ambiguous and omitted. Positive DPD is historical source DPD; missing/zero DPD is unknown, not performing.',
    'Net profit, net receipts, APR, closure/NPA dates, profession, grade, income bands, inferred geography, monthly repayment defaults and all model/scenario/XIRR fields are omitted because their semantics or original observation cannot be established.',
    'Positive age is reduced to a coarse age band; gender is decoded through the companion dictionary. Missing/zero age and unknown gender remain unknown.',
    'Historical NPA amounts in the private linkage file remain source-reported amounts, not current losses or overdue balances. Private numeric evidence preserves source zeros with an explicit generator-default caveat; analytics treats those ambiguous zeros as unknown.',
  ]);
  if (meta.counts.active !== result.provenance.counts.open || meta.counts.closed !== result.provenance.counts.closed || meta.counts.npa !== result.provenance.counts.historicalNpa) fail('Historical category counts mismatch.');
  return result;
}

export function readBoundedJson(filename) {
  const initial = fs.lstatSync(filename);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.size > MAX_BYTES) fail('Input must be a regular JSON file no larger than 5 MiB.');
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.dev !== initial.dev || info.ino !== initial.ino || info.size > MAX_BYTES) fail('Input changed while opening.');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > MAX_BYTES) fail('Input exceeds 5 MiB.');
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))); }
    catch { fail('Input must be valid UTF-8 JSON.'); }
  } finally { fs.closeSync(fd); }
}
function privateDirectory() {
  const root = fs.realpathSync(ROOT);
  let directory = root;
  for (const part of ['.runtime', 'imports']) {
    directory = path.join(directory, part);
    try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) fail('Unsafe private output directory.');
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
  }
  return directory;
}
export function convertFiles({ format, input, companion, output }) {
  if (!['current', 'history'].includes(format) || ![input, companion, output].every((value) => typeof value === 'string' && path.isAbsolute(value))) fail('Explicit absolute input, companion and output paths are required.');
  const destination = path.resolve(output);
  const expected = path.resolve(ROOT, '.runtime', 'imports');
  const key = (value) => process.platform === 'win32' ? value.toLowerCase() : value;
  if (key(path.dirname(destination)) !== key(expected) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/.test(path.basename(destination))) fail('Output must be a new generation directory directly under .runtime/imports (letters, digits, underscores and hyphens only).');
  const result = (format === 'current' ? convertCurrent : convertHistory)(readBoundedJson(input), readBoundedJson(companion));
  result.provenance.inputs = { snapshot: path.resolve(input), companion: path.resolve(companion) };
  result.provenance.convertedAt = new Date().toISOString();
  const directory = privateDirectory();
  const target = path.join(directory, path.basename(destination));
  const artifacts = [['snapshot.json', result.snapshot], ['identity.json', result.identity], ['provenance.json', result.provenance]].map(([filename, value]) => {
    const text = JSON.stringify(value);
    const identity = filename === 'identity.json';
    if (Buffer.byteLength(text) > (identity ? MAX_PRIVATE_IDENTITY_BYTES : MAX_BYTES)) fail(identity ? 'Private identity envelope must be no larger than 10 MiB.' : 'Snapshot and provenance artifacts must be no larger than 5 MiB.');
    return [filename, text];
  });
  const requireAbsent = () => {
    try { fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    fail('Output generation already exists; choose a new generation name.');
  };
  const lock = `${target}.lock`;
  fs.mkdirSync(lock, { mode: 0o700 });
  let staged;
  try {
    requireAbsent();
    staged = fs.mkdtempSync(path.join(directory, '.conversion-'));
    if (process.platform !== 'win32') fs.chmodSync(staged, 0o700);
    for (const [filename, text] of artifacts) fs.writeFileSync(path.join(staged, filename), text, { mode: 0o600, flag: 'wx' });
    requireAbsent();
    // The only publication point: no reader can observe a partly written generation.
    // Published directories are never modified or reused by this converter.
    fs.renameSync(staged, target);
    staged = undefined;
  } finally {
    if (staged) fs.rmSync(staged, { recursive: true, force: true });
    fs.rmdirSync(lock);
  }
  // Receipt never includes source IDs, names, financial values or source paths.
  const generation = path.basename(target);
  return { generation, output: `${generation}/snapshot.json`, identity: `${generation}/identity.json`, provenance: `${generation}/provenance.json`, counts: result.provenance.counts };
}
function argumentsFor(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    if (!['--format', '--input', '--companion', '--output'].includes(key) || !argv[index + 1] || Object.hasOwn(options, key.slice(2))) fail('Invalid arguments.');
    options[key.slice(2)] = argv[index + 1];
  }
  return options;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(`${JSON.stringify(convertFiles(argumentsFor(process.argv.slice(2))))}\n`); }
  catch { process.stderr.write('Local conversion failed; inspect source compatibility and private output permissions. No source data was logged.\n'); process.exitCode = 1; }
}
