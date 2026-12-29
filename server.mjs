import { createServer } from 'node:http';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/src/app.mjs', ['src/app.mjs', 'text/javascript; charset=utf-8']],
  ['/src/imports.mjs', ['src/imports.mjs', 'text/javascript; charset=utf-8']],
  ['/src/analysis.mjs', ['src/analysis.mjs', 'text/javascript; charset=utf-8']],
  ['/src/reference-analysis.mjs', ['src/reference-analysis.mjs', 'text/javascript; charset=utf-8']],
  ['/src/styles.css', ['src/styles.css', 'text/css; charset=utf-8']],
  ['/src/ui/dom.mjs', ['src/ui/dom.mjs', 'text/javascript; charset=utf-8']],
  ['/src/ui/charts.mjs', ['src/ui/charts.mjs', 'text/javascript; charset=utf-8']],
  ['/src/ui/portfolio.mjs', ['src/ui/portfolio.mjs', 'text/javascript; charset=utf-8']],
  ['/src/ui/research.mjs', ['src/ui/research.mjs', 'text/javascript; charset=utf-8']],
  ['/src/ui/guide.mjs', ['src/ui/guide.mjs', 'text/javascript; charset=utf-8']],
  ['/src/ui/connection.mjs', ['src/ui/connection.mjs', 'text/javascript; charset=utf-8']],
  ['/src/ui/private-ledger.mjs', ['src/ui/private-ledger.mjs', 'text/javascript; charset=utf-8']],
  ['/openapi/upstream.json', ['openapi/upstream.json', 'application/json; charset=utf-8']],
  ['/vendor/echarts-runtime.mjs', ['vendor/echarts-runtime.mjs', 'text/javascript; charset=utf-8']],
  ['/vendor/oriz-theme.css', ['vendor/oriz-theme.css', 'text/css; charset=utf-8']],
  ['/THIRD_PARTY_NOTICES.md', ['THIRD_PARTY_NOTICES.md', 'text/plain; charset=utf-8']],
  ['/LICENSE', ['LICENSE', 'text/plain; charset=utf-8']],
  ...[
    'echarts-LICENSE', 'echarts-NOTICE', 'echarts-d3-LICENSE', 'zrender-LICENSE',
    'tslib-LICENSE', 'tslib-NOTICE', 'oriz-theme-LICENSE', 'tailwindcss-LICENSE',
  ].map(name => [`/licenses/${name}`, [`licenses/${name}`, 'text/plain; charset=utf-8']]),
]);
export function createAppServer() {
  return createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const address = req.socket.localAddress;
    const port = req.socket.localPort;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) || ![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(req.headers.host)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }); res.end('Read-only server'); return;
    }
    const requestPath = (req.url ?? '').split('?')[0];
    const asset = assets.get(requestPath);
    if (!asset) { res.writeHead(404); res.end('Not found'); return; }
    try {
      const filename = path.resolve(root, asset[0]);
      const info = await lstat(filename);
      if (!info.isFile() || info.isSymbolicLink() || path.relative(filename, await realpath(filename)) !== '') {
        throw new Error('Unsafe static asset');
      }
      const body = await readFile(filename);
      res.writeHead(200, { 'Content-Type': asset[1], 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(503); res.end('Application asset unavailable');
    }
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4178);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  createAppServer().listen(port, '127.0.0.1', () => console.log(`LDC preview http://127.0.0.1:${port}`));
}
