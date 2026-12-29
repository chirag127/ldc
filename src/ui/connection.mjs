// Mount into an existing element; returns { destroy() }. No automatic upstream calls.
export function mountConnection(container) {
  const controller = new AbortController();
  const node = (tag, text) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const section = node('section');
  const heading = node('h2', 'Local API connection');
  const note = node('p', 'Pair this browser using the one-time secret in .runtime/web/bootstrap.secret. Pairing does not authenticate or verify the upstream API. Reads occur only when you click Read.');
  const state = node('p', 'Local connection not checked. Upstream authentication and freshness unknown.');
  state.setAttribute('role', 'status');
  state.setAttribute('aria-live', 'polite');
  const secretLabel = node('label', 'One-time pairing secret ');
  const secret = node('input');
  secret.type = 'password';
  secret.autocomplete = 'off';
  secret.maxLength = 128;
  secretLabel.append(secret);
  const pair = node('button', 'Pair locally');
  const check = node('button', 'Check local status');
  const operationLabel = node('label', 'Read operation ');
  const operation = node('select');
  operationLabel.append(operation);
  const operations = ['account_status', 'account_balance', 'wallet_details', 'other_portfolio', 'portfolio_summary', 'portfolio_loans', 'available_loans', 'available_loan_filters', 'available_loan_details', 'borrower_details', 'illustrative_returns', 'orders', 'order_loans', 'repayment_summary', 'repayment_summary_filtered', 'transactions'];
  for (const name of operations) {
    const option = node('option', name);
    option.value = name;
    operation.append(option);
  }
  const parametersLabel = node('label', 'Parameters (JSON object; page_size 1–20, start 0–100000) ');
  const parameters = node('textarea');
  parameters.value = '{}';
  parameters.maxLength = 6000;
  parameters.rows = 5;
  parametersLabel.append(parameters);
  const example = node('p', 'Examples: account_balance {} · portfolio_loans {"start":0,"page_size":20} · available_loan_details {"loan_id":"…"}. Unknown fields are rejected. No writes or arbitrary URLs.');
  const read = node('button', 'Read selected operation');
  const output = node('pre');
  output.setAttribute('aria-label', 'Sanitized read response');
  const errors = {
    local_session_required: 'Local pairing is required or has expired. Restart the bridge to obtain a new one-time secret.',
    pairing_rejected: 'Pairing rejected: wrong, expired, or already-used secret. Restart the bridge for a new secret.',
    upstream_unauthorized: 'Upstream rejected authentication (401). Local pairing remains separate; explicit upstream reauthentication is required.',
    upstream_forbidden: 'Upstream denied access (403); no successful read is claimed.',
    upstream_refresh: 'Upstream refresh failed. Explicit upstream reauthentication is required.',
    upstream_timeout: 'Upstream request timed out; no fresh data is available.',
    upstream_transport: 'Upstream request did not complete; no fresh data is available.',
    upstream_store: 'Encrypted credential storage could not be loaded.',
    upstream_credentials: 'Upstream credentials are missing or invalid.',
    upstream_unsupported_platform: 'Persistent upstream credentials require Windows user DPAPI.',
    invalid_input: 'Invalid or out-of-bounds parameters.',
    upstream_input: 'The shared client rejected the operation parameters.',
    rate_limited: 'Local request limit reached; wait a minute before retrying.',
    busy: 'Local bridge is busy. Retry explicitly later.',
    forbidden: 'The bridge rejected this request origin or security headers.',
    body_limit: 'Request exceeds the local size limit.'
  };
  const request = async (path, options = {}) => {
    const response = await fetch(path, { ...options, credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
    if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('Local bridge unavailable. Launch python web_server.py; the static preview has no API.');
    const data = await response.json();
    if (!response.ok) throw new Error(errors[data.error] || 'The read failed. No fresh data is available.');
    return data;
  };
  const run = async (action) => {
    for (const button of [pair, check, read]) button.disabled = true;
    output.textContent = '';
    try { await action(); }
    catch (error) {
      if (!controller.signal.aborted) state.textContent = error instanceof TypeError ? 'Local bridge unavailable; no data was read.' : (error instanceof Error ? error.message : 'Request failed; no fresh data is available.');
    } finally {
      for (const button of [pair, check, read]) button.disabled = false;
    }
  };
  pair.addEventListener('click', () => run(async () => {
    const value = secret.value.trim();
    secret.value = '';
    if (!value) throw new Error('Enter the one-time pairing secret.');
    await request('/api/session', { method: 'POST', headers: { 'X-LDC-Bootstrap': value } });
    state.textContent = 'Paired locally. Upstream authentication, compatibility, and freshness remain unverified.';
  }), { signal: controller.signal });
  check.addEventListener('click', () => run(async () => {
    const data = await request('/api/status');
    state.textContent = `${data.paired ? 'Paired locally.' : 'Not paired locally.'} Upstream authentication unknown; API compatibility is source-inferred only.`;
  }), { signal: controller.signal });
  read.addEventListener('click', () => run(async () => {
    let inputs;
    try { inputs = JSON.parse(parameters.value); } catch { throw new Error('Parameters must be a JSON object.'); }
    if (!inputs || Array.isArray(inputs) || typeof inputs !== 'object') throw new Error('Parameters must be a JSON object.');
    const body = JSON.stringify({ operation: operation.value, inputs });
    if (new TextEncoder().encode(body).length > 8192) throw new Error('Parameters exceed the request size limit.');
    state.textContent = 'Reading explicitly selected operation…';
    const data = await request('/api/read', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-LDC-Request': 'read' }, body });
    output.textContent = JSON.stringify(data, null, 2);
    state.textContent = data.ok ? 'A bounded sanitized response was received. Completeness and upstream data freshness remain unknown; inspect truncation and omissions below.' : 'The upstream response reports a partial failure. This is not a complete successful read.';
  }), { signal: controller.signal });
  section.append(heading, note, state, secretLabel, pair, check, operationLabel, parametersLabel, example, read, output);
  container.append(section);
  return { destroy() { controller.abort(); secret.value = ''; output.textContent = ''; section.remove(); } };
}
