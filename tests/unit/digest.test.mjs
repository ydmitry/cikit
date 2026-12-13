// lib/digest.mjs: a CI log of any size as a few lines and a signature that survives timestamps and numbers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digestFile, digestLog } from '../../lib/digest.mjs';
import { startClock } from '../support/speed.mjs';

const DIGEST_MODULE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'lib', 'digest.mjs');

/** A temporary folder that goes away when the test ends. */
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-digest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The excerpt lines that show log text, without the "…" gap markers. */
const shown = (digest) => digest.excerpt.filter((line) => line !== '…');

/**
 * digestFile on `file` in a child process whose heap (64 MB) could not hold the log, or a long line of it,
 * as one string. Returns the digest the child printed. `dir` holds the child's script.
 */
function digestInSmallHeap(dir, file) {
  const probe = path.join(dir, 'probe.mjs');
  fs.writeFileSync(
    probe,
    `import { digestFile } from ${JSON.stringify(pathToFileURL(DIGEST_MODULE).href)};\n` +
      `process.stdout.write(JSON.stringify(digestFile(process.argv[2], { name: 'big' })));\n`,
  );
  const r = spawnSync(process.execPath, ['--max-old-space-size=64', probe, file], { encoding: 'utf8', maxBuffer: 1 << 20, timeout: 50000 });
  assert.equal(r.status, 0, `${r.signal ?? ''} ${r.stderr.slice(0, 500)}`);
  return JSON.parse(r.stdout);
}

/** A build log with one compiler error, an Nx summary and a final exit line. */
const BUILD_LOG = [
  '2026-12-10T07:29:10.1000000Z ##[group]Run npx nx run-many -t build',
  '2026-12-10T07:29:11.1000000Z > nx run shop-web:build',
  '2026-12-10T07:29:40.1234567Z libs/cart/src/total.ts:42:17 - error TS2345: Argument of type string is not assignable to parameter of type number.',
  '2026-12-10T07:29:40.2234567Z 42     return add(a, "2");',
  '2026-12-10T07:29:41.0000000Z  NX   Running target build for 3 projects failed',
  '2026-12-10T07:29:41.0000001Z Failed tasks:',
  '2026-12-10T07:29:41.0000002Z ',
  '2026-12-10T07:29:41.0000003Z - shop-web:build',
  '2026-12-10T07:29:41.0000004Z - cart:test',
  '2026-12-10T07:29:42.0000000Z ##[error]Process completed with exit code 1.',
].join('\n');

// ---------------------------------------------------------------------------------------- signature

test('digest: a signature is ten hex digits', () => {
  assert.match(digestLog(BUILD_LOG, { name: 'build' }).signature, /^[0-9a-f]{10}$/);
});

test('digest: two logs that differ only in timestamps and line numbers share a signature', () => {
  const later = BUILD_LOG.replaceAll('2026-12-10T07:29', '2026-12-11T09:01')
    .replace('total.ts:42:17', 'total.ts:57:17')
    .replace('42     return', '57     return');
  const a = digestLog(BUILD_LOG, { name: 'build' });
  const b = digestLog(later, { name: 'build' });
  assert.equal(a.signature, b.signature);
  assert.deepEqual(a.excerpt.length, b.excerpt.length);
});

test('digest: hashes, durations and counts do not change the signature', () => {
  const a = digestLog('Error: step failed after 12.5s on 9f8e7d6c5b4a (pid 4821, 3 retries)', { name: 'x' });
  const b = digestLog('Error: step failed after 340ms on 0123456789abcdef (pid 17, 9 retries)', { name: 'x' });
  assert.equal(a.signature, b.signature);
});

test('digest: another error gives another signature', () => {
  const other = BUILD_LOG.replace('TS2345', 'TS9999').replace('Argument of type string', 'Property x does not exist');
  assert.notEqual(digestLog(other, { name: 'build' }).signature, digestLog(BUILD_LOG, { name: 'build' }).signature);
});

