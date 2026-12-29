import { mkdir, copyFile, readFile, writeFile, lstat, readdir, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const args = process.argv.slice(2);
if (args.length !== 0 && (args.length !== 2 || args[0] !== '--base-path')) {
  throw new Error('Usage: node scripts/build-static.mjs [--base-path /path/]');
}
const basePath = args.length ? args[1] : '/';
// Canonical URL paths only: no decoding, normalization, origin, or traversal.
if (!/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(basePath)) {
  throw new Error('Invalid base path: use / or slash-delimited alphanumeric, underscore, or hyphen segments ending in /');
}
// Vendored @chirag127/oriz-theme/static.css distributable from its dist/static.css.
// Include vendor/oriz-theme.css and third-party notices in server packages.
const themeSource = 'vendor/oriz-theme.css';
const files = [
  ['index.html', 'index.html'],
  ['src/app.mjs', 'src/app.mjs'],
  ['src/imports.mjs', 'src/imports.mjs'],
  ['src/analysis.mjs', 'src/analysis.mjs'],
  ['src/reference-analysis.mjs', 'src/reference-analysis.mjs'],
  ['src/styles.css', 'src/styles.css'],
  ...['dom', 'charts', 'portfolio', 'research', 'guide', 'connection', 'private-ledger'].map(name => [`src/ui/${name}.mjs`, `src/ui/${name}.mjs`]),
  ['openapi/upstream.json', 'openapi/upstream.json'],
  ['vendor/recharts-runtime.mjs', 'vendor/recharts-runtime.mjs'],
  [themeSource, 'vendor/oriz-theme.css'],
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
// Explicit allowlist: never copy runtime, credentials, reports, or a repository tree.
const output = path.join(root, 'dist');
const allowedFiles = new Set(files.map(([, destination]) => destination));
const allowedDirectories = new Set();
for (const destination of allowedFiles) {
  let directory = path.posix.dirname(destination);
  while (directory !== '.') {
    allowedDirectories.add(directory);
    directory = path.posix.dirname(directory);
  }
}
async function inspectPath(filename, directory) {
  const info = await lstat(filename);
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())
      || path.relative(filename, await realpath(filename)) !== '') {
    throw new Error('Unsafe static build path: expected a regular, non-linked asset or directory');
  }
}
async function inspectOutput(directory, relative = '') {
  await inspectPath(directory, true);
  for (const entry of await readdir(directory)) {
    const name = relative ? `${relative}/${entry}` : entry;
    const filename = path.join(directory, entry);
    if (allowedDirectories.has(name)) {
      await inspectOutput(filename, name);
    } else if (allowedFiles.has(name)) {
      await inspectPath(filename, false);
    } else {
      throw new Error('Static output contains an unexpected entry; use a clean output directory');
    }
  }
}

// Complete preflight before creating directories or overwriting previous output.
let outputExists = true;
try { await lstat(output); }
catch (error) {
  if (error.code !== 'ENOENT') throw error;
  outputExists = false;
}
if (outputExists) await inspectOutput(output);
const checkedParents = new Set();
for (const [source] of files) {
  const filename = path.resolve(root, source);
  let parent = root;
  for (const component of source.split('/').slice(0, -1)) {
    parent = path.join(parent, component);
    if (!checkedParents.has(parent)) {
      await inspectPath(parent, true);
      checkedParents.add(parent);
    }
  }
  await inspectPath(filename, false);
}
const html = await readFile(path.join(root, 'index.html'), 'utf8');
if (!html.includes("connect-src 'none'")) throw new Error('Static build must disable browser network connections');

function rewriteAssetReferences(source, content) {
  if (basePath === '/') return content;
  if (source === 'index.html') {
    return content.replace(/\b(href|src)=(['"])\/([^'"]+)\2/g, (reference, attribute, quote, asset) =>
      allowedFiles.has(asset) ? `${attribute}=${quote}${basePath}${asset}${quote}` : reference);
  }
  if (source === 'src/ui/charts.mjs') {
    return content.replaceAll("import('/vendor/recharts-runtime.mjs')", `import('${basePath}vendor/recharts-runtime.mjs')`);
  }
  return content;
}

await mkdir(output, { recursive: true });
for (const [source, destination] of files) {
  const target = path.join(output, destination);
  await mkdir(path.dirname(target), { recursive: true });
  if (basePath !== '/' && (source === 'index.html' || source === 'src/ui/charts.mjs')) {
    const content = source === 'index.html' ? html : await readFile(path.join(root, source), 'utf8');
    await writeFile(target, rewriteAssetReferences(source, content));
  } else {
    await copyFile(path.join(root, source), target);
  }
}
console.log(`Static asset build complete: ${files.length} files; base path ${basePath}; no private runtime copied.`);
