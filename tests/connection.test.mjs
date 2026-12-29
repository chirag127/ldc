import test from 'node:test';
import assert from 'node:assert/strict';
import { mountConnection } from '../src/ui/connection.mjs';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.textContent = ''; this.value = ''; this.disabled = false; this.listeners = new Map(); }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(type, listener, { signal }) {
    this.listeners.set(type, listener);
    signal.addEventListener('abort', () => this.listeners.delete(type), { once: true });
  }
  remove() { this.removed = true; }
  click() { return this.disabled ? undefined : this.listeners.get('click')?.(); }
}

function fixture(t, fetcher) {
  const originalDocument = globalThis.document;
  const originalFetch = globalThis.fetch;
  globalThis.document = { createElement: tag => new Element(tag) };
  globalThis.fetch = fetcher;
  const root = new Element('main');
  const mounted = mountConnection(root);
  const all = [];
  const visit = element => { all.push(element); element.children.forEach(visit); };
  visit(root);
  const button = text => all.find(element => element.tag === 'button' && element.textContent === text);
  t.after(() => { mounted.destroy(); globalThis.document = originalDocument; globalThis.fetch = originalFetch; });
  return {
    mounted, root, all, button,
    state: all.find(element => element.attributes.role === 'status'),
    output: all.find(element => element.tag === 'pre'),
    secret: all.find(element => element.tag === 'input'),
    check: button('Check local status'), pair: button('Pair locally'), read: button('Read selected operation'),
  };
}

const encoder = new TextEncoder();
function response(chunks, { status = 200, type = 'application/json', headers = {}, redirected = false, cancel = () => {} } = {}) {
  let index = 0;
  return {
    status, ok: status >= 200 && status < 300, redirected,
    headers: new Headers({ 'content-type': type, ...headers }),
    body: new ReadableStream({
      pull(controller) { if (index === chunks.length) controller.close(); else controller.enqueue(chunks[index++]); },
      cancel,
    }),
  };
}
const json = value => response([encoder.encode(JSON.stringify(value))]);
const padded = size => encoder.encode(`{"ok":true,"padding":"${'x'.repeat(size - 24)}"}`);

for (const [label, button, path, limit] of [
  ['status', 'check', '/api/status', 65536],
  ['session', 'pair', '/api/session', 65536],
  ['read', 'read', '/api/read', 40000],
]) {
  test(`${label} rejects streamed byte overflow without displaying payload`, async t => {
    let cancelled = false;
    const ui = fixture(t, async (url, options) => {
      assert.equal(url, path);
      assert.equal(options.redirect, 'error');
      assert.equal(options.mode, 'same-origin');
      assert.equal(options.credentials, 'same-origin');
      return response([encoder.encode('{"padding":"'), new Uint8Array(limit).fill(120), encoder.encode('"}')], { cancel: () => { cancelled = true; } });
    });
    ui.secret.value = 'synthetic-one-time-secret';
    await ui[button].click();
    assert.match(ui.state.textContent, /unavailable or invalid/);
    assert.equal(ui.output.textContent, '');
    assert.equal(cancelled, true);
    assert.equal(ui.check.disabled, false);
  });

  test(`${label} accepts a JSON response exactly at its byte limit`, async t => {
    // JSON overhead is 24 UTF-8 bytes, including the closing quote and braces.
    const bytes = padded(limit);
    assert.equal(bytes.byteLength, limit);
    const ui = fixture(t, async () => response([bytes]));
    ui.secret.value = 'synthetic-one-time-secret';
    await ui[button].click();
    assert.doesNotMatch(ui.state.textContent, /unavailable or invalid/);
    if (button === 'read') assert.match(ui.state.textContent, /bounded sanitized response/);
  });
}

for (const [label, makeResponse] of [
  ['malformed UTF-8', () => response([encoder.encode('{"value":"'), new Uint8Array([0xc3, 0x28]), encoder.encode('"}')])],
  ['incomplete UTF-8', () => response([encoder.encode('{"value":"'), new Uint8Array([0xe2, 0x82])])],
  ['redirect status', () => response([encoder.encode('{}')], { status: 302 })],
  ['followed redirect', () => response([encoder.encode('{}')], { redirected: true })],
  ['HTML', () => response([encoder.encode('<html>private server error</html>')], { type: 'text/html' })],
  ['misleading JSON media type', () => response([encoder.encode('{}')], { type: 'application/jsonp' })],
  ['malformed JSON', () => response([encoder.encode('{')])],
  ['oversized content length', () => response([encoder.encode('{}')], { headers: { 'content-length': '65537' } })],
]) {
  test(`rejects ${label} with a sanitized error`, async t => {
    const ui = fixture(t, async () => makeResponse());
    await ui.check.click();
    assert.equal(ui.state.textContent, 'Local API response unavailable or invalid; no fresh data is available.');
    assert.equal(ui.output.textContent, '');
  });
}