test('digest: the same error under another name gives another signature', () => {
  assert.notEqual(digestLog(BUILD_LOG, { name: 'build' }).signature, digestLog(BUILD_LOG, { name: 'lint' }).signature);
  assert.equal(digestLog(BUILD_LOG).signature, digestLog(BUILD_LOG, { name: '' }).signature);
});

test('digest: the signature rests on the first five distinct error lines', () => {
  const first = ['Error: alpha', 'Error: beta', 'Error: gamma', 'Error: beta', 'Error: delta', 'Error: epsilon'];
  const withLate = (late) => [...first, late].join('\n');
  assert.equal(digestLog(withLate('Error: zeta')).signature, digestLog(withLate('Error: eta')).signature);
  assert.notEqual(digestLog(withLate('Error: zeta')).signature, digestLog(first.slice(0, 4).join('\n')).signature);
});

test('digest: a log without an error line is signed by its last lines, not by the numbers in them', () => {
  const a = digestLog('start 1\nwork 2\nkilled at 10:01:02\n', { name: 'x' });
  const b = digestLog('start 7\nwork 9\nkilled at 11:12:13\n', { name: 'x' });
  const c = digestLog('start 1\nwork 2\nstopped at 10:01:02\n', { name: 'x' });
  assert.equal(a.signature, b.signature);
  assert.notEqual(a.signature, c.signature);
});

// ------------------------------------------------------------------------------- what is an error

const ERROR_LINES = [
  '##[error]Process completed',
  'src/app.ts(3,4): error TS2322: Type string is not assignable',
  'ERROR in ./src/main.ts',
  'ERROR: build failed',
  'ERROR] build failed',
  '  ✖ 3 problems found',
  '  × lint failed',
  'FAIL src/cart.test.ts',
  'Tests FAILED: 2',
  'Build FAILURE detected',
  '  ● Cart › adds an item',
  'TypeError: x is not a function',
  'AssertionError: expected 1 to be 2',
  'Error: connect ECONNREFUSED',
  'npm ERR! code ELIFECYCLE',
  'npm error code E404',
  'ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL',
  "Cannot find module 'left-pad'",
  "Cannot find name 'foo'",
  'NG8002: Cannot bind to a property',
  '  12:5  error  Unexpected console statement',
  'Failed tasks:',
  ' NX   Running target build failed',
  'Process completed with exit code 2',
  'The command exited with status 3',
  'script returned exit code 1',
  'the request timed out after waiting',
  'Timeout: step took too long, timed out',
  'FATAL: out of space',
  'fatal: bad object HEAD',
  'Traceback (most recent call last):',
  '> Task :app:compile BUILD FAILED',
  'Expected 3 to equal 4',
  'UnhandledPromiseRejection: nobody caught it',
  'Segmentation fault (core dumped)',
  'FATAL ERROR: heap out of memory',
  'container was OOMKilled',
];

test('digest: each known error shape counts as an error line', () => {
  for (const line of ERROR_LINES) {
    assert.equal(digestLog(`ok\n${line}\nok`).errorCount, 1, `should count: ${line}`);
  }
});

// Lines that look like errors, or like part of one, and are not: the first group would match a pattern
// without the noise list, the rest never matched.
const CALM_LINES = [
  'ERROR: 0 errors',
  'Error: no errors found',
  'Error: errors: 0',
  'Error: continue-on-error is set',
  'Error: on-error handler registered',
  'Error: --no-error-on-unmatched-pattern given',
  'Error: built without errors',
  '[Pipeline] Error: not a failure',
  '  shell: Error: not a failure',
  '  env: Error: not a failure',
  '  with: Error: not a failure',
  'all good',
  'Process completed with exit code 0',
  'finished with 0 errors',
  '',
  '   ',
];

test('digest: noise that mentions errors, and blank lines, are not error lines', () => {
  for (const line of CALM_LINES) {
    assert.equal(digestLog(`ok\n${line}\nok`).errorCount, 0, `should not count: ${JSON.stringify(line)}`);
  }
});

