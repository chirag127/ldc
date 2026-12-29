import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const load = name => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
const check = load('check');
const offline = load('offline-analysis');
const tokens = value => value.trim().split(/\s+/);
// Read scalar commands (including literal/folded blocks), not run mappings.
function commands(source) {
  const lines = source.split(/\r?\n/);
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^([\t ]*(?:-[\t ]+)?)run:[\t ]*(.*)$/);
    // An empty run value introduces a mapping (for example defaults.run), not a command.
    if (!match || match[2] === '') continue;
    let value = match[2];
    if (/^[|>][-+]?\s*$/.test(value)) {
      const parts = [];
      while (i + 1 < lines.length && (lines[i + 1].trim() === '' || lines[i + 1].search(/\S/) > match[1].length)) {
        parts.push(lines[++i].trim());
      }
      value = parts.join(' ');
    }
    result.push(tokens(value.replace(/^(['"])(.*)\1$/, '$2')));
  }
  return result;
}
function block(source, key) {
  const lines = source.split(/\r?\n/);
  const index = lines.findIndex(line => new RegExp(`^\\s*['"]?${key}['"]?:`).test(line));
  assert.notEqual(index, -1, `${key} is required`);
  const indent = lines[index].search(/\S/);
  const value = [];
  for (let i = index + 1; i < lines.length; i++) {
    if (lines[i].trim() && lines[i].search(/\S/) <= indent) break;
    value.push(lines[i]);
  }
  return value.join('\n');
}
function fields(source) {
  return [...source.matchAll(/^[\t ]*([\w-]+):[\t ]*(.*?)[\t ]*$/gm)].map(([, key, value]) => [key, value.replace(/^(['"])(.*)\1$/, '$2')]);
}

test('workflows are bounded read-only jobs with pinned tools and no data transport', () => {
  const pins = [
    'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683',
    'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
  ];
  for (const source of [check, offline]) {
    assert.deepEqual(fields(block(source, 'permissions')), [['contents', 'read']]);
    const uses = [...source.matchAll(/\buses:\s*([^\s#]+)/g)].map(match => match[1]);
    assert.deepEqual(uses, source === check ? [...pins, ...pins, pins[0], 'actions/setup-python@ece7cb06caefa5fff74198d8649806c4678c61a1'] : pins);
    const jobs = block(source, 'jobs').split(/\r?\n/)
      .flatMap(line => line.match(/^  ([\w-]+):\s*$/)?.[1] ?? []);
    for (const job of jobs) {
      const section = block(source, job);
      assert.deepEqual(fields(block(section, 'with')), [['persist-credentials', 'false']]);
      assert.ok(fields(section).some(([key, value]) => key === 'runs-on' && value === 'ubuntu-latest'));
      assert.ok(fields(section).some(([key, value]) => key === 'timeout-minutes' && Number(value) > 0 && Number(value) <= 10));
    }
    const timeouts = [...source.matchAll(/timeout-minutes:\s*(\d+)/g)].map(match => Number(match[1]));
    assert.ok(timeouts.length > 0 && timeouts.every(value => value > 0 && value <= 10));
    const concurrency = block(source, 'concurrency');
    assert.match(concurrency, /group:.*github\.workflow.*github\.ref/);
    assert.match(concurrency, /cancel-in-progress:\s*(?:true|false)\b/);
    assert.doesNotMatch(source, /\b(?:secrets|inputs)\s*\.|\b(?:schedule|pull_request_target|workflow_run|workflow_call|environment|env|container|services|cache|continue-on-error)\s*:/);
    assert.doesNotMatch(source, /(?:upload-artifact|download-artifact|actions\/cache|id-token|write-all|contents:\s*write)/);
    // Only ref/workflow expressions may influence cancellation, never commands or inputs.
    const expressions = [...source.matchAll(/\$\{\{(.*?)\}\}/g)].map(match => match[1].trim());
    assert.ok(expressions.every(value => ['github.workflow', 'github.ref'].includes(value)));
  }
});

test('public CI installs without lifecycle scripts then checks, builds and runs scoped tests', () => {
  assert.deepEqual(fields(block(check, 'on')).map(([name]) => name).sort(), ['pull_request', 'push', 'workflow_dispatch']);
  const jobs = block(check, 'jobs').split(/\r?\n/)
    .flatMap(line => line.match(/^  ([\w-]+):\s*$/)?.[1] ?? []);
  assert.deepEqual(jobs, ['check', 'worker', 'python-exporter']);
  const runs = commands(block(check, 'check'));
  assert.deepEqual(runs.slice(0, 3), [
    ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
    ['npm', 'run', 'check'],
    ['npm', 'run', 'build'],
  ]);
  assert.equal(runs.length, 4, 'No publishing, account reads or extra shell commands');
  assert.deepEqual(runs[3].slice(0, 2), ['node', '--test']);
  const selected = runs[3].slice(2);
  for (const name of ['reference-analysis', 'charts', 'imports', 'saved-datasets', 'jobs', 'server', 'build', 'automation-workflows', 'connection']) {
    assert.ok(selected.includes(`tests/${name}.test.mjs`), `Missing ${name} coverage`);
  }
  assert.ok(selected.every(name => /^tests\/[\w-]+\.test\.mjs$/.test(name)));
});

 test('Worker CI installs and tests only its isolated package', () => {
   const worker = block(check, 'worker');
   assert.deepEqual(fields(block(worker, 'defaults')), [['run', ''], ['working-directory', 'worker']]);
   assert.deepEqual(commands(worker), [
     ['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
     ['npm', 'test'],
   ]);
   assert.equal(fields(worker).filter(([key]) => key === 'working-directory').length, 1);
   assert.ok(fields(worker).some(([key, value]) => key === 'node-version' && value === '24'));
 });

 test('Python CI installs declared web dependencies and runs only synthetic exporter tests', () => {
   const python = block(check, 'python-exporter');
   assert.ok(fields(python).some(([key, value]) => key === 'python-version' && value === '3.13'));
   assert.deepEqual(commands(python), [
     ['python', '-m', 'pip', 'install', '--no-cache-dir', "'.[web]'"],
     ['python', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_d1_export.py'],
     ['python', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_datasets.py'],
   ]);
   assert.ok(!fields(python).some(([key]) => key === 'working-directory'));
 });

test('offline dispatch has only fixed synthetic commands and produces an offline report', t => {
  assert.deepEqual(fields(block(offline, 'on')), [['workflow_dispatch', '']]);
  const runs = commands(offline);
  assert.deepEqual(runs, [
    ['mkdir', '-p', '.job-output'],
    ['node', 'scripts/analyze-snapshot.mjs', '--input', 'automation/synthetic-snapshot.json', '--output', '.job-output/report.json', '--as-of', '2025-01-01'],
  ]);
  const workspace = mkdtempSync(join(tmpdir(), 'ldc-workflow-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(join(workspace, runs[0][2]), { recursive: true });
  const args = runs[1].slice(1);
  args[0] = join(root, args[0]);
  args[2] = join(root, args[2]);
  const child = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, '');
  const report = JSON.parse(readFileSync(join(workspace, args[4]), 'utf8'));
  assert.equal(report.mode, 'offline');
  assert.equal(report.asOf, '2025-01-01');
  assert.equal(report.summary.invested, 100);
  assert.equal(report.summary.netEarned, 10);
  assert.ok(Math.abs(report.summary.closedXirrPercent - 10) < 1e-7);
});
