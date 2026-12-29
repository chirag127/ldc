import { Hono } from 'hono';
import { createAccessVerifier } from './access.mjs';
import { getManifest, readPayload } from './portfolio.mjs';

const assets = new Set([
  '/', '/index.html', '/src/app.mjs', '/src/imports.mjs', '/src/analysis.mjs',
  '/src/reference-analysis.mjs', '/src/styles.css', '/openapi/upstream.json',
  '/vendor/recharts-runtime.mjs', '/vendor/oriz-theme.css', '/THIRD_PARTY_NOTICES.md', '/LICENSE',
  ...['dom', 'charts', 'portfolio', 'research', 'guide', 'connection', 'private-ledger'].map(name => `/src/ui/${name}.mjs`),
  ...[
    'react-LICENSE', 'react-dom-LICENSE', 'react-is-LICENSE', 'recharts-LICENSE',
    'reduxjs-toolkit-LICENSE', 'reduxjs-toolkit-reselect-LICENSE',
    'standard-schema-spec-LICENSE', 'standard-schema-utils-LICENSE',
    'd3-array-LICENSE', 'd3-color-LICENSE', 'd3-ease-LICENSE', 'd3-format-LICENSE',
    'd3-interpolate-LICENSE', 'd3-path-LICENSE', 'd3-scale-LICENSE', 'd3-shape-LICENSE',
    'd3-time-LICENSE', 'd3-time-format-LICENSE', 'd3-timer-LICENSE',
    'decimal.js-light-LICENSE', 'es-toolkit-LICENSE', 'es-toolkit-NOTICE',
    'eventemitter3-LICENSE', 'immer-LICENSE', 'internmap-LICENSE',
    'react-redux-LICENSE', 'redux-LICENSE', 'redux-thunk-LICENSE', 'reselect-LICENSE',
    'scheduler-LICENSE', 'tiny-invariant-LICENSE', 'use-sync-external-store-LICENSE',
    'victory-vendor-LICENSE', 'oriz-theme-LICENSE', 'tailwindcss-LICENSE',
  ].map(name => `/licenses/${name}`),
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const securityHeaders = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
function json(value, status = 200, extra = {}) {
  return new Response(JSON.stringify(value), { status, headers: { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8', ...extra } });
}
function generationHeader(request) {
  const value = request.headers.get('X-LDC-Generation');
  return value?.length === 36 && uuid.test(value) ? value : null;
}
function configured(env) {
  if (typeof env.PUBLIC_ORIGIN !== 'string' || !env.ACCESS_ISSUER || !env.ACCESS_AUDIENCE
      || typeof env.DB?.prepare !== 'function' || typeof env.ASSETS?.fetch !== 'function') return false;
  try {
    const url = new URL(env.PUBLIC_ORIGIN);
    return url.protocol === 'https:' && url.origin === env.PUBLIC_ORIGIN && !url.username && !url.password;
  } catch { return false; }
}

export function createApp({ verifierFactory = createAccessVerifier } = {}) {
  const app = new Hono({ strict: true });
  let verifier;
  let issuer;
  let audience;
  app.all('*', async c => {
    const request = c.req.raw;
    const env = c.env;
    if (!configured(env)) return json({ ok: false, error: 'unavailable' }, 503);
    const url = new URL(request.url);
    const documentNavigation = request.method === 'GET' && ['/', '/index.html'].includes(url.pathname)
      && request.headers.get('sec-fetch-site') === 'cross-site'
      && request.headers.get('sec-fetch-mode') === 'navigate'
      && request.headers.get('sec-fetch-dest') === 'document';
    if (url.origin !== env.PUBLIC_ORIGIN || url.search || request.url.includes('?') || url.hash
        || url.pathname.includes('%') || url.pathname.includes('\\') || url.pathname.includes('//')
        || (request.headers.has('origin') && request.headers.get('origin') !== env.PUBLIC_ORIGIN)
        || (!documentNavigation && ![null, 'same-origin', 'none'].includes(request.headers.get('sec-fetch-site')))) {
      return json({ ok: false, error: 'forbidden' }, 403);
    }
    try {
      if (!verifier || issuer !== env.ACCESS_ISSUER || audience !== env.ACCESS_AUDIENCE) {
        verifier = verifierFactory({ issuer: env.ACCESS_ISSUER, audience: env.ACCESS_AUDIENCE });
        issuer = env.ACCESS_ISSUER;
        audience = env.ACCESS_AUDIENCE;
      }
    } catch { return json({ ok: false, error: 'unavailable' }, 503); }
    try {
      if (!await verifier(request.headers.get('cf-access-jwt-assertion'))) return json({ ok: false, error: 'unauthorized' }, 401);
    } catch { return json({ ok: false, error: 'unauthorized' }, 401); }
    const path = url.pathname;
    if (path === '/api/session' || path === '/api/read') {
      if (!['GET', 'POST'].includes(request.method)) return json({ ok: false, error: 'method_not_allowed' }, 405, { Allow: 'GET, POST' });
      return json({ ok: false, error: 'unavailable', upstream: 'unavailable', mode: 'saved-only' }, 503);
    }
    if (request.method !== 'GET') return json({ ok: false, error: 'method_not_allowed' }, 405, { Allow: 'GET' });
    if (path === '/api/status') return json({ ok: true, mode: 'saved-only', paired: false, upstream: 'unavailable', upstreamAvailable: false, refreshAvailable: false });
    if (path === '/api/portfolio') {
      const { generation, manifest } = await getManifest(env.DB);
      if (!uuid.test(generation)) return json({ ok: false, error: 'unavailable' }, 503);
      return json({ ...manifest, generation });
    }
    const payload = /^\/api\/portfolio\/(current|history)\/(snapshot|identity)$/.exec(path);
    if (payload) {
      const generation = generationHeader(request);
      if (!generation) return json({ ok: false, error: 'generation_required' }, 409);
      const response = await readPayload(env.DB, generation, payload[1], payload[2]);
      const headers = new Headers(response.headers);
      for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
      return new Response(response.body, { status: response.status, headers });
    }
    if (!assets.has(path)) return json({ ok: false, error: 'not_found' }, 404);
    const assetUrl = new URL(path === '/' ? '/index.html' : path, env.PUBLIC_ORIGIN);
    const response = await env.ASSETS.fetch(new Request(assetUrl));
    if (response.status !== 200) return json({ ok: false, error: 'not_found' }, 404);
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
    for (const name of [...headers.keys()]) if (name.toLowerCase().startsWith('access-control-')) headers.delete(name);
    if (path === '/' || path === '/index.html') {
      const html = await response.text();
      if (!html.includes("connect-src 'none'") || !html.includes('<html lang="en" class="oriz-static">')) return json({ ok: false, error: 'unavailable' }, 503);
      headers.delete('Content-Length');
      headers.delete('Content-Encoding');
      headers.delete('ETag');
      return new Response(html.replace("connect-src 'none'", "connect-src 'self'").replace('<html lang="en" class="oriz-static">', '<html lang="en" class="oriz-static" data-local-api="enabled">'), { headers });
    }
    return new Response(response.body, { headers });
  });
  app.onError((error, c) => json({ ok: false, error: c.req.path.startsWith('/api/portfolio') ? 'portfolio_unavailable' : 'unavailable' }, 503));
  return app;
}

export default createApp();