test('digest: extra patterns add error lines; a broken pattern is ignored', () => {
  const text = 'ok\nWARN deprecated api\nok';
  assert.equal(digestLog(text).errorCount, 0);
  assert.equal(digestLog(text, { extraPatterns: ['^WARN deprecated'] }).errorCount, 1);
  assert.equal(digestLog(text, { extraPatterns: ['(unclosed', 'deprecated'] }).errorCount, 1);
  assert.equal(digestLog(text, { extraPatterns: [/deprecated/g] }).errorCount, 1);
  // A noise pattern still wins over an extra pattern, as it does over the built-in ones.
  assert.equal(digestLog('WARN 0 errors', { extraPatterns: ['WARN'] }).errorCount, 0);
});

test('digest: the same regular expression works for every line, whatever its flags', () => {
  const text = 'WARN one\nWARN two\nWARN three';
  assert.equal(digestLog(text, { extraPatterns: [/WARN/g] }).errorCount, 3);
  assert.equal(digestLog(text, { extraPatterns: [/WARN/y] }).errorCount, 3);
});

// ------------------------------------------------------------------------------------- the excerpt

test('digest: the excerpt names the cause with line numbers and leaves the noise out', () => {
  const noise = Array.from({ length: 3000 }, (_, i) => `2026-12-10T07:20:00.0000000Z compiling chunk ${i} ok, 0 errors`).join('\n');
  const d = digestLog(`${noise}\n${BUILD_LOG}`, { name: 'build' });
  assert.equal(d.totalLines, 3010);
  assert.ok(d.excerpt.some((l) => l.startsWith('L3003: ') && l.includes('error TS2345')), d.excerpt.join('\n'));
  assert.ok(shown(d).length <= 14);
  assert.ok(!d.excerpt.some((l) => l.includes('compiling chunk')));
});

test('digest: a line shows one before the error and two after it, and a gap shows as an ellipsis', () => {
  const filler = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `filler ${from + i}`);
  const log = [...filler(1, 20), 'Error: first', 'after one', 'after two', 'after three', ...filler(25, 60), 'Error: second'].join('\n');
  const d = digestLog(log);
  assert.deepEqual(d.excerpt, [
    'L20: filler 20',
    'L21: Error: first',
    'L22: after one',
    'L23: after two',
    '…',
    'L60: filler 60',
    'L61: Error: second',
  ]);
});

test('digest: errors that sit within three lines of each other are one failure site', () => {
  const log = ['a', 'Error: one', 'b', 'c', 'Error: two', 'd', 'e', 'f', 'g', 'h', 'Error: three'].join('\n');
  const d = digestLog(log);
  assert.equal(d.errorCount, 3);
  assert.deepEqual(d.excerpt, ['L1: a', 'L2: Error: one', 'L3: b', 'L4: c', 'L5: Error: two', 'L6: d', 'L7: e', '…', 'L10: h', 'L11: Error: three']);
});

test('digest: a line that appears twice is shown once', () => {
  const log = ['Error: boom', 'at foo', 'x1', 'x2', 'x3', 'x4', 'Error: boom', 'at foo'].join('\n');
  assert.equal(shown(digestLog(log)).filter((l) => l.endsWith('Error: boom')).length, 1);
});

test('digest: many failure sites stay inside the line budget; the first cause and the last summary survive', () => {
  const lines = [];
  for (let k = 0; k < 10; k++) {
    for (let f = 0; f < 5; f++) lines.push(`step ${k}.${f} ok`);
    lines.push(`Error: site ${k} broke`, `details of site ${k}`);
  }
  lines.push('##[error]Process completed with exit code 1.');
  const d = digestLog(lines.join('\n'));
  assert.equal(d.errorCount, 11);
  assert.ok(shown(d).length <= 14, `${shown(d).length} lines`);
  assert.ok(d.excerpt.some((l) => l.endsWith('Error: site 0 broke')));
  assert.ok(d.excerpt.some((l) => l.endsWith('##[error]Process completed with exit code 1.')));
  for (const k of [3, 4, 5, 6, 7, 8]) {
    assert.ok(!d.excerpt.some((l) => l.endsWith(`Error: site ${k} broke`)), `site ${k} makes room for the summary`);
  }
});

