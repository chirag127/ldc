#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseImport } from '../src/imports.mjs';
import { analyze } from '../src/analysis.mjs';

// Offline only. The output is one atomically replaced JSON report, not a directory.
// Exit codes: 0 success; 2 usage; 3 invalid input; 4 unsafe output;
// 5 another owner holds the lock; 6 filesystem failure; 7 analysis failure.
// Locks are never stolen (including after a crash). An operator must confirm that
// the owner has stopped before manually removing a stale <output>.lock directory.
const MAX_BYTES = 5 * 1024 * 1024;
const runId = randomUUID();
const errors = {
  usage: 2, invalid_input: 3, unsafe_output: 4, locked: 5,
  io_failure: 6, analysis_failure: 7,
};
class JobError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new JobError(code); };
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
function maybeStat(path) {
  try { return lstatSync(path); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function argumentsFor(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    if (!['--input', '--output', '--as-of'].includes(flag) || Object.hasOwn(options, flag) || !argv[index + 1] || argv[index + 1].startsWith('--')) fail('usage');
    options[flag] = argv[index + 1];
  }
  if (!options['--input'] || !options['--output']) fail('usage');
  const asOf = options['--as-of'] ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(Date.parse(`${asOf}T00:00:00Z`)) || new Date(`${asOf}T00:00:00Z`).toISOString().slice(0, 10) !== asOf) fail('usage');
  return { input: resolve(options['--input']), output: resolve(options['--output']), asOf };
}
function readSnapshot(input) {
  const initial = lstatSync(input);
  if (!initial.isFile() || initial.isSymbolicLink()) fail('invalid_input');
  const fd = openSync(input, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !sameFile(initial, info) || info.size < 1 || info.size > MAX_BYTES) fail('invalid_input');
    // An extra byte detects growth without ever allocating or reading unbounded data.
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== info.size) fail('invalid_input');
    let snapshot;
    try { snapshot = parseImport(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))); }
    catch { fail('invalid_input'); }
    return { snapshot, info };
  } finally { closeSync(fd); }
}
function checkOutput(output, input, inputInfo) {
  if (pathKey(output) === pathKey(realpathSync(input))) fail('unsafe_output');
  const info = maybeStat(output);
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || sameFile(info, inputInfo))) fail('unsafe_output');
  return info;
}
function acquireLock(path) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') fail('locked'); throw error; }
  const identity = lstatSync(path);
  const ownerPath = join(path, 'owner.json');
  const owner = JSON.stringify({ runId, pid: process.pid });
  try { writeFileSync(ownerPath, owner, { flag: 'wx', mode: 0o600 }); }
  catch (error) { try { rmdirSync(path); } catch {} throw error; }
  return () => {
    // Never recursively delete a lock or remove another owner's files.
    try {
      const current = lstatSync(path);
      const marker = lstatSync(ownerPath);
      if (!current.isDirectory() || current.isSymbolicLink() || !sameFile(identity, current) || !marker.isFile() || marker.isSymbolicLink() || marker.size !== Buffer.byteLength(owner)) return;
      if (readFileSync(ownerPath, 'utf8') !== owner) return;
      unlinkSync(ownerPath);
      rmdirSync(path);
    } catch { /* A changed owner or failed cleanup leaves a conservative stale lock. */ }
  };
}
function run() {
  const options = argumentsFor(process.argv.slice(2));
  const { snapshot, info } = readSnapshot(options.input);
  // Canonicalizing the existing parent makes aliases share one lock. The caller
  // must create the parent explicitly; the runner never creates output trees.
  const output = join(realpathSync(dirname(options.output)), basename(options.output));
  const before = checkOutput(output, options.input, info);
  const unlock = acquireLock(`${output}.lock`);
  let temporary;
  try {
    let result;
    try {
      // Loan identifiers can themselves identify a person. Use report-local labels
      // in every chart; never persist raw input, source labels or account metadata.
      const rows = snapshot.rows.map((row, index) => ({ ...row, id: `loan-${index + 1}` }));
      result = analyze(rows, { asOf: options.asOf });
    } catch { fail('analysis_failure'); }
    const report = {
      schema: 'ldc-analysis-report/v1', runId, generatedAt: new Date().toISOString(),
      asOf: options.asOf, mode: 'offline',
      snapshot: { capturedAt: snapshot.capturedAt, complete: snapshot.complete },
      warnings: snapshot.warnings, ...result,
    };
    const candidate = join(dirname(output), `.${basename(output)}.${runId}.tmp`);
    const fd = openSync(candidate, 'wx', 0o600);
    temporary = candidate;
    try { writeFileSync(fd, `${JSON.stringify(report)}\n`); fsyncSync(fd); }
    finally { closeSync(fd); }
    const current = checkOutput(output, options.input, info);
    if ((before === null) !== (current === null) || (before && !sameFile(before, current))) fail('unsafe_output');
    // Same-directory rename publishes the whole report in one step; never truncate
    // the old output. On failure the old report remains intact.
    renameSync(temporary, output);
    temporary = undefined;
    return { schema: 'ldc-job-summary/v1', runId, status: 'ok', code: 'ok', rowCount: snapshot.rows.length, warningCount: snapshot.warnings.length };
  } finally {
    if (temporary) { try { unlinkSync(temporary); } catch {} }
    unlock();
  }
}
try {
  process.stdout.write(`${JSON.stringify(run())}\n`);
} catch (error) {
  const code = error instanceof JobError ? error.code : 'io_failure';
  // Never include exception text, paths, arguments, row IDs, or payload content.
  process.stderr.write(`${JSON.stringify({ schema: 'ldc-job-summary/v1', runId, status: 'error', code })}\n`);
  process.exitCode = errors[code];
}
