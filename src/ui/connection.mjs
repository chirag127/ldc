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
  let savedOnly = false;
  let busy = false;
  const updateControls = () => {
    check.disabled = busy || controller.signal.aborted;
    for (const control of [pair, read, secret, operation, parameters]) control.disabled = busy || savedOnly || controller.signal.aborted;
  };
  const request = async (path, options = {}) => {
    const pending = new AbortController();
    let reader;
    let timer;
    const cancelReader = () => { if (reader) void reader.cancel().catch(() => {}); };
    const abort = () => { pending.abort(); cancelReader(); };
    const deadline = new Promise((_, reject) => {
      pending.signal.addEventListener('abort', () => reject(new Error('Local request timed out or was cancelled; no fresh data is available.')), { once: true });
    });
    controller.signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, 15000);
    if (controller.signal.aborted) abort();
    const transfer = async () => {
      const response = await fetch(path, { ...options, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: pending.signal });
      const limit = path === '/api/read' ? 40000 : 65536;
      const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      if (pending.signal.aborted || response.redirected || response.status >= 300 && response.status < 400 || mediaType !== 'application/json' || !response.body) {
        if (response.body) void response.body.cancel().catch(() => {});
        throw new Error();
      }
      reader = response.body.getReader();
      const declared = response.headers.get('content-length');
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new Error();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let bytes = 0;
      let text = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (pending.signal.aborted) throw new Error();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) throw new Error();
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
      return { response, data };
    };
    try {
      let result;
      try { result = await Promise.race([deadline, transfer()]); }
      catch {
        throw new Error(pending.signal.aborted ? 'Local request timed out or was cancelled; no fresh data is available.' : 'Local API response unavailable or invalid; no fresh data is available.');
      }
      if (!result.response.ok) throw new Error(Object.hasOwn(errors, result.data.error) ? errors[result.data.error] : 'The read failed. No fresh data is available.');
      return result.data;
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', abort);
      cancelReader();
    }
  };
  const run = async (action) => {
    if (busy || controller.signal.aborted) return;
    busy = true;
    updateControls();
    output.textContent = '';
    try { await action(); }
    catch (error) {
      if (!controller.signal.aborted) state.textContent = error instanceof Error ? error.message : 'Request failed; no fresh data is available.';
    } finally {
      busy = false;
      updateControls();
    }
  };
  pair.addEventListener('click', () => run(async () => {
    if (savedOnly) return;
    const value = secret.value.trim();
    secret.value = '';
    if (!value) throw new Error('Enter the one-time pairing secret.');
    await request('/api/session', { method: 'POST', headers: { 'X-LDC-Bootstrap': value } });
    state.textContent = 'Paired locally. Upstream authentication, compatibility, and freshness remain unverified.';
  }), { signal: controller.signal });
  check.addEventListener('click', () => run(async () => {
    const data = await request('/api/status');
    savedOnly = data.mode === 'saved-only';
    if (savedOnly) {
      secret.value = '';
      note.textContent = 'Saved-only hosting has no upstream pairing or read capability. Saved data does not establish upstream authentication or freshness.';
      state.textContent = 'Saved-only hosting. Upstream unavailable; pairing and live reads are disabled. Saved data freshness remains unknown.';
    } else {
      state.textContent = `${data.paired === true ? 'Paired locally.' : data.paired === false ? 'Not paired locally.' : 'Local pairing unknown.'} Upstream authentication unknown; API compatibility is source-inferred only.`;
    }
  }), { signal: controller.signal });
  read.addEventListener('click', () => run(async () => {
    if (savedOnly) return;
    let inputs;
    try { inputs = JSON.parse(parameters.value); } catch { throw new Error('Parameters must be a JSON object.'); }
    if (!inputs || Array.isArray(inputs) || typeof inputs !== 'object') throw new Error('Parameters must be a JSON object.');
    const body = JSON.stringify({ operation: operation.value, inputs });
    if (new TextEncoder().encode(body).length > 8192) throw new Error('Parameters exceed the request size limit.');
    state.textContent = 'Reading explicitly selected operation…';
    const data = await request('/api/read', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-LDC-Request': 'read' }, body });
    output.textContent = JSON.stringify(data, null, 2);
    state.textContent = data.ok === true ? 'A bounded sanitized response was received. Completeness and upstream data freshness remain unknown; inspect truncation and omissions below.' : 'The upstream response does not establish a complete successful read; inspect errors and omissions below.';
  }), { signal: controller.signal });
  section.append(heading, note, state, secretLabel, pair, check, operationLabel, parametersLabel, example, read, output);
  container.append(section);
  return { destroy() { controller.abort(); updateControls(); secret.value = ''; output.textContent = ''; section.remove(); } };
}