test('digest: maxLines sets the budget', () => {
  const lines = Array.from({ length: 40 }, (_, i) => (i % 5 === 0 ? `Error: broke at ${i}` : `ok ${i}`));
  assert.ok(shown(digestLog(lines.join('\n'), { maxLines: 6 })).length <= 6);
  assert.ok(shown(digestLog(lines.join('\n'), { maxLines: 30 })).length > 14);
  assert.ok(shown(digestLog(lines.join('\n'))).length <= 14, 'the default is 14');
  assert.ok(shown(digestLog(lines.join('\n'), { maxLines: 0 })).length <= 14, '0 is not a budget');
  assert.ok(shown(digestLog(lines.join('\n'), { maxLines: 'many' })).length <= 14);
});

test('digest: a log with no error line gives its last lines', () => {
  const log = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const d = digestLog(log);
  assert.equal(d.errorCount, 0);
  assert.equal(d.totalLines, 30);
  assert.equal(d.excerpt.length, 12);
  assert.equal(d.excerpt[0], 'L19: line 19');
  assert.equal(d.excerpt.at(-1), 'L30: line 30');
  assert.equal(digestLog(log, { maxLines: 5 }).excerpt.length, 5);
});

test('digest: blank lines at the end of a log are not the tail', () => {
  const d = digestLog('step one\nstep two\nkilled\n\n   \n');
  assert.deepEqual(d.excerpt, ['L1: step one', 'L2: step two', 'L3: killed']);
});

test('digest: an empty log has an empty excerpt and no errors', () => {
  for (const text of ['', '\n', '   ']) {
    const d = digestLog(text);
    assert.equal(d.errorCount, 0);
    assert.deepEqual(d.excerpt, []);
    assert.deepEqual(d.failedTasks, []);
    assert.match(d.signature, /^[0-9a-f]{10}$/);
  }
});

test('digest: a long line is cut at 220 characters', () => {
  const d = digestLog(`Error: ${'x'.repeat(500)}`);
  assert.equal(d.excerpt.length, 1);
  assert.equal(d.excerpt[0], `L1: ${`Error: ${'x'.repeat(500)}`.slice(0, 219)}…`);
});

// ------------------------------------------------------------------------------- cleaning the lines

test('digest: colour codes, carriage returns and a byte order mark are removed', () => {
  const d = digestLog('\uFEFFfirst\r\n\x1b[31mError: boom\x1b[0m\r\nlast\r\n');
  assert.deepEqual(d.excerpt, ['L1: first', 'L2: Error: boom', 'L3: last']);
});

test('digest: timestamps are removed, bare or in square brackets', () => {
  const d = digestLog(
    [
      '2026-12-10T07:29:40Z start',
      '[2026-12-10T07:29:41.123Z] Error: bracketed',
      '2026-12-10T07:29:42.5000000Z Error: bare',
    ].join('\n'),
  );
  assert.deepEqual(d.excerpt, ['L1: start', 'L2: Error: bracketed', 'L3: Error: bare']);
});

test('digest: a tab-separated row of job, step and timestamped text loses its job and step columns', () => {
  const d = digestLog('build\tRun tests\t2026-12-10T07:29:40.1234567Z Error: boom\nbuild\tRun tests\tplain text with a tab');
  assert.deepEqual(d.excerpt, ['L1: Error: boom', 'L2: build\tRun tests\tplain text with a tab']);
});

test('digest: group and command markers are removed from the front of a line, error markers are kept', () => {
  assert.deepEqual(digestLog('##[group]Run npm test\n##[command]npm test\n##[endgroup]').excerpt, ['L1: Run npm test', 'L2: npm test']);
  assert.deepEqual(digestLog('##[error]Process completed with exit code 1.').excerpt, ['L1: ##[error]Process completed with exit code 1.']);
});

// ----------------------------------------------------------------------------------- Nx failed tasks

test('digest: failed Nx tasks come from the Failed tasks list', () => {
  assert.deepEqual(digestLog(BUILD_LOG).failedTasks, ['shop-web:build', 'cart:test']);
});

