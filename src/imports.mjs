const MAX_TEXT = 5 * 1024 * 1024;
const MAX_ROWS = 10_000;
const MAX_FLOWS = 1_000;
const MAX_TOTAL_FLOWS = 100_000;
const MAX_MONEY = 1_000_000_000_000;
const NUMBER_FIELDS = Object.freeze({
  amount: [0, MAX_MONEY],
  outstanding: [0, MAX_MONEY],
  principalReceived: [0, MAX_MONEY],
  interestReceived: [-MAX_MONEY, MAX_MONEY],
  fees: [-MAX_MONEY, MAX_MONEY],
  netReceived: [-MAX_MONEY, MAX_MONEY],
  netEarned: [-MAX_MONEY, MAX_MONEY],
  tenureMonths: [0, 1_200],
  apr: [0, 1_000],
  daysPastDue: [0, 36_600],
});
// Only financial/risk dimensions survive. No arbitrary keys or nested objects.
const ATTRIBUTE_NUMBERS = Object.freeze({
  creditScore: [0, 1_000],
  debtToIncome: [0, 1_000],
  loanToValue: [0, 1_000],
  interestRate: [0, 1_000],
  riskScore: [0, 1_000],
  collateralValue: [0, MAX_MONEY],
  provision: [0, MAX_MONEY],
  recoveredAmount: [0, MAX_MONEY],
  defaultProbability: [0, 1],
  lossGivenDefault: [0, 1],
});
const ATTRIBUTE_CATEGORIES = Object.freeze({
  riskGrade: /^[A-Z][0-9+-]{0,3}$/i,
  creditGrade: /^[A-Z][0-9+-]{0,3}$/i,
  riskBand: /^(?:low|medium|high|very low|very high|unrated|[A-E])$/i,
  currency: /^[A-Z]{3}$/,
  repaymentFrequency: /^(?:daily|weekly|fortnightly|monthly|quarterly|semiannual|annual|bullet)$/i,
  interestType: /^(?:fixed|floating|variable)$/i,
  securityType: /^(?:secured|unsecured|partially secured)$/i,
});
// Context is descriptive only: never infer these categories from identifiers.
const DEMOGRAPHIC_CATEGORIES = Object.freeze({
  ageBand: ['under-18', '18-24', '25-34', '35-44', '45-54', '55-64', '65+', 'unknown'],
  incomeBand: ['low', 'middle', 'high', 'unknown'],
  gender: ['female', 'male', 'non-binary', 'other', 'unknown'],
  borrowerType: ['individual', 'business', 'other', 'unknown'],
  region: ['north', 'south', 'east', 'west', 'central', 'northeast', 'other', 'unknown'],
});
const LOAN_FIELDS = new Set([
  'id', 'status', ...Object.keys(NUMBER_FIELDS), 'disbursementDate',
  'closureDate', 'cashflows', 'attributes', 'demographics', 'outcome',
]);

