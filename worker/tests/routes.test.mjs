import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.mjs';

const origin = 'https://portfolio.example';
const html = `<!doctype html><html lang="en" class="oriz-static"><head><meta http-equiv="Content-Security-Policy" content="connect-src 'none'"></head><body></body></html>`;
function fixture(authorized = true) {
  const calls = { database: 0, assets: 0, tokens: [] };
  const app = createApp({ verifierFactory: () => async token => { calls.tokens.push(token); return authorized && token === 'synthetic'; } });
  const env = {
    PUBLIC_ORIGIN: origin, ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com', ACCESS_AUDIENCE: 'synthetic-audience',
    DB: { prepare() { calls.database++; throw new Error('No database access expected'); } },
    ASSETS: { async fetch(request) { calls.assets++; return new Response(new URL(request.url).pathname === '/index.html' ? html : new Uint8Array([0, 127, 128, 255]), { headers: { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' } }); } },
  };
  const request = (path, options = {}, bindings = env) => app.fetch(new Request(`${origin}${path}`, { ...options, headers: { 'cf-access-jwt-assertion': 'synthetic', ...options.headers } }), bindings);
  return { request, env, calls };
}

test('denies every protected surface before database or assets', async () => {
  const { request, calls } = fixture(false);
  for (const path of ['/', '/index.html', '/src/app.mjs', '/api/portfolio', '/api/portfolio/current/identity', '/api/status', '/api/read']) {
    assert.equal((await request(path)).status, 401);
  }
  assert.equal(calls.database, 0);
  assert.equal(calls.assets, 0);
  assert.ok(calls.tokens.every(token => token === 'synthetic'));
});

test('missing configuration fails closed', async () => {
  const { request, env, calls } = fixture();
  for (const key of ['PUBLIC_ORIGIN', 'ACCESS_ISSUER', 'ACCESS_AUDIENCE', 'DB', 'ASSETS']) {
    const bindings = { ...env }; delete bindings[key];
    assert.equal((await request('/', {}, bindings)).status, 503);
  }
  assert.equal(calls.assets, 0);
  assert.equal(calls.database, 0);
});

test('rejects methods, queries, encoded and unlisted paths, and cross-site requests', async () => {
  const { request, calls } = fixture();
  for (const path of ['/?x=1', '/?', '/src/%61pp.mjs', '//src/app.mjs']) assert.equal((await request(path)).status, 403);
  for (const path of ['/private.json', '/api/portfolio/', '/src/', '/api/portfolio/current/snapshot/']) assert.equal((await request(path)).status, 404);
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) assert.equal((await request('/', { method })).status, 405);
  for (const headers of [{ Origin: 'https://other.example' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }]) assert.equal((await request('/', { headers })).status, 403);
  assert.equal(calls.assets, 0);
  assert.equal(calls.database, 0);
});

test('cross-site document navigation is limited to authenticated entry pages', async () => {
  const headers = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  const allowed = fixture();
  const denied = fixture(false);
  for (const path of ['/', '/index.html']) {
    assert.equal((await allowed.request(path, { headers })).status, 200);
    assert.equal((await denied.request(path, { headers })).status, 401);
    for (const change of [{ 'Sec-Fetch-Mode': 'cors' }, { 'Sec-Fetch-Dest': 'empty' }]) {
      assert.equal((await allowed.request(path, { headers: { ...headers, ...change } })).status, 403);
    }
    assert.equal((await allowed.request(path, { method: 'POST', headers })).status, 403);
  }
  for (const path of ['/src/app.mjs', '/api/portfolio', '/api/portfolio/current/snapshot', '/api/status']) {
    assert.equal((await allowed.request(path, { headers })).status, 403);
  }
  assert.equal(allowed.calls.database, 0);
  assert.equal(denied.calls.database, 0);
  assert.equal(denied.calls.assets, 0);
});

test('protected HTML enables only same-origin API connections', async () => {
  const { request } = fixture();
  const response = await request('/');
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(text.includes('data-local-api="enabled"'));
  assert.ok(text.includes("connect-src 'self'"));
  assert.ok(!text.includes("connect-src 'none'"));
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('non-HTML assets retain exact bytes without CORS', async () => {
  const { request } = fixture();
  const response = await request('/src/app.mjs');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([0, 127, 128, 255]));
  assert.equal(response.headers.get('access-control-allow-origin'), null);
});

test('payloads require one bounded canonical generation header before D1', async () => {
  const { request, calls } = fixture();
  for (const generation of ['', 'invalid', 'a'.repeat(9000), '00000000-0000-4000-8000-00000000000A', '00000000-0000-4000-8000-000000000001, 00000000-0000-4000-8000-000000000002']) {
    for (const role of ['current', 'history']) for (const kind of ['snapshot', 'identity']) {
      const response = await request(`/api/portfolio/${role}/${kind}`, { headers: { 'X-LDC-Generation': generation, Cookie: 'ldc_generation=00000000-0000-4000-8000-000000000001' } });
      assert.equal(response.status, 409);
      assert.equal(response.headers.get('set-cookie'), null);
    }
  }
  assert.equal(calls.database, 0);
});

test('status is saved-only and upstream operations explicitly unavailable', async () => {
  const { request, calls } = fixture();
  const status = await (await request('/api/status')).json();
  assert.equal(status.mode, 'saved-only');
  assert.equal(status.upstreamAvailable, false);
  assert.equal(status.refreshAvailable, false);
  for (const path of ['/api/session', '/api/read']) {
    const response = await request(path, { method: 'POST' });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).ok, false);
  }
  assert.equal(calls.database, 0);
  assert.equal(calls.assets, 0);
});

function savedDatabase(bytes) {
  const generation = '00000000-0000-4000-8000-000000000001';
  const manifest = { ok: true, current: { capturedAt: '2026-12-01T00:00:00.000Z', rowCount: 1 }, history: null, limitations: ['Synthetic capture.'] };
  const queries = [];
  let active = generation;
  return {
    generation, manifest, queries,
    replaceActive() { active = '00000000-0000-4000-8000-000000000002'; },
    prepare(sql) {
      return { bind(...parameters) {
        return { async first() {
          queries.push({ sql, parameters });
          if (sql.includes('ldc_active')) return { generation: active, manifest: JSON.stringify(manifest) };
          assert.equal(parameters[0], generation);
          if (sql.includes('ldc_payloads')) return { bytes: bytes.length, chunks: 1, sha256: '0'.repeat(64) };
          if (sql.includes('COUNT(*)')) return { count: 1, firstOrdinal: 0, lastOrdinal: 0, bytes: bytes.length };
          return parameters[3] === 0 ? { ordinal: 0, data: bytes } : null;
        } };
      } };
    },
  };
}

test('manifest pins generation and all four payload routes preserve exact bytes across active changes', async () => {
  const { request, env } = fixture();
  const bytes = new TextEncoder().encode('{ "synthetic": "é", "amount": 1.00 }\n');
  const db = savedDatabase(bytes);
  env.DB = db;
  const response = await request('/api/portfolio');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...db.manifest, generation: db.generation });
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  db.replaceActive();
  const otherManifest = await request('/api/portfolio');
  assert.equal((await otherManifest.json()).generation, '00000000-0000-4000-8000-000000000002');
  assert.equal(otherManifest.headers.get('set-cookie'), null);
  for (const role of ['current', 'history']) for (const kind of ['snapshot', 'identity']) {
    const result = await request(`/api/portfolio/${role}/${kind}`, { headers: { 'X-LDC-Generation': db.generation } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.match(result.headers.get('content-type'), /^application\/json/);
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
    assert.ok(db.queries.some(({ parameters }) => parameters[1] === role && parameters[2] === kind));
  }
  assert.equal(db.queries.filter(({ sql }) => sql.includes('ldc_active')).length, 2);
});

test('cancelled payload bodies do not continue reading chunks', async () => {
  const { request, env } = fixture();
  const db = savedDatabase(new TextEncoder().encode('{}'));
  env.DB = db;
  const response = await request('/api/portfolio/current/snapshot', { headers: { 'X-LDC-Generation': db.generation } });
  assert.equal(response.status, 200);
  const count = db.queries.length;
  await response.body.cancel();
  assert.equal(db.queries.length, count);
  assert.equal(db.queries.filter(({ sql }) => sql.includes('ORDER BY ordinal')).length, 0);
});