test('digest: failed Nx tasks come from crossed-out task lines too, each once', () => {
  const log = ['✖ nx run shop-web:build', '× lib/ui:lint', '✘  ignored text', '✖ nx run shop-web:build'].join('\n');
  assert.deepEqual(digestLog(log).failedTasks, ['shop-web:build', 'lib/ui:lint']);
});

test('digest: the Failed tasks list ends at the first line that is not an item after the items', () => {
  const log = ['Failed tasks:', '', '  - a:build', '  • b:test', '  * c:lint', 'something else', '  - d:never'].join('\n');
  assert.deepEqual(digestLog(log).failedTasks, ['a:build', 'b:test', 'c:lint']);
});

test('digest: the Failed tasks list is read up to 59 lines after its title', () => {
  const far = (gap) => ['Failed tasks:', ...Array.from({ length: gap }, () => ''), '- far:away'].join('\n');
  assert.deepEqual(digestLog(far(58)).failedTasks, ['far:away']);
  assert.deepEqual(digestLog(far(59)).failedTasks, []);
});

test('digest: an item that is not a task name is not a failed task', () => {
  assert.deepEqual(digestLog('Failed tasks:\n- plain words\n- also bad').failedTasks, []);
  assert.deepEqual(digestLog('all green').failedTasks, []);
});

// ---------------------------------------------------------------------------------------- files

test('digestFile gives what digestLog gives for the same text', (t) => {
  const file = path.join(tmp(t), 'job.log');
  fs.writeFileSync(file, BUILD_LOG);
  assert.deepEqual(digestFile(file, { name: 'build' }), digestLog(BUILD_LOG, { name: 'build' }));
});

test('digestFile says so when the log cannot be read, with a signature of its own', (t) => {
  const missing = path.join(tmp(t), 'nope.log');
  const d = digestFile(missing, { name: 'build' });
  assert.equal(d.errorCount, 0);
  assert.equal(d.totalLines, 0);
  assert.deepEqual(d.failedTasks, []);
  assert.deepEqual(d.excerpt, ['(log not readable: ENOENT)']);
  assert.match(d.signature, /^[0-9a-f]{10}$/);
  assert.equal(d.signature, digestFile(missing, { name: 'build' }).signature);
  assert.notEqual(d.signature, digestFile(missing, { name: 'lint' }).signature);
  assert.deepEqual(digestFile(tmp(t), {}).excerpt, ['(log not readable: EISDIR)']);
});

test('digestFile reads in chunks and gets the same digest whatever the chunk size', (t) => {
  const lines = [];
  for (let k = 0; k < 40; k++) {
    lines.push(`2026-12-10T07:29:${String(k).padStart(2, '0')}Z café ✔ step ${k} done 🚀`);
    if (k % 7 === 3) lines.push(`Error: site ${k} broke — naïve ✖ ${k}`, `    at déjà-vu ${k}`, '- x:y');
  }
  lines.push('Failed tasks:', '', '- web:build', '- api:test', '✖ nx run lib/ui:lint', '');
  const text = lines.join('\r\n');
  const file = path.join(tmp(t), 'multibyte.log');
  fs.writeFileSync(file, text);
  const expected = digestLog(text, { name: 'm' });
  assert.ok(expected.errorCount > 3 && expected.failedTasks.length === 3);
  for (const chunkBytes of [1, 2, 3, 5, 64, 1000, 1 << 20]) {
    assert.deepEqual(digestFile(file, { name: 'm', streamAbove: -1, chunkBytes }), expected, `chunk of ${chunkBytes} bytes`);
  }
});

test('digestFile counts lines the same way in the chunked path: a final newline, a long line, an empty file', (t) => {
  const dir = tmp(t);
  const cases = ['', '\n', 'a', 'a\n', 'a\n\nb\n\n', `${'y'.repeat(100000)}\nError: late\n${'z'.repeat(30000)}`];
  cases.forEach((text, i) => {
    const file = path.join(dir, `case-${i}.log`);
    fs.writeFileSync(file, text);
    assert.deepEqual(digestFile(file, { streamAbove: -1, chunkBytes: 4096 }), digestLog(text), JSON.stringify(text.slice(0, 20)));
  });
});