function fail(message) {
  throw new Error(message);
}

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object.`);
  }
  return value;
}

function label(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 120 || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(`${field} must be a nonempty label of at most 120 characters.`);
  }
  return value.trim();
}

function numeric(value, field, bounds, integer = false) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < bounds[0] || value > bounds[1] || (integer && !Number.isInteger(value))) {
    fail(`${field} must be a finite ${integer ? 'integer' : 'number'} in the supported range, or null.`);
  }
  return value;
}

function dateOnly(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(`${field} must be a valid YYYY-MM-DD date or null.`);
  const year = Number(value.slice(0, 4));
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (year < 1900 || year > 2200 || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    fail(`${field} must be a real calendar date between 1900 and 2200.`);
  }
  return value;
}

function captureDate(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('capturedAt must be an ISO date or timestamp, or null.');
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return dateOnly(value, 'capturedAt');
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(value)) {
    fail('capturedAt must be an ISO timestamp with an explicit timezone.');
  }
  dateOnly(value.slice(0, 10), 'capturedAt');
  if (/[+-]14:(?!00)/.test(value) || !Number.isFinite(Date.parse(value))) fail('capturedAt must be a valid ISO timestamp.');
  return new Date(value).toISOString();
}

function attributes(value, state) {
  if (value === undefined || value === null) return {};
  object(value, 'Loan attributes');
  const entries = Object.entries(value);
  if (entries.length > 64) fail('A loan may contain at most 64 attributes.');
  const result = {};
  for (const [key, item] of entries) {
    if (Object.hasOwn(ATTRIBUTE_NUMBERS, key)) {
      result[key] = numeric(item, `Attribute ${key}`, ATTRIBUTE_NUMBERS[key]);
    } else if (Object.hasOwn(ATTRIBUTE_CATEGORIES, key)) {
      if (item === null) result[key] = null;
      else if (typeof item === 'string' && item.length <= 32 && ATTRIBUTE_CATEGORIES[key].test(item)) result[key] = item;
      else fail(`Attribute ${key} must be a supported financial category, or null.`);
    } else {
      state.removed = true;
    }
  }
  return result;
}

function demographics(value, state) {
  if (value === undefined || value === null) return undefined;
  object(value, 'Loan demographics');
  const entries = Object.entries(value);
  if (entries.length > 32) fail('A loan may contain at most 32 demographic fields.');
  const result = {};
  for (const [key, item] of entries) {
    if (!Object.hasOwn(DEMOGRAPHIC_CATEGORIES, key)) {
      state.removed = true;
    } else if (item === null || DEMOGRAPHIC_CATEGORIES[key].includes(item)) {
      result[key] = item;
    } else {
      fail(`Demographic ${key} must be a supported coarse category, or null.`);
    }
  }
  return result;
}

function outcome(value, state) {
  if (value === undefined || value === null) return undefined;
  object(value, 'Loan outcome');
  if (Object.keys(value).length > 16) fail('A loan may contain at most 16 outcome fields.');
  // Forecasts, model output and proxies are not observations, even with a date.
  if ((Object.hasOwn(value, 'predicted') && value.predicted !== false) ||
      (Object.hasOwn(value, 'forecast') && value.forecast !== false) ||
      (Object.hasOwn(value, 'actual') && value.actual !== true) ||
      (Object.hasOwn(value, 'observed') && value.observed !== true) ||
      (Object.hasOwn(value, 'type') && !['ACTUAL', 'OBSERVED'].includes(value.type)) ||
      (typeof value.source === 'string' && /\b(?:predicted|prediction|forecast|model|proxy)\b/i.test(value.source))) {
    state.excludedOutcomes = true;
    return undefined;
  }
  if (value.npa !== null && typeof value.npa !== 'boolean') fail('Outcome npa must be an observed boolean or null.');
  const observedAt = dateOnly(value.observedAt, 'Outcome observedAt');
  if (observedAt === null || value.source === undefined) fail('An outcome needs observedAt and source metadata.');
  const source = label(value.source, undefined, 'Outcome source');
  if (Object.keys(value).some((key) => !['npa', 'observedAt', 'source', 'predicted', 'forecast', 'actual', 'observed', 'type'].includes(key))) state.removed = true;
  return { npa: value.npa, observedAt, source };
}

function loan(value, index, state) {
  object(value, `Loan ${index + 1}`);
  if (Object.keys(value).length > 128) fail('A loan may contain at most 128 fields.');
  if (typeof value.id !== 'string' || value.id.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value.id)) {
    fail(`Loan ${index + 1} needs an opaque loan ID of at most 128 letters, digits, dots, underscores, colons or hyphens.`);
  }
  if (state.ids.has(value.id)) fail('Duplicate loan IDs are not allowed within a snapshot. Import snapshots separately.');
  state.ids.add(value.id);
  if (value.status !== 'OPEN' && value.status !== 'CLOSED') fail(`Loan ${index + 1} status must be OPEN or CLOSED.`);
  const result = { id: value.id, status: value.status };
  for (const [field, bounds] of Object.entries(NUMBER_FIELDS)) {
    result[field] = numeric(value[field], field, bounds, field === 'daysPastDue');
  }
  result.disbursementDate = dateOnly(value.disbursementDate, 'disbursementDate');
  result.closureDate = dateOnly(value.closureDate, 'closureDate');
  if (result.disbursementDate && result.closureDate && result.closureDate < result.disbursementDate) {
    fail(`Loan ${index + 1} closureDate cannot precede disbursementDate.`);
  }
  if (value.cashflows !== undefined && value.cashflows !== null && !Array.isArray(value.cashflows)) fail('cashflows must be an array.');
  const flows = value.cashflows ?? [];
  if (flows.length > MAX_FLOWS) fail('A loan may contain at most 1,000 actual cashflows.');
  state.totalFlows += flows.length;
  if (state.totalFlows > MAX_TOTAL_FLOWS) fail('A snapshot may contain at most 100,000 actual cashflows.');
  result.cashflows = flows.map((flow) => {
    object(flow, 'Cashflow');
    if (Object.keys(flow).length > 16) fail('A cashflow may contain at most 16 fields.');
    // Forecast-like entries cannot silently become actual investor cashflows.
    if ((Object.hasOwn(flow, 'actual') && flow.actual !== true) ||
        (Object.hasOwn(flow, 'forecast') && flow.forecast !== false) ||
        (Object.hasOwn(flow, 'type') && flow.type !== 'ACTUAL')) {
      fail('cashflows must contain only actual dated investor cashflows, not forecasts.');
    }
    const date = dateOnly(flow.date, 'Cashflow date');
    const amount = numeric(flow.amount, 'Cashflow amount', [-MAX_MONEY, MAX_MONEY]);
    if (date === null || amount === null) fail('Each actual cashflow needs a date and signed amount.');
    if (Object.keys(flow).some((key) => !['date', 'amount', 'actual', 'forecast', 'type'].includes(key))) state.removed = true;
    return { date, amount };
  });
  result.attributes = attributes(value.attributes, state);
  const context = demographics(value.demographics, state);
  const observation = outcome(value.outcome, state);
  if (context !== undefined) result.demographics = context;
  if (observation !== undefined) result.outcome = observation;
  if (Object.keys(value).some((key) => !LOAN_FIELDS.has(key))) state.removed = true;
  return result;
}

function reconciliation(value, rowCount) {
  object(value, 'Reconciliation');
  const fields = ['sourceCount', 'inputCount', 'uniqueCount', 'duplicateCount', 'sources'];
  if (Object.keys(value).some((key) => !fields.includes(key)) || !Array.isArray(value.sources) || value.sources.length < 1 || value.sources.length > 100 || value.sourceCount !== value.sources.length) fail('Invalid reconciliation sources.');
  const count = (item) => Number.isInteger(item) && item >= 0 && item <= MAX_ROWS;
  if (![value.inputCount, value.uniqueCount, value.duplicateCount].every(count) || value.uniqueCount !== rowCount || value.inputCount !== value.uniqueCount + value.duplicateCount) fail('Invalid reconciliation counts.');
  const sources = value.sources.map((entry) => {
    object(entry, 'Reconciliation source');
    if (Object.keys(entry).some((key) => !['source', 'scope', 'capturedAt', 'complete', 'inputCount', 'uniqueCount', 'duplicateCount'].includes(key)) || typeof entry.complete !== 'boolean' || ![entry.inputCount, entry.uniqueCount, entry.duplicateCount].every(count) || entry.inputCount !== entry.uniqueCount + entry.duplicateCount) fail('Invalid reconciliation source metadata.');
    return { source: label(entry.source, 'local-snapshot', 'source'), scope: label(entry.scope, 'portfolio', 'scope'), capturedAt: captureDate(entry.capturedAt), complete: entry.complete, inputCount: entry.inputCount, uniqueCount: entry.uniqueCount, duplicateCount: entry.duplicateCount };
  });
  for (const key of ['inputCount', 'uniqueCount', 'duplicateCount']) if (sources.reduce((sum, entry) => sum + entry[key], 0) !== value[key]) fail('Inconsistent reconciliation counts.');
  return { sourceCount: sources.length, inputCount: value.inputCount, uniqueCount: value.uniqueCount, duplicateCount: value.duplicateCount, sources };
}

/** Stable content binding, not authentication: excludes regenerated display warnings only. */
export function canonicalSnapshotContent(snapshot) {
  const normalized = parseImport(JSON.stringify(snapshot));
  const { warnings, ...content } = normalized;
  const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
  const text = JSON.stringify(canonical(content));
  if (text.length > MAX_TEXT || new TextEncoder().encode(text).byteLength > MAX_TEXT) fail('Normalized snapshot content must be at most 5 MiB.');
  return text;
}

/** Parse one local snapshot. Never merges snapshots, persists input, or infers cashflows. */
export function parseImport(text) {
  if (typeof text !== 'string') fail('Import must be JSON text.');
  if (text.length === 0 || text.length > MAX_TEXT || new TextEncoder().encode(text).byteLength > MAX_TEXT) {
    fail('Import must contain JSON and be at most 5 MiB.');
  }
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    fail('Import is not valid JSON.');
  }
  object(input, 'Import');
  if (Object.keys(input).length > 64) fail('An import may contain at most 64 top-level fields.');
  let sourceRows;
  let defaultSource;
  let rowKey;
  if (input.schema === 'ldc-analysis/v1') {
    rowKey = 'loans';
    defaultSource = 'ldc-analysis/v1';
  } else if (input.schema === 'ldc-portfolio-capture/v1') {
    // Captures can use the capture's rows or the normalized loans envelope,
    // but never both: ambiguity could double count a portfolio.
    if (Object.hasOwn(input, 'rows') && Object.hasOwn(input, 'loans')) fail('A capture must contain rows or loans, not both.');
    rowKey = Object.hasOwn(input, 'rows') ? 'rows' : 'loans';
    defaultSource = 'ldc-portfolio-capture/v1';
  } else if (input.schema === undefined && input.schemaVersion === 1) {
    rowKey = 'rows';
    defaultSource = 'local-snapshot';
  } else {
    fail('Unsupported format. Use ldc-analysis/v1, ldc-portfolio-capture/v1, or a schemaVersion: 1 minimized snapshot.');
  }
  if (Object.hasOwn(input, rowKey === 'loans' ? 'rows' : 'loans') || Object.hasOwn(input, 'snapshots')) {
    fail('Import exactly one snapshot at a time, with one loan array.');
  }
  if (input.schemaVersion !== undefined && input.schemaVersion !== 1) fail('Unsupported schemaVersion.');
  sourceRows = input[rowKey];
  if (!Array.isArray(sourceRows)) fail(`${rowKey} must be an array.`);
  if (sourceRows.length > MAX_ROWS) fail('A snapshot may contain at most 10,000 loans.');
  if (input.complete !== undefined && typeof input.complete !== 'boolean') fail('complete must be true or false.');
  const state = { ids: new Set(), totalFlows: 0, removed: false };
  const rows = sourceRows.map((value, index) => loan(value, index, state));
  const source = label(input.source, defaultSource, 'source');
  const scope = label(input.scope, 'portfolio', 'scope');
  const capturedAt = captureDate(input.capturedAt);
  const selection = Object.hasOwn(input, 'reconciliation') ? reconciliation(input.reconciliation, rows.length) : undefined;
  if (selection && input.complete === true) fail('Reconciled selection completeness cannot be confirmed.');
  const complete = input.complete === true;
  const warnings = [];
  if (selection) warnings.push('Selection completeness is not confirmed; totals describe only the unique loans in the selected parts.');
  if (!complete) warnings.push('Snapshot completeness is not confirmed; totals describe only the imported rows.');
  if (capturedAt === null) warnings.push('Capture date is missing; snapshot freshness is unknown.');
  const topFields = new Set(['schema', 'schemaVersion', 'source', 'scope', 'capturedAt', 'complete', rowKey, 'warnings', 'reconciliation']);
  if (Object.keys(input).some((key) => !topFields.has(key))) state.removed = true;
  if (state.removed) warnings.push('Unrecognized or non-allowlisted fields were removed for privacy. Only approved financial/risk attributes, coarse demographic context and observed outcomes were retained.');
  if (state.excludedOutcomes) warnings.push('Predicted, forecast or proxy NPA outcomes were excluded; only explicit observations are eligible.');
  for (const field of [...Object.keys(NUMBER_FIELDS), 'disbursementDate', 'closureDate', 'cashflows']) {
    const present = rows.reduce((count, row) => count + (field === 'cashflows' ? row.cashflows.length > 0 : row[field] !== null), 0);
    if (present < rows.length) warnings.push(`${field} coverage: ${present}/${rows.length} loans. Missing values were not inferred.`);
  }
  return { schemaVersion: 1, source, scope, capturedAt, complete, rows, warnings, ...(selection ? { reconciliation: selection } : {}) };
}

function equivalent(left, right) {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && equivalent(left[key], right[key]));
}

/** Reconcile only the normalized snapshots explicitly supplied by the caller.
 * Repeated IDs must have identical normalized rows; cumulative money is never summed.
 * Selection alone cannot establish that the entire portfolio has been captured.
 */
export function reconcileSnapshots(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0 || snapshots.length > 100) {
    fail('Select between 1 and 100 normalized snapshots to reconcile.');
  }
  let inputCount = 0;
  const state = { ids: new Set(), totalFlows: 0, removed: false };
  const rowsById = new Map();
  const sources = [];
  for (const snapshot of snapshots) {
    object(snapshot, 'Selected snapshot');
    if (snapshot.schemaVersion !== 1 || !Array.isArray(snapshot.rows)) fail('Reconciliation requires normalized schemaVersion: 1 snapshots with rows.');
    if (Object.keys(snapshot).length > 64) fail('A snapshot may contain at most 64 top-level fields.');
    inputCount += snapshot.rows.length;
    if (inputCount > MAX_ROWS) fail('Selected snapshots may contain at most 10,000 input loans in total.');
    if (snapshot.complete !== undefined && typeof snapshot.complete !== 'boolean') fail('complete must be true or false.');
    const metadata = {
      source: label(snapshot.source, 'local-snapshot', 'source'),
      scope: label(snapshot.scope, 'portfolio', 'scope'),
      capturedAt: captureDate(snapshot.capturedAt),
      complete: snapshot.complete === true,
      inputCount: snapshot.rows.length,
      uniqueCount: 0,
      duplicateCount: 0,
    };
    state.ids.clear();
    for (let index = 0; index < snapshot.rows.length; index += 1) {
      const row = loan(snapshot.rows[index], index, state);
      const existing = rowsById.get(row.id);
      if (existing !== undefined) {
        if (!equivalent(existing, row)) fail('Conflicting repeated loan IDs cannot be reconciled. Select disjoint parts or equivalent repeats; no cumulative amounts were summed.');
        metadata.duplicateCount += 1;
      } else {
        rowsById.set(row.id, row);
        metadata.uniqueCount += 1;
      }
    }
    sources.push(metadata);
  }
  const rows = [...rowsById.values()];
  const sameCapture = sources.every((source) => source.capturedAt === sources[0].capturedAt);
  const warnings = ['Selection completeness is not confirmed; totals describe only the unique loans in the selected parts.'];
  if (!sameCapture || sources[0].capturedAt === null) warnings.push('Selected capture dates differ or are missing; a common snapshot freshness is unknown.');
  if (sources.some((source) => !source.complete)) warnings.push('At least one selected source has unconfirmed completeness.');
  if (state.removed) warnings.push('Unrecognized or non-allowlisted fields were removed for privacy.');
  if (state.excludedOutcomes) warnings.push('Predicted, forecast or proxy NPA outcomes were excluded; only explicit observations are eligible.');
  const duplicateCount = inputCount - rows.length;
  if (duplicateCount > 0) warnings.push('Exactly equivalent repeated loans were counted once; cumulative financial values were not summed.');
  return {
    schemaVersion: 1,
    source: 'reconciled-selection',
    scope: 'selected-parts',
    capturedAt: sameCapture ? sources[0].capturedAt : null,
    complete: false,
    rows,
    warnings,
    reconciliation: { sourceCount: sources.length, inputCount, uniqueCount: rows.length, duplicateCount, sources },
  };
}
