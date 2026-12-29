import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createAppServer } from '../server.mjs';

test('server exposes only public assets and denies writes and hostile hosts', async () => {
  const server = createAppServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const request = (url, options = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, ...options }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString()}));
    });
    req.on('error', reject); req.end();
  });
  try {
    const page = await request('/');
    assert.equal(page.status, 200);
    assert.match(page.body, /<html/i);
    assert.match(page.headers['content-security-policy'], /connect-src 'none'/);
    assert.equal(page.headers['cache-control'], 'no-store');
    for (const url of ['/package.json', '/.env', '/server.mjs', '/../package.json', '/%2e%2e/.env', '/imports/private.json']) {
      assert.equal((await request(url)).status, 404, url);
    }
    assert.equal((await request('/', {method:'POST'})).status, 405);
    assert.equal((await request('/', {headers:{Host:'attacker.example'}})).status, 403);
    assert.equal((await request('/', {method:'HEAD'})).body, '');
    assert.equal((await request('/vendor/recharts-runtime.mjs')).status, 200);
    assert.equal((await request('/vendor/echarts.esm.min.js')).status, 404);
    const theme = await request('/vendor/oriz-theme.css');
    assert.equal(theme.status, 200);
    assert.equal(theme.headers['content-type'], 'text/css; charset=utf-8');
    assert.equal(theme.body, await readFile(new URL('../vendor/oriz-theme.css', import.meta.url), 'utf8'));
    const themeHead = await request('/vendor/oriz-theme.css', { method: 'HEAD' });
    assert.equal(themeHead.status, 200);
    assert.equal(themeHead.body, '');
    assert.equal(themeHead.headers['content-length'], theme.headers['content-length']);
    for (const url of ['/vendor/oriz-theme.css/../package.json', '/vendor/static.css', '/vendor/oriz-theme.css.map', '/node_modules/@chirag127/oriz-theme/package.json', '/public/packages/subs/oriz-kit/subs/oriz-theme/dist/static.css']) {
      assert.equal((await request(url)).status, 404, url);
    }
    for (const url of ['/src/ui/dom.mjs', '/src/ui/charts.mjs', '/src/ui/portfolio.mjs', '/src/ui/research.mjs', '/src/ui/guide.mjs', '/src/ui/connection.mjs', '/src/ui/private-ledger.mjs', '/openapi/upstream.json']) {
      assert.equal((await request(url)).status, 200, url);
    }
    for (const url of ['/.runtime/auth/session.dpapi', '/.runtime/web/bootstrap.secret', '/.job-output/report.json']) {
      assert.equal((await request(url)).status, 404, url);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});