// ----------------------------------------------------------------------------- limits and odd input

test('digest: a line is looked at up to 64 KiB, the same from a text and from a file', (t) => {
  const wide = 64 * 1024;
  const text = [
    `${'x'.repeat(wide)} Error: past the cut`,
    `${'x'.repeat(wide - 20)} Error: inside the cut`,
    `Error: near ${'y'.repeat(100000)}`,
  ].join('\n');
  const d = digestLog(text);
  assert.equal(d.errorCount, 2, 'the first line shows its error only after the cut');
  assert.equal(d.totalLines, 3);
  assert.ok(d.excerpt.every((l) => l.length <= 'L3: '.length + 220), d.excerpt.map((l) => l.length).join(' '));
  const file = path.join(tmp(t), 'wide.log');
  fs.writeFileSync(file, text);
  for (const chunkBytes of [1000, 4096, wide, 70000, 1 << 20]) {
    assert.deepEqual(digestFile(file, { streamAbove: -1, chunkBytes }), d, `chunk of ${chunkBytes} bytes`);
  }
});

test('digest: hashes up to 64 hex digits (sha256) do not change the signature', () => {
  const sha = (word) => crypto.createHash('sha256').update(word).digest('hex');
  const log = (hash) => `Error: checksum mismatch, expected sha256:${hash}`;
  assert.equal(sha('a').length, 64);
  assert.equal(digestLog(log(sha('a')), { name: 'x' }).signature, digestLog(log(sha('b')), { name: 'x' }).signature);
  const sha1Like = (word) => crypto.createHash('sha1').update(word).digest('hex');
  assert.equal(digestLog(log(sha1Like('a')), { name: 'x' }).signature, digestLog(log(sha1Like('b')), { name: 'x' }).signature);
  assert.notEqual(digestLog(log(sha('a')), { name: 'x' }).signature, digestLog('Error: checksum mismatch, expected nothing', { name: 'x' }).signature);
});

test('digest: an empty or non-text extra pattern is left out, not taken for a match on every line', () => {
  const text = 'one\ntwo\nthree';
  for (const extra of [[''], [null], [undefined], [5], [{}], [[]], [new RegExp('')], 'two', undefined]) {
    assert.equal(digestLog(text, { extraPatterns: extra }).errorCount, 0, JSON.stringify(extra));
  }
  assert.equal(digestLog(text, { extraPatterns: ['', null, 'two'] }).errorCount, 1);
});

test('digest: the last failure site gets at least 3 lines, so maxLines is not a hard cap', () => {
  const d = digestLog('before\nError: x\nafter one\nafter two', { maxLines: 1 });
  assert.deepEqual(d.excerpt, ['L1: before', 'L2: Error: x', 'L3: after one']);
  assert.equal(digestLog('a\nb\nc', { maxLines: 1 }).excerpt.length, 1, 'the tail keeps to the budget');
});

test('digestFile reads bytes that are not text: invalid UTF-8 and NUL, whole or in chunks', (t) => {
  const bytes = Buffer.concat([
    Buffer.from('first\n'),
    Buffer.from([0xff, 0xfe]),
    Buffer.from(' Error: bad bytes\nnul\0inside\n'),
    Buffer.from([0xe2, 0x9c]), // the start of a three-byte character, cut off by the line end
    Buffer.from('\nlast'),
  ]);
  const file = path.join(tmp(t), 'bytes.log');
  fs.writeFileSync(file, bytes);
  const expected = {
    signature: digestLog('�� Error: bad bytes', { name: 'b' }).signature,
    failedTasks: [],
    excerpt: ['L1: first', 'L2: �� Error: bad bytes', 'L3: nul\0inside', 'L4: �'],
    errorCount: 1,
    totalLines: 5,
  };
  assert.deepEqual(digestFile(file, { name: 'b' }), expected);
  for (const chunkBytes of [1, 2, 3, 7, 4096]) {
    assert.deepEqual(digestFile(file, { name: 'b', streamAbove: -1, chunkBytes }), expected, `chunk of ${chunkBytes} bytes`);
  }
});

