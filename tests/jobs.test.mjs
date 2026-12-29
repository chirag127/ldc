import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../scripts/analyze-snapshot.mjs', import.meta.url));
const fixture = readFileSync(new URL('../automation/synthetic-snapshot.json', import.meta.url), 'utf8');
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'ldc-job-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, 'snapshot.json');
  const output = join(root, 'report.json');
  writeFileSync(input, fixture);
  return { root, input, output };
}
function execute(input, output, extra = []) {
  const child = spawnSync(process.execPath, [runner, '--input', input, '--output', output, ...extra], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  const lines = (child.status === 0 ? child.stdout : child.stderr).trim().split('\n');
  assert.equal(lines.length, 1);
  const summary = JSON.parse(lines[0]);
  assert.equal(summary.schema, 'ldc-job-summary/v1');
  assert.match(summary.runId, /^[0-9a-f-]{36}$/);
  assert.equal(child.status === 0 ? child.stderr : child.stdout, '');
  return { ...child, summary };
}

test('writes a real offline report atomically with unique run IDs', t => {
  const { root, input, output } = workspace(t);
  const first = execute(input, output, ['--as-of', '2025-01-01']);
  assert.equal(first.status, 0);
  assert.equal(first.summary.rowCount, 1);
  const report = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(report.runId, first.summary.runId);
  assert.equal(report.mode, 'offline');
  assert.equal(report.summary.invested, 100);
  assert.equal(report.summary.netEarned, 10);
  assert.ok(Math.abs(report.summary.closedXirrPercent - 10) < 1e-7);
  assert.equal(report.asOf, '2025-01-01');
  assert.ok(report.charts.length > 0);
  const second = execute(input, output);
  assert.equal(second.status, 0);
  assert.notEqual(second.summary.runId, first.summary.runId);
  assert.equal(JSON.parse(readFileSync(output, 'utf8')).runId, second.summary.runId);
  assert.deepEqual(readdirSync(root).sort(), ['report.json', 'snapshot.json']);
});

test('invalid and oversized input preserve the previous report without leaking payloads', t => {
  const { root, input, output } = workspace(t);
  writeFileSync(output, 'previous-report');
  for (const bad of ['{"secret":"SENSITIVE-CONTENT"', '{"schema":"unknown"}', Buffer.alloc(5 * 1024 * 1024 + 1, 32), Buffer.from([0xff])]) {
    writeFileSync(input, bad);
    const result = execute(input, output);
    assert.equal(result.status, 3);
    assert.equal(result.summary.code, 'invalid_input');
    assert.equal(readFileSync(output, 'utf8'), 'previous-report');
    assert.ok(!result.stderr.includes('SENSITIVE-CONTENT'));
    assert.ok(!result.stderr.includes(root));
    assert.deepEqual(readdirSync(root).sort(), ['report.json', 'snapshot.json']);
  }
});

test('an overlapping owner is not removed or overwritten', t => {
  const { root, input, output } = workspace(t);
  writeFileSync(output, 'previous-report');
  const lock = `${output}.lock`;
  mkdirSync(lock);
  const marker = '{"runId":"another-owner","pid":123}';
  writeFileSync(join(lock, 'owner.json'), marker);
  const result = execute(input, output);
  assert.equal(result.status, 5);
  assert.equal(result.summary.code, 'locked');
  assert.equal(readFileSync(join(lock, 'owner.json'), 'utf8'), marker);
  assert.equal(readFileSync(output, 'utf8'), 'previous-report');
  assert.deepEqual(readdirSync(root).sort(), ['report.json', 'report.json.lock', 'snapshot.json']);
});

test('refuses identical paths, hardlink collisions, and non-file output', t => {
  const { input, output } = workspace(t);
  assert.equal(execute(input, input).status, 4);
  assert.equal(readFileSync(input, 'utf8'), fixture);
  linkSync(input, output);
  assert.equal(execute(input, output).status, 4);
  assert.equal(readFileSync(input, 'utf8'), fixture);
  rmSync(output);
  mkdirSync(output);
  assert.equal(execute(input, output).status, 4);
  assert.deepEqual(readdirSync(output), []);
});

test('refuses output symlinks without following them', t => {
  const { input, output } = workspace(t);
  try { symlinkSync(input, output, 'file'); }
  catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('Windows account lacks file-symlink privilege');
    throw error;
  }
  assert.equal(execute(input, output).status, 4);
  assert.equal(readFileSync(input, 'utf8'), fixture);
});

test('logs only sanitized status and report replaces personal labels', t => {
  const { root, input, output } = workspace(t);
  const data = JSON.parse(fixture);
  data.source = 'PRIVATE-SOURCE';
  data.scope = 'PRIVATE-SCOPE';
  data.loans[0].id = 'PRIVATE-LOAN-ID';
  data.loans[0].token = 'PRIVATE-TOKEN';
  writeFileSync(input, JSON.stringify(data));
  const result = execute(input, output);
  assert.equal(result.status, 0);
  const report = readFileSync(output, 'utf8');
  assert.ok(report.includes('loan-1'));
  for (const sensitive of ['PRIVATE-', root, input, output]) {
    assert.ok(!result.stdout.includes(sensitive));
    assert.ok(!result.stderr.includes(sensitive));
    assert.ok(!report.includes(sensitive));
  }
  assert.deepEqual(Object.keys(result.summary).sort(), ['code', 'rowCount', 'runId', 'schema', 'status', 'warningCount']);
});

test('usage and filesystem failures are machine-readable and do not alter output', t => {
  const { root, input, output } = workspace(t);
  writeFileSync(output, 'previous-report');
  for (const args of [['--as-of', '2025-02-30'], ['--unknown', 'PRIVATE-ARG'], ['--input', 'PRIVATE-PATH']]) {
    const result = execute(input, output, args);
    assert.equal(result.status, 2);
    assert.equal(result.summary.code, 'usage');
    assert.ok(!result.stderr.includes('PRIVATE-'));
    assert.equal(readFileSync(output, 'utf8'), 'previous-report');
  }
  const absent = execute(join(root, 'PRIVATE-MISSING'), output);
  assert.equal(absent.status, 6);
  assert.equal(absent.summary.code, 'io_failure');
  assert.ok(!absent.stderr.includes(root));
  assert.ok(!absent.stderr.includes('PRIVATE-MISSING'));
  assert.equal(readFileSync(output, 'utf8'), 'previous-report');
  const unavailableParent = execute(input, join(root, 'missing', 'report.json'));
  assert.equal(unavailableParent.status, 6);
  assert.equal(unavailableParent.summary.code, 'io_failure');
  assert.deepEqual(readdirSync(root).sort(), ['report.json', 'snapshot.json']);
});
