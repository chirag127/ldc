import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile, lstat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const assets = [
  ['index.html', 'index.html'],
  ...['app.mjs', 'imports.mjs', 'analysis.mjs', 'reference-analysis.mjs', 'styles.css'].map(name => [`src/${name}`, `src/${name}`]),
  ...['dom', 'charts', 'portfolio', 'research', 'guide', 'connection', 'private-ledger'].map(name => [`src/ui/${name}.mjs`, `src/ui/${name}.mjs`]),
  ['openapi/upstream.json', 'openapi/upstream.json'],
  ['vendor/recharts-runtime.mjs', 'vendor/recharts-runtime.mjs'],
  ['vendor/oriz-theme.css', 'vendor/oriz-theme.css'],
  ['THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
  ['LICENSE', 'LICENSE'],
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
  ].map(name => [`licenses/${name}`, `licenses/${name}`]),
];

async function put(root, name, content) {
  const filename = path.join(root, name);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, content);
}

async function fixture(t) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'ldc-build-test-'));
  const root = path.join(workspace, 'private/ldc');
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  await copyFile(new URL('../scripts/build-static.mjs', import.meta.url), path.join(root, 'scripts/build-static.mjs'));
  for (const [source] of assets) {
    await put(root, source, source === 'index.html' ? '<meta content="connect-src \'none\'">' : `synthetic asset: ${source}\n`);
  }
  return root;
}

function build(root, args = []) {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/build-static.mjs'), ...args], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(result.error);
  return result;
}

function succeeds(root, args = []) {
  const result = build(root, args);
  assert.equal(result.status, 0, result.stderr);
}

async function snapshot(directory, relative = '') {
  const entries = [];
  for (const name of (await readdir(directory)).sort()) {
    const filename = path.join(directory, name);
    const key = relative ? `${relative}/${name}` : name;
    const info = await lstat(filename);
    if (info.isSymbolicLink()) entries.push([key, 'link', await readlink(filename)]);
    else if (info.isDirectory()) {
      entries.push([key, 'directory']);
      entries.push(...await snapshot(filename, key));
    } else entries.push([key, 'file', (await readFile(filename)).toString('base64')]);
  }
  return entries;
}

async function rejectsUnchanged(root, pattern, args = []) {
  const output = path.join(root, 'dist');
  const before = await snapshot(output);
  const result = build(root, args);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, pattern);
  assert.deepEqual(await snapshot(output), before);
}

async function linkOrSkip(t, target, filename, directory = false) {
  try {
    await symlink(target, filename, directory ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
    return true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`Symlink creation unavailable: ${error.code}`);
    return false;
  }
}

test('build copies only allowlisted assets and refreshes an existing clean output', async t => {
  const root = await fixture(t);
  await put(root, 'unlisted.txt', 'synthetic excluded source');
  succeeds(root);
  for (const [source, destination] of assets) {
    assert.deepEqual(await readFile(path.join(root, 'dist', destination)), await readFile(path.join(root, source)));
  }
  assert.deepEqual((await snapshot(path.join(root, 'dist'))).filter(([, type]) => type === 'file').map(([name]) => name).sort(), assets.map(([, name]) => name).sort());
  await put(root, 'src/app.mjs', 'updated synthetic asset');
  succeeds(root);
  assert.equal(await readFile(path.join(root, 'dist/src/app.mjs'), 'utf8'), 'updated synthetic asset');
});