test('digestFile reports a file it cannot read, in the whole and the chunked path; any other error is thrown', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'ok.log');
  fs.writeFileSync(file, 'fine\n');
  for (const streamAbove of [undefined, -1]) {
    assert.deepEqual(digestFile(dir, { streamAbove }).excerpt, ['(log not readable: EISDIR)'], `directory, streamAbove ${streamAbove}`);
    assert.deepEqual(digestFile(path.join(dir, 'gone.log'), { streamAbove }).excerpt, ['(log not readable: ENOENT)']);
    const bug = { streamAbove, get maxLines() { throw new TypeError('a mistake in the caller'); } };
    assert.throws(() => digestFile(file, bug), /a mistake in the caller/, `streamAbove ${streamAbove}`);
  }
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = path.join(dir, 'locked.log');
    fs.writeFileSync(locked, 'secret\n', { mode: 0o000 });
    assert.deepEqual(digestFile(locked, {}).excerpt, ['(log not readable: EACCES)']);
    assert.deepEqual(digestFile(locked, { streamAbove: -1 }).excerpt, ['(log not readable: EACCES)']);
  }
});

// ------------------------------------------------------------------------------- a log of 200 MB

test('digestFile digests a 200 MB log without holding it in memory', { timeout: 55000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-digest-big-'));
  try {
    const big = path.join(dir, 'huge.log');
    // One megabyte of ordinary lines: counters, durations, colour codes, a Windows ending, a table row
    // and a line that mentions errors only to say there are none.
    const piece = [];
    let size = 0;
    for (let i = 0; size < 1024 * 1024; i++) {
      const line =
        i % 50 === 0
          ? `build\tRun tests\t2026-12-10T07:20:00.1234567Z \x1b[32mok\x1b[0m suite ${i} finished in ${i % 90}.5s\r`
          : i % 17 === 0
            ? `2026-12-10T07:20:00.0000000Z ERROR: ${i} chunks compiled, 0 errors`
            : `2026-12-10T07:20:00.0000000Z compiling chunk ${i} of the cart module (abcdef${i % 10}) ok`;
      piece.push(line);
      size += line.length + 1;
    }
    const noise = Buffer.from(`${piece.join('\n')}\n`);
    const sink = fs.openSync(big, 'w');
    try {
      for (let i = 0; i < 200; i++) {
        if (i === 100) fs.writeSync(sink, '2026-12-10T07:30:00.0000000Z ##[error]Process completed with exit code 1.\n');
        fs.writeSync(sink, noise);
      }
    } finally {
      fs.closeSync(sink);
    }
    assert.ok(fs.statSync(big).size > 200 * 1024 * 1024);

    const clock = startClock();
    const d = digestInSmallHeap(dir, big);
    assert.equal(d.errorCount, 1);
    assert.ok(d.totalLines > 2000000, `${d.totalLines} lines`);
    assert.ok(d.excerpt.some((l) => l.includes('##[error]Process completed with exit code 1.')), d.excerpt.join('\n'));
    assert.ok(shown(d).length <= 14);
    assert.match(d.signature, /^[0-9a-f]{10}$/);
    clock.assertWithin(20000, 'digesting the log');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('digestFile digests a log that is one line of 60 MB, then an error line, in a small heap', { timeout: 55000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-digest-line-'));
  try {
    const file = path.join(dir, 'oneline.log');
    const sink = fs.openSync(file, 'w');
    try {
      const megabyte = Buffer.alloc(1024 * 1024, 'x');
      for (let i = 0; i < 60; i++) fs.writeSync(sink, megabyte);
      fs.writeSync(sink, '\nError: after the long line\n');
    } finally {
      fs.closeSync(sink);
    }
    assert.ok(fs.statSync(file).size > 60 * 1024 * 1024);
    const d = digestInSmallHeap(dir, file);
    assert.equal(d.errorCount, 1);
    assert.equal(d.totalLines, 3);
    assert.ok(d.excerpt.some((l) => l.endsWith('Error: after the long line')), d.excerpt.join('\n'));
    assert.ok(d.excerpt.every((l) => l.length < 250), 'a long line is cut in the excerpt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