test('decodes UTF-8 split across chunks and never starts an automatic request', async t => {
  let calls = 0;
  const bytes = encoder.encode('{"ok":true,"value":"€"}');
  const split = bytes.indexOf(0xe2) + 1;
  const ui = fixture(t, async () => { calls++; return response([bytes.slice(0, split), bytes.slice(split)]); });
  assert.equal(calls, 0);
  await ui.read.click();
  assert.equal(calls, 1);
  assert.equal(JSON.parse(ui.output.textContent).value, '€');
});

test('saved-only status disables pairing and live reads but preserves status checks', async t => {
  let calls = 0;
  const ui = fixture(t, async () => { calls++; return json({ ok: true, mode: 'saved-only', paired: false, upstream: 'unavailable', upstreamAvailable: false, refreshAvailable: false }); });
  ui.secret.value = 'synthetic secret';
  await ui.check.click();
  assert.match(ui.state.textContent, /Upstream unavailable/);
  assert.match(ui.state.textContent, /freshness remains unknown/);
  assert.equal(ui.secret.value, '');
  for (const control of ui.all.filter(element => ['input', 'textarea', 'select'].includes(element.tag))) assert.equal(control.disabled, true);
  assert.equal(ui.pair.disabled, true);
  assert.equal(ui.read.disabled, true);
  assert.equal(ui.check.disabled, false);
  await ui.pair.click();
  await ui.read.click();
  assert.equal(calls, 1);
});

test('unknown pairing and read success flags are not treated as success', async t => {
  const ui = fixture(t, async () => json({ paired: 'yes', ok: 'yes' }));
  await ui.check.click();
  assert.match(ui.state.textContent, /Local pairing unknown/);
  assert.match(ui.state.textContent, /Upstream authentication unknown/);
  await ui.read.click();
  assert.match(ui.state.textContent, /does not establish a complete successful read/);
});

for (const phase of ['fetch', 'body']) {
  test(`deadline bounds stalled ${phase} and aborts the transport`, async t => {
    let expire;
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, delay) => { assert.equal(delay, 15000); expire = callback; return 0; };
    t.after(() => { globalThis.setTimeout = originalSetTimeout; });
    let signal;
    let cancelled = false;
    const ui = fixture(t, (_url, options) => {
      signal = options.signal;
      if (phase === 'fetch') return new Promise(() => {});
      return Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: new ReadableStream({ cancel() { cancelled = true; } }) });
    });
    const pending = ui.check.click();
    await Promise.resolve();
    expire();
    await pending;
    assert.equal(signal.aborted, true);
    assert.match(ui.state.textContent, /timed out or was cancelled/);
    assert.equal(ui.check.disabled, false);
    if (phase === 'body') assert.equal(cancelled, true);
  });
}

test('destroy cancels an active reader, clears secrets, and prevents further requests', async t => {
  let cancelled = false;
  let signal;
  let calls = 0;
  const ui = fixture(t, async (_url, options) => {
    calls++;
    signal = options.signal;
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: new ReadableStream({ cancel() { cancelled = true; } }) };
  });
  ui.secret.value = 'synthetic secret';
  const pending = ui.check.click();
  await Promise.resolve();
  const previous = ui.state.textContent;
  ui.mounted.destroy();
  await pending;
  assert.equal(signal.aborted, true);
  assert.equal(cancelled, true);
  assert.equal(ui.secret.value, '');
  assert.equal(ui.output.textContent, '');
  assert.equal(ui.state.textContent, previous);
  assert.equal(ui.root.children[0].removed, true);
  await ui.check.click();
  assert.equal(calls, 1);
});

test('server error text is never reflected into status', async t => {
  const ui = fixture(t, async () => response([encoder.encode('{"error":"synthetic-private-detail"}')], { status: 500 }));
  await ui.read.click();
  assert.equal(ui.state.textContent, 'The read failed. No fresh data is available.');
  assert.equal(ui.output.textContent, '');
});