for (const base of [undefined, '/', '/ldc/', '/tools/ldc-2/']) {
  test(`build emits portable asset URLs for ${base ?? 'default root'} without changing sources`, async t => {
    const root = await fixture(t);
    const prefix = base ?? '/';
    const html = `<meta content="connect-src 'none'">
<link href="/vendor/oriz-theme.css"><link href='/src/styles.css'>
<script type="module" src="/src/app.mjs"></script>
<a href="/openapi/upstream.json">Contract</a>
<a href="/api/status">API</a><a href="https://example.invalid/src/app.mjs">External</a>
<a href="//example.invalid/src/app.mjs">Origin</a><a href="#local">Fragment</a>`;
    const charts = "export const load = () => import('/vendor/recharts-runtime.mjs');\nconst api = '/api/status';\n";
    await put(root, 'index.html', html);
    await put(root, 'src/ui/charts.mjs', charts);
    await put(root, 'src/app.mjs', "import './ui/charts.mjs';\nconst api = '/api/status';\n");
    await put(root, 'runtime/credentials.json', 'synthetic excluded private marker');
    succeeds(root, base === undefined ? [] : ['--base-path', base]);
    const generated = await readFile(path.join(root, 'dist/index.html'), 'utf8');
    for (const asset of ['vendor/oriz-theme.css', 'src/styles.css', 'src/app.mjs', 'openapi/upstream.json']) {
      assert.ok(generated.includes(`${prefix}${asset}`), asset);
      const url = new URL(`${prefix}${asset}`, `https://example.invalid${prefix}`);
      assert.equal(url.pathname, `${prefix}${asset}`);
      assert.ok(await readFile(path.join(root, 'dist', url.pathname.slice(prefix.length))));
    }
    for (const unchanged of ['/api/status', 'https://example.invalid/src/app.mjs', '//example.invalid/src/app.mjs', '#local']) {
      assert.ok(generated.includes(`"${unchanged}"`), unchanged);
    }
    assert.equal(await readFile(path.join(root, 'dist/src/ui/charts.mjs'), 'utf8'), charts.replace("'/vendor/", `'${prefix}vendor/`));
    assert.equal(await readFile(path.join(root, 'src/ui/charts.mjs'), 'utf8'), charts);
    assert.equal(await readFile(path.join(root, 'index.html'), 'utf8'), html);
    assert.deepEqual(await readFile(path.join(root, 'dist/src/app.mjs')), await readFile(path.join(root, 'src/app.mjs')));
    assert.deepEqual((await snapshot(path.join(root, 'dist'))).filter(([, type]) => type === 'file').map(([name]) => name).sort(), assets.map(([, name]) => name).sort());
    succeeds(root);
    assert.equal(await readFile(path.join(root, 'dist/src/ui/charts.mjs'), 'utf8'), charts);
    assert.equal(await readFile(path.join(root, 'dist/index.html'), 'utf8'), html);
  });
}

for (const base of ['', 'ldc', '/ldc', '//host/', 'https://host/', '/../', '/ldc/../', '/./', '/ldc//', '/%2e%2e/', '/ldc\\x/', '/ldc/?x', '/ldc/#x', '/a b/', '/a\n/']) {
  test(`build rejects malformed base ${JSON.stringify(base)} before touching output`, async t => {
    const root = await fixture(t);
    succeeds(root);
    await rejectsUnchanged(root, /Invalid base path/, ['--base-path', base]);
  });
}

for (const args of [['--base-path'], ['--unknown', '/'], ['--base-path', '/', '--base-path', '/ldc/']]) {
  test(`build rejects malformed arguments ${JSON.stringify(args)}`, async t => {
    const root = await fixture(t);
    succeeds(root);
    await rejectsUnchanged(root, /Usage:/, args);
  });
}

for (const extra of ['private.json', 'src/ui/private.json', 'unused-directory/']) {
  test(`build rejects unexpected output ${extra} without modifying previous output`, async t => {
    const root = await fixture(t);
    succeeds(root);
    if (extra.endsWith('/')) await mkdir(path.join(root, 'dist', extra));
    else await put(root, `dist/${extra}`, 'synthetic private-file marker');
    await put(root, 'index.html', '<meta content="connect-src \'none\'">new source');
    await rejectsUnchanged(root, /unexpected entry/);
  });
}

for (const failure of ['missing asset', 'invalid CSP']) {
  test(`build preflights ${failure} before modifying previous output`, async t => {
    const root = await fixture(t);
    succeeds(root);
    await put(root, 'index.html', '<meta content="connect-src \'none\'">new source');
    if (failure === 'missing asset') await rm(path.join(root, assets.at(-1)[0]));
    else await put(root, 'index.html', '<html>no CSP</html>');
    await rejectsUnchanged(root, failure === 'missing asset' ? /ENOENT/ : /disable browser network connections/);
  });
}

for (const [name, linkedPath, directory] of [
  ['output root', 'dist', true],
  ['output parent', 'dist/src', true],
  ['output file', 'dist/index.html', false],
  ['source parent', 'src', true],
  ['source file', 'index.html', false],
  ['theme source parent', 'vendor', true],
  ['theme source file', 'vendor/oriz-theme.css', false],
  ['theme output file', 'dist/vendor/oriz-theme.css', false],
]) {
  test(`build rejects linked ${name} without changing output or link target`, async t => {
    const root = await fixture(t);
    succeeds(root);
    const outside = await mkdtemp(path.join(tmpdir(), 'ldc-build-link-target-'));
    t.after(() => rm(outside, { recursive: true, force: true }));
    const linked = path.join(root, linkedPath);
    const target = path.join(outside, 'target');
    await rename(linked, target);
    if (!await linkOrSkip(t, target, linked, directory)) return;
    const beforeTarget = directory ? await snapshot(target) : await readFile(target);
    await rejectsUnchanged(root, /Unsafe static build path/);
    assert.deepEqual(directory ? await snapshot(target) : await readFile(target), beforeTarget);
    assert.equal((await lstat(linked)).isSymbolicLink(), true);
  });
}
