// lib/util.mjs (shared helpers) and lib/config.mjs (settings layers).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, loadConfig, settingsFiles } from '../../lib/config.mjs';
import {
  UsageError,
  VERSION,
  deepMerge,
  fmtDuration,
  git,
  globToRegExp,
  isPlainObject,
  matchesAny,
  parseArgs,
  parseDuration,
  pidAlive,
  readJson,
  rel,
  repoRoot,
  run,
  runToFile,
  sha1,
  short,
  sleepSync,
  stripAnsi,
  truncate,
  writeFileAtomic,
} from '../../lib/util.mjs';

const UTIL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'lib', 'util.mjs');
const NODE = process.execPath;

/** A temporary folder that goes away when the test ends. */
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-util-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------------------- version

test('VERSION is the version in package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, '0.2.0');
  assert.equal(VERSION, pkg.version);
});

// ---------------------------------------------------------------------------------- run, runToFile

test('run gives code, stdout and stderr of a command', () => {
  const r = run(NODE, ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)']);
  assert.deepEqual(r, { code: 3, stdout: 'out', stderr: 'err' });
});

test('run never throws: a missing program gives code 127', () => {
  const r = run('cikit-no-such-program', ['x']);
  assert.equal(r.code, 127);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /cikit-no-such-program: command not found/);
});

test('run passes input, extra environment and the working folder', (t) => {
  const dir = fs.realpathSync(tmp(t));
  const script = 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => console.log(JSON.stringify([s, process.env.CIKIT_T, process.cwd()])))';
  const r = run(NODE, ['-e', script], { input: 'hello', env: { CIKIT_T: 'x' }, cwd: dir });
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), ['hello', 'x', dir]);
});

test('run reports a working folder that does not exist as a missing folder, not a missing program', (t) => {
  const dir = tmp(t);
  const gone = path.join(dir, 'gone');
  const r = run(NODE, ['-e', '0'], { cwd: gone });
  assert.notEqual(r.code, 127);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /gone/);
  assert.match(r.stderr, /folder/);
  assert.doesNotMatch(r.stderr, /command not found/);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'x');
  const notFolder = run(NODE, ['-e', '0'], { cwd: path.join(dir, 'file.txt') });
  assert.equal(notFolder.code, 1);
  assert.match(notFolder.stderr, /folder/);
});

test('run and runToFile treat a null or undefined working folder as the current folder', (t) => {
  const show = ['-e', 'process.stdout.write(process.cwd())'];
  for (const cwd of [null, undefined]) {
    const r = run(NODE, show, { cwd });
    assert.equal(r.code, 0, String(cwd));
    assert.equal(r.stdout, process.cwd());
    const file = path.join(tmp(t), 'cwd.txt');
    assert.equal(runToFile(NODE, show, file, { cwd }).code, 0, String(cwd));
    assert.equal(fs.readFileSync(file, 'utf8'), process.cwd());
  }
  assert.equal(git(['--version'], { cwd: null }).code, 0);
});

test('run never throws for a working folder that cannot be inspected or is of the wrong type', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'x');
  // The path runs through a file: ENOTDIR, which is a missing folder as far as anyone cares.
  const underFile = run(NODE, ['-e', '0'], { cwd: path.join(dir, 'file.txt', 'sub') });
  assert.equal(underFile.code, 1);
  assert.match(underFile.stderr, /no such folder/);
  // Not a path at all.
  for (const cwd of [42, {}, true]) {
    const r = run(NODE, ['-e', '0'], { cwd });
    assert.equal(r.code, 1, String(cwd));
    assert.match(r.stderr, /working folder/, String(cwd));
    assert.equal(runToFile(NODE, ['-e', '0'], path.join(dir, 'o.txt'), { cwd }).code, 1, String(cwd));
  }
});

test('run reports a symbolic link loop as an unusable folder, not as an exception', { skip: process.platform === 'win32' }, (t) => {
  const dir = tmp(t);
  fs.symlinkSync(path.join(dir, 'b'), path.join(dir, 'a'));
  fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'));
  const r = run(NODE, ['-e', '0'], { cwd: path.join(dir, 'a') });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ELOOP/);
  assert.match(r.stderr, /working folder/);
  assert.equal(runToFile(NODE, ['-e', '0'], path.join(dir, 'o.txt'), { cwd: path.join(dir, 'a') }).code, 1);
});

test('run reports a folder it may not enter as an unusable folder, not as an exception', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const dir = tmp(t);
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(path.join(locked, 'inner'), { recursive: true });
  fs.chmodSync(locked, 0o000);
  try {
    const r = run(NODE, ['-e', '0'], { cwd: path.join(locked, 'inner') });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /EACCES/);
    assert.match(r.stderr, /working folder/);
  } finally {
    fs.chmodSync(locked, 0o700); // before the temporary folder is removed
  }
});

test('run and runToFile never throw when the system refuses the call itself', (t) => {
  // An argument with a NUL byte, and a negative timeout: spawnSync throws for both.
  const nul = run(NODE, ['a\0b']);
  assert.equal(nul.code, 1);
  assert.ok(nul.stderr.length > 0);
  assert.equal(run(NODE, ['-e', '0'], { timeout: -5 }).code, 1);
  const file = path.join(tmp(t), 'o.txt');
  assert.equal(runToFile(NODE, ['a\0b'], file).code, 1);
  assert.equal(runToFile(NODE, ['-e', '0'], file, { timeout: -5 }).code, 1);
});

test('run still says command not found for a missing program in a folder that exists', (t) => {
  assert.equal(run('cikit-no-such-program', [], { cwd: tmp(t) }).code, 127);
});

test('runToFile reports a missing working folder the same way, and leaves no file behind', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'out', 'log.txt');
  const r = runToFile(NODE, ['-e', '0'], file, { cwd: path.join(dir, 'gone') });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /folder/);
  assert.equal(fs.existsSync(file), false);
});

test('run gives code 1, not an exception, when the command times out', () => {
  const r = run(NODE, ['-e', 'setTimeout(() => {}, 10000)'], { timeout: 200 });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ETIMEDOUT/);
});

test('runToFile streams standard output into a file and reports the code', (t) => {
  const file = path.join(tmp(t), 'deep', 'er', 'log.txt');
  const r = runToFile(NODE, ['-e', 'console.log("line one"); console.error("warn"); process.exit(4)'], file);
  assert.equal(r.code, 4);
  assert.match(r.stderr, /warn/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'line one\n');
});

test('runToFile gives 127 for a missing program', (t) => {
  assert.equal(runToFile('cikit-no-such-program', [], path.join(tmp(t), 'log.txt')).code, 127);
});

test('git and repoRoot see the work tree root, and null outside a repository', (t) => {
  const dir = fs.realpathSync(tmp(t));
  assert.equal(repoRoot(dir), null);
  assert.equal(git(['init', '-q', dir]).code, 0);
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  assert.equal(repoRoot(path.join(dir, 'a', 'b')), dir);
});

// ----------------------------------------------------------------------------------------- durations

test('parseDuration reads units, and a bare number is minutes', () => {
  assert.equal(parseDuration('90m'), 5400000);
  assert.equal(parseDuration('45'), 2700000);
  assert.equal(parseDuration(45), 2700000);
  assert.equal(parseDuration('2h'), 7200000);
  assert.equal(parseDuration('1.5h'), 5400000);
  assert.equal(parseDuration('45s'), 45000);
  assert.equal(parseDuration('250ms'), 250);
  assert.equal(parseDuration(' 10 m '), 600000);
});

test('parseDuration gives the fallback for nothing or nonsense', () => {
  assert.equal(parseDuration(undefined, 7), 7);
  assert.equal(parseDuration(null, 7), 7);
  assert.equal(parseDuration('', 7), 7);
  assert.equal(parseDuration('soon', 7), 7);
  assert.equal(parseDuration('-5', 7), 7);
  assert.equal(parseDuration('5d', 7), 7);
  assert.equal(parseDuration('soon'), undefined);
});

test('parseDuration refuses units without a number, exponents and numbers with a gap', () => {
  for (const bad of ['m', 'ms', 'h', '1e3', '4 5', '.5h', '0x10', '1,5h', '--5m']) assert.equal(parseDuration(bad, 7), 7, bad);
  assert.equal(parseDuration('10 ms'), 10);
  assert.equal(parseDuration('0'), 0);
  assert.equal(parseDuration('0.5m'), 30000);
});

test('fmtDuration says seconds, then minutes, then hours', () => {
  assert.equal(fmtDuration(0), '0s');
  assert.equal(fmtDuration(45000), '45s');
  assert.equal(fmtDuration(89000), '89s');
  assert.equal(fmtDuration(90000), '2m');
  assert.equal(fmtDuration(10 * 60000), '10m');
  assert.equal(fmtDuration(89 * 60000), '89m');
  assert.equal(fmtDuration(90 * 60000), '1h30m');
  assert.equal(fmtDuration(125 * 60000), '2h05m');
});

// ------------------------------------------------------------------------------------------ globs

test('globToRegExp: ** spans folders, * stays in one segment, ? is one character', () => {
  assert.ok(globToRegExp('build/**').test('build/out/a.js'));
  assert.ok(globToRegExp('build/**').test('build/a.js'));
  assert.ok(!globToRegExp('build/**').test('src/build/a.js'));
  assert.ok(globToRegExp('*.js').test('a.js'));
  assert.ok(!globToRegExp('*.js').test('dir/a.js'));
  assert.ok(globToRegExp('a?c').test('abc'));
  assert.ok(!globToRegExp('a?c').test('a/c'));
  assert.ok(globToRegExp('**/ci.yml').test('ci.yml'));
  assert.ok(globToRegExp('**/ci.yml').test('a/b/ci.yml'));
  assert.ok(!globToRegExp('**/ci.yml').test('a/xci.yml'));
});

test('globToRegExp: a middle ** is any number of folders, none included', () => {
  const re = globToRegExp('src/**/gen/*.ts');
  assert.ok(re.test('src/gen/a.ts'));
  assert.ok(re.test('src/x/y/gen/a.ts'));
  assert.ok(!re.test('src/x/gen/deep/a.ts'));
  assert.ok(!re.test('lib/src/gen/a.ts'));
});

test('globToRegExp treats every other character literally', () => {
  assert.ok(globToRegExp('a.json').test('a.json'));
  assert.ok(!globToRegExp('a.json').test('axjson'));
  assert.ok(globToRegExp('file(1)+[x].txt').test('file(1)+[x].txt'));
  assert.ok(!globToRegExp('file(1).txt').test('file1.txt'));
  assert.ok(globToRegExp('a$b^c|d{e}').test('a$b^c|d{e}'));
});

test('matchesAny gives the glob that matched, else null', () => {
  assert.ok(matchesAny('apps/a/tsconfig.app.json', ['**/tsconfig*.json']));
  assert.equal(matchesAny('tsconfig.json', ['**/tsconfig*.json']), '**/tsconfig*.json');
  assert.equal(matchesAny('src/a.ts', ['**/tsconfig*.json', 'docs/**']), null);
  assert.equal(matchesAny('src/a.ts', []), null);
  assert.equal(matchesAny('src/a.ts', undefined), null);
});

test('matchesAny reads ./ prefixes and backslashes as the same path', () => {
  assert.equal(matchesAny('./docs/a.md', ['docs/**']), 'docs/**');
  assert.equal(matchesAny('docs\\sub\\a.md', ['docs/**']), 'docs/**');
});

// -------------------------------------------------------------------------------------- parseArgs

test('parseArgs: values, booleans and positionals', () => {
  const { flags, pos } = parseArgs(['--pr', '12', '--json', 'log.txt', '--timeout=90m'], { bool: ['json'] });
  assert.deepEqual(flags, { pr: '12', json: true, timeout: '90m' });
  assert.deepEqual(pos, ['log.txt']);
});

test('parseArgs: dashes in a flag name become underscores', () => {
  const { flags } = parseArgs(['--exit-code', '--max-turns', '8'], { bool: ['exit_code'] });
  assert.deepEqual(flags, { exit_code: true, max_turns: '8' });
});

test('parseArgs: --no-x switches a boolean off, and a declared --no-x flag stays itself', () => {
  assert.deepEqual(parseArgs(['--no-fail-fast'], { bool: ['fail_fast'] }).flags, { fail_fast: false });
  assert.deepEqual(parseArgs(['--no-next'], { bool: ['no_next'] }).flags, { no_next: true });
});

test('parseArgs: a flag with nothing after it, or another flag after it, is true', () => {
  assert.deepEqual(parseArgs(['--apply']).flags, { apply: true });
  assert.deepEqual(parseArgs(['--a', '--b', 'v']).flags, { a: true, b: 'v' });
});

test('parseArgs: -- ends the flags', () => {
  const { flags, pos } = parseArgs(['--now', '--', '--not-a-flag', 'x']);
  assert.deepEqual(flags, { now: true });
  assert.deepEqual(pos, ['--not-a-flag', 'x']);
});

test('parseArgs: a flag before -- takes no value from after it, and positionals keep their order', () => {
  const { flags, pos } = parseArgs(['first', '--lines', '--', 'second']);
  assert.deepEqual(flags, { lines: true });
  assert.deepEqual(pos, ['first', 'second']);
  assert.deepEqual(parseArgs(['a', '--x', 'v', 'b', '--', 'c']).pos, ['a', 'b', 'c']);
});

test('parseArgs: --key=value keeps every = after the first, and may be empty', () => {
  assert.deepEqual(parseArgs(['--agent-cmd=env A=1 run', '--name=']).flags, { agent_cmd: 'env A=1 run', name: '' });
});

test('parseArgs: no arguments, no result', () => {
  assert.deepEqual(parseArgs([]), { flags: {}, pos: [] });
});

// ------------------------------------------------------------------------------------------ deepMerge

test('deepMerge merges objects, replaces arrays and scalars, and leaves its inputs alone', () => {
  const base = { a: { x: 1, y: [1, 2] }, b: 1 };
  const over = { a: { y: [3] }, b: null, c: 'new' };
  assert.deepEqual(deepMerge(base, over), { a: { x: 1, y: [3] }, b: null, c: 'new' });
  assert.deepEqual(base, { a: { x: 1, y: [1, 2] }, b: 1 });
  assert.deepEqual(over, { a: { y: [3] }, b: null, c: 'new' });
});

test('deepMerge: undefined keeps the base, and an object replaces a scalar', () => {
  assert.deepEqual(deepMerge({ a: 1 }, undefined), { a: 1 });
  assert.deepEqual(deepMerge({ a: 1 }, { a: { b: 2 } }), { a: { b: 2 } });
  assert.deepEqual(deepMerge({ a: 1 }, { a: undefined }), { a: 1 });
});

test('deepMerge ignores a __proto__ key from parsed JSON', () => {
  const merged = deepMerge({ a: 1 }, JSON.parse('{"__proto__": {"polluted": true}, "b": 2}'));
  assert.equal(Object.getPrototypeOf(merged), Object.prototype);
  assert.equal(merged.polluted, undefined);
  assert.equal({}.polluted, undefined);
  assert.equal(merged.b, 2);
});

test('deepMerge drops a __proto__ key at every depth, also under a base that has no such object', () => {
  const nasty = JSON.parse('{"a": {"__proto__": {"polluted": 1}, "keep": 1}, "b": {"c": {"__proto__": {"deep": 1}, "d": 2}}}');
  for (const base of [{}, { a: { x: 1 }, b: 5 }, { b: { c: { z: 0 } } }]) {
    const merged = deepMerge(base, nasty);
    for (const obj of [merged, merged.a, merged.b, merged.b.c]) {
      assert.equal(Object.getPrototypeOf(obj), Object.prototype);
      assert.ok(!Object.hasOwn(obj, '__proto__'));
    }
    assert.equal(merged.a.polluted, undefined);
    assert.equal(merged.b.c.deep, undefined);
    assert.equal(merged.a.keep, 1);
    assert.equal(merged.b.c.d, 2);
  }
  assert.equal({}.polluted, undefined);
  assert.equal({}.deep, undefined);
});

test('deepMerge gives a result that shares no object with the merged-in value', () => {
  const over = { a: { list: [1], inner: { n: 1 } } };
  const merged = deepMerge({}, over);
  assert.notEqual(merged.a, over.a);
  assert.notEqual(merged.a.inner, over.a.inner);
  merged.a.inner.n = 2;
  assert.equal(over.a.inner.n, 1);
});

test('deepMerge copies arrays, and the objects inside them', () => {
  const over = { list: [1, { a: { b: 1 } }, [2, { c: 3 }]], other: ['x'] };
  const merged = deepMerge({ list: ['old'], keep: [9] }, over);
  assert.deepEqual(merged, { list: [1, { a: { b: 1 } }, [2, { c: 3 }]], other: ['x'], keep: [9] });
  assert.notEqual(merged.list, over.list);
  assert.notEqual(merged.list[1], over.list[1]);
  assert.notEqual(merged.list[1].a, over.list[1].a);
  assert.notEqual(merged.list[2], over.list[2]);
  assert.notEqual(merged.list[2][1], over.list[2][1]);
  assert.notEqual(merged.other, over.other);
  merged.list[1].a.b = 2;
  merged.list[2].push('z');
  assert.equal(over.list[1].a.b, 1);
  assert.equal(over.list[2].length, 2);
  assert.notEqual(deepMerge({}, over.list), over.list, 'an array at the top is copied too');
});

test('deepMerge drops a __proto__ key from objects inside arrays', () => {
  const over = JSON.parse('{"list": [{"__proto__": {"polluted": 1}, "k": 1}, [{"__proto__": {"deep": 1}, "j": 2}]]}');
  const { list } = deepMerge({ list: [] }, over);
  assert.deepEqual(Object.keys(list[0]), ['k']);
  assert.deepEqual(Object.keys(list[1][0]), ['j']);
  assert.equal(Object.getPrototypeOf(list[0]), Object.prototype);
  assert.equal(list[0].polluted, undefined);
  assert.equal(list[1][0].deep, undefined);
  assert.equal({}.polluted, undefined);
});

test('deepMerge reads only own keys of the merged-in object, so base values named like object methods survive', () => {
  const base = { toString: 'x', constructor: 1, valueOf: { n: 2 }, hasOwnProperty: [3] };
  assert.deepEqual(deepMerge(base, {}), base);
  assert.deepEqual(deepMerge(base, { other: 1 }), { ...base, other: 1 });
  assert.equal(typeof deepMerge(base, {}).toString, 'string');
  assert.equal(deepMerge(base, {}).constructor, 1);
  assert.deepEqual(deepMerge({ a: { toString: 'y' } }, { a: {} }), { a: { toString: 'y' } });
  // And an own key of that name in the merged-in object still wins.
  assert.equal(deepMerge(base, JSON.parse('{"toString": "mine"}')).toString, 'mine');
});

test('isPlainObject is true for objects from JSON or literals, false for the rest', () => {
  class Thing {}
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(JSON.parse('{"a":{}}')), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  for (const no of [[], null, undefined, 'x', 3, true, new Date(), new Thing(), () => {}, new Map()]) assert.equal(isPlainObject(no), false, String(no));
});

// ------------------------------------------------------------------------------------------- files

test('writeFileAtomic makes the folders, replaces the file and leaves no temporary file', (t) => {
  const file = path.join(tmp(t), 'a', 'b', 'state.json');
  writeFileAtomic(file, '{"v":1}');
  writeFileAtomic(file, '{"v":2}');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"v":2}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
});

test('readJson reads a file, and gives the fallback for a missing or broken one', (t) => {
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'ok.json'), '{"a":[1]}');
  fs.writeFileSync(path.join(dir, 'bad.json'), '{"a":');
  assert.deepEqual(readJson(path.join(dir, 'ok.json')), { a: [1] });
  assert.equal(readJson(path.join(dir, 'bad.json')), null);
  assert.deepEqual(readJson(path.join(dir, 'missing.json'), { x: 1 }), { x: 1 });
});

test('readJson reads a file that starts with a byte order mark', (t) => {
  const file = path.join(tmp(t), 'bom.json');
  fs.writeFileSync(file, '\uFEFF{"a":1}');
  assert.ok(fs.readFileSync(file, 'utf8').startsWith('\uFEFF'));
  assert.deepEqual(readJson(file), { a: 1 });
});

test('readJson gives the fallback for a folder, and null for the JSON text "null"', (t) => {
  const dir = tmp(t);
  assert.deepEqual(readJson(dir, { x: 1 }), { x: 1 });
  fs.writeFileSync(path.join(dir, 'null.json'), 'null');
  assert.equal(readJson(path.join(dir, 'null.json'), { x: 1 }), null);
});

test('rel shortens a path inside the root and leaves other paths alone', () => {
  const root = path.join(path.sep, 'repo');
  assert.equal(rel(root, path.join(root, 'a', 'b.txt')), path.join('a', 'b.txt'));
  assert.equal(rel(root, path.join(root, '..foo')), '..foo');
  const outside = path.join(path.sep, 'elsewhere', 'x');
  assert.equal(rel(root, outside), outside);
  assert.equal(rel(root, path.join(path.sep, 'repo2', 'x')), path.join(path.sep, 'repo2', 'x'));
});

// ------------------------------------------------------------------------------------- processes

test('pidAlive: this process is alive; no pid and a finished process are not', () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(undefined), false);
  const done = spawnSync(NODE, ['-e', '0']);
  assert.equal(pidAlive(done.pid), false);
});

test('pidAlive is false for anything that is not a process id, and never signals a group', () => {
  for (const bad of [-1, -process.pid, 1.5, NaN, '123', String(process.pid), null, {}]) assert.equal(pidAlive(bad), false, String(bad));
});

test('sleepSync blocks for about the time asked', () => {
  const t0 = Date.now();
  sleepSync(60);
  assert.ok(Date.now() - t0 >= 55, 'slept less than asked');
});

// -------------------------------------------------------------------------------------------- text

test('short gives seven characters of a sha, and "unknown" for nothing', () => {
  assert.equal(short('0123456789abcdef'), '0123456');
  assert.equal(short('abc'), 'abc');
  assert.equal(short(''), 'unknown');
  assert.equal(short(undefined), 'unknown');
});

test('sha1 is the hex digest', () => {
  assert.equal(sha1('abc'), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  assert.equal(sha1('feat/x'), crypto.createHash('sha1').update('feat/x').digest('hex'));
});

test('stripAnsi removes colour codes, cursor codes and terminal titles', () => {
  assert.equal(stripAnsi('\x1b[31mred\x1b[0m and \x1b[1;32mbold green\x1b[m'), 'red and bold green');
  assert.equal(stripAnsi('a\x1b[2K\x1b[1Gb'), 'ab');
  assert.equal(stripAnsi('\x1b]0;title\x07text'), 'text');
  assert.equal(stripAnsi('\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\'), 'link');
  assert.equal(stripAnsi('plain'), 'plain');
});

test('truncate cuts to the length asked, with an ellipsis', () => {
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(truncate('abcd', 4), 'abcd');
  assert.equal(truncate('abc', 10), 'abc');
  assert.equal(truncate(12345, 3), '12…');
  assert.equal(truncate('abc', 0), '');
});

test('UsageError is an Error', () => {
  const e = new UsageError('bad flag');
  assert.ok(e instanceof Error);
  assert.equal(e.message, 'bad flag');
});

test('readStdin reads standard input, and gives "" when there is none', () => {
  const code = `import { readStdin } from ${JSON.stringify(UTIL)}; process.stdout.write(JSON.stringify(readStdin()));`;
  const withInput = spawnSync(NODE, ['--input-type=module', '-e', code], { input: 'from the pipe', encoding: 'utf8' });
  assert.equal(JSON.parse(withInput.stdout), 'from the pipe');
  const closed = spawnSync(NODE, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  assert.equal(JSON.parse(closed.stdout), '');
});

test('readStdin reads input larger than one chunk, multibyte characters included', () => {
  const code = `import { readStdin } from ${JSON.stringify(UTIL)}; process.stdout.write(readStdin());`;
  const big = `${'é€𝄞 line of text\n'.repeat(20000)}end`;
  const r = spawnSync(NODE, ['--input-type=module', '-e', code], { input: big, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.stdout, big);
});

// ------------------------------------------------------------------------------------------ config

/** A user config folder and a repository root, each with the JSON given (or none). */
function settings(t, { user, repo } = {}) {
  const dir = tmp(t);
  const xdg = path.join(dir, 'xdg');
  const root = path.join(dir, 'repo');
  fs.mkdirSync(path.join(xdg, 'cikit'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  if (user !== undefined) fs.writeFileSync(path.join(xdg, 'cikit', 'config.json'), typeof user === 'string' ? user : JSON.stringify(user));
  if (repo !== undefined) fs.writeFileSync(path.join(root, '.cikitrc.json'), typeof repo === 'string' ? repo : JSON.stringify(repo));
  return { dir, xdg, root, env: { XDG_CONFIG_HOME: xdg } };
}

test('config: the defaults, with merge as the sync strategy, provider auto and no section for one CI system', (t) => {
  const { root, env } = settings(t);
  const cfg = loadConfig(root, env);
  assert.deepEqual(cfg, DEFAULTS);
  assert.equal(cfg.sync.strategy, 'merge');
  assert.equal(cfg.provider, 'auto');
  assert.equal('jenkins' in cfg, false);
  assert.equal(cfg.wait.timeout_minutes, 120);
  assert.equal(cfg.wait.poll_seconds, 30);
  assert.equal(cfg.wait.max_poll_seconds, 60);
  assert.equal(cfg.checks.settle_seconds, 90);
  assert.equal(cfg.checks.registration_grace_seconds, 300);
  assert.equal(cfg.loop.max_iterations, 5);
  assert.equal(cfg.loop.max_reruns_per_signature, 1);
  assert.equal(cfg.loop.turn_timeout_minutes, 60);
  assert.deepEqual(cfg.digest, { max_chars: 3600, max_lines_per_failure: 14, max_failures_detailed: 4, extra_patterns: [] });
  assert.equal(cfg.local_check, null);
});

test('config: what the caller changes in the result never reaches the defaults', (t) => {
  const { root, env } = settings(t);
  const cfg = loadConfig(root, env);
  cfg.guard.protected_paths.push('mine/**');
  cfg.wait.timeout_minutes = 1;
  const again = loadConfig(root, env);
  assert.equal(again.wait.timeout_minutes, 120);
  assert.ok(!again.guard.protected_paths.includes('mine/**'));
  assert.ok(!DEFAULTS.guard.protected_paths.includes('mine/**'));
});

test('config: the user file, then .cikitrc.json, then the environment, each over the last', (t) => {
  const user = settings(t, { user: { wait: { timeout_minutes: 30 } } });
  assert.equal(loadConfig(user.root, user.env).wait.timeout_minutes, 30);

  const both = settings(t, { user: { wait: { timeout_minutes: 30 } }, repo: { wait: { timeout_minutes: 40 } } });
  assert.equal(loadConfig(both.root, both.env).wait.timeout_minutes, 40);

  const all = loadConfig(both.root, { ...both.env, CIKIT_TIMEOUT_MINUTES: '50' });
  assert.equal(all.wait.timeout_minutes, 50);
});

test('config: a file changes only what it names', (t) => {
  const { root, env } = settings(t, { repo: { wait: { poll_seconds: 5 }, guard: { stop_gate: true } } });
  const cfg = loadConfig(root, env);
  assert.equal(cfg.wait.poll_seconds, 5);
  assert.equal(cfg.wait.timeout_minutes, 120);
  assert.equal(cfg.guard.stop_gate, true);
  assert.equal(cfg.guard.block_pending_push, true);
});

test('config: a list in a file replaces the default list', (t) => {
  const { root, env } = settings(t, { repo: { checks: { ignore: ['codecov/*'] }, guard: { protected_paths: ['only/**'] } } });
  const cfg = loadConfig(root, env);
  assert.deepEqual(cfg.checks.ignore, ['codecov/*']);
  assert.deepEqual(cfg.guard.protected_paths, ['only/**']);
});

test('config: the protected paths include the project\'s own settings file', (t) => {
  const { root, env } = settings(t);
  const cfg = loadConfig(root, env);
  assert.ok(matchesAny('.cikitrc.json', cfg.guard.protected_paths));
  assert.ok(matchesAny('apps/a/tsconfig.app.json', cfg.guard.protected_paths));
});

test('config: CIKIT_SYNC_STRATEGY=rebase overrides a file that says merge', (t) => {
  const { root, env } = settings(t, { repo: { sync: { strategy: 'merge' } } });
  assert.equal(loadConfig(root, env).sync.strategy, 'merge');
  assert.equal(loadConfig(root, { ...env, CIKIT_SYNC_STRATEGY: 'rebase' }).sync.strategy, 'rebase');
});

test('config: CIKIT_PROVIDER overrides the provider of a file', (t) => {
  const { root, env } = settings(t, { repo: { provider: 'github' } });
  assert.equal(loadConfig(root, env).provider, 'github');
  assert.equal(loadConfig(root, { ...env, CIKIT_PROVIDER: './ci/provider.mjs' }).provider, './ci/provider.mjs');
});

test('config: the number variables each reach their setting', (t) => {
  const { root, env } = settings(t);
  const cfg = loadConfig(root, {
    ...env,
    CIKIT_SETTLE_SECONDS: '0',
    CIKIT_GRACE_SECONDS: '12.5',
    CIKIT_MAX_ITERATIONS: '9',
    CIKIT_TIMEOUT_MINUTES: '3',
  });
  assert.equal(cfg.checks.settle_seconds, 0);
  assert.equal(cfg.checks.registration_grace_seconds, 12.5);
  assert.equal(cfg.loop.max_iterations, 9);
  assert.equal(cfg.wait.timeout_minutes, 3);
});

test('config: CIKIT_POLL_SECONDS sets a steady poll unless CIKIT_MAX_POLL_SECONDS says otherwise', (t) => {
  const { root, env } = settings(t);
  const steady = loadConfig(root, { ...env, CIKIT_POLL_SECONDS: '1' });
  assert.equal(steady.wait.poll_seconds, 1);
  assert.equal(steady.wait.max_poll_seconds, 1);
  const slowing = loadConfig(root, { ...env, CIKIT_POLL_SECONDS: '2', CIKIT_MAX_POLL_SECONDS: '10' });
  assert.equal(slowing.wait.poll_seconds, 2);
  assert.equal(slowing.wait.max_poll_seconds, 10);
  const capOnly = loadConfig(root, { ...env, CIKIT_MAX_POLL_SECONDS: '90' });
  assert.equal(capOnly.wait.poll_seconds, 30);
  assert.equal(capOnly.wait.max_poll_seconds, 90);
});

test('config: the poll cap is never below the poll', (t) => {
  const { root, env } = settings(t, { repo: { wait: { poll_seconds: 100 } } });
  assert.equal(loadConfig(root, env).wait.max_poll_seconds, 100);
  assert.equal(loadConfig(root, { ...env, CIKIT_MAX_POLL_SECONDS: '5' }).wait.max_poll_seconds, 100);
});

test('config: a number variable that is not a number is ignored', (t) => {
  const { root, env } = settings(t, { repo: { wait: { timeout_minutes: 40 } } });
  const cfg = loadConfig(root, {
    ...env,
    CIKIT_TIMEOUT_MINUTES: 'soon',
    CIKIT_POLL_SECONDS: '0',
    CIKIT_SETTLE_SECONDS: '-4',
    CIKIT_MAX_ITERATIONS: 'many',
  });
  assert.equal(cfg.wait.timeout_minutes, 40);
  assert.equal(cfg.wait.poll_seconds, 30);
  assert.equal(cfg.checks.settle_seconds, 90);
  assert.equal(cfg.loop.max_iterations, 5);
});

test('config: loop.turn_timeout_minutes is 60, from the files or CIKIT_TURN_TIMEOUT_MINUTES (a positive number, fractions allowed)', (t) => {
  const { root, env } = settings(t, { repo: { loop: { turn_timeout_minutes: 30 } } });
  assert.equal(loadConfig(root, env).loop.turn_timeout_minutes, 30);
  assert.equal(loadConfig(root, { ...env, CIKIT_TURN_TIMEOUT_MINUTES: '0.5' }).loop.turn_timeout_minutes, 0.5, 'the environment is the strongest');
  for (const bad of ['soon', '0', '-3', '1e2', '']) {
    assert.equal(loadConfig(root, { ...env, CIKIT_TURN_TIMEOUT_MINUTES: bad }).loop.turn_timeout_minutes, 30, `"${bad}" is no time`);
  }
  assert.equal(loadConfig(null, { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, CIKIT_TURN_TIMEOUT_MINUTES: 'x' }).loop.turn_timeout_minutes, 60);
});

test('config: an empty variable is as good as none', (t) => {
  const { root, env } = settings(t, { repo: { sync: { strategy: 'rebase' }, provider: 'github' } });
  const cfg = loadConfig(root, { ...env, CIKIT_SYNC_STRATEGY: '', CIKIT_PROVIDER: '', CIKIT_TIMEOUT_MINUTES: '' });
  assert.equal(cfg.sync.strategy, 'rebase');
  assert.equal(cfg.provider, 'github');
  assert.equal(cfg.wait.timeout_minutes, 120);
});

test('config: without XDG_CONFIG_HOME the user file is ~/.config/cikit/config.json', (t) => {
  const home = tmp(t);
  fs.mkdirSync(path.join(home, '.config', 'cikit'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'cikit', 'config.json'), '{"wait":{"timeout_minutes":33}}');
  assert.equal(loadConfig(null, { HOME: home }).wait.timeout_minutes, 33);
});

test('config: settingsFiles names the files that loadConfig reads, weakest first', (t) => {
  const { root, env } = settings(t, {});
  assert.deepEqual(settingsFiles(root, env), [
    { owner: 'user', file: path.join(env.XDG_CONFIG_HOME, 'cikit', 'config.json') },
    { owner: 'repository', file: path.join(root, '.cikitrc.json') },
  ]);
  assert.deepEqual(settingsFiles(null, env), [{ owner: 'user', file: path.join(env.XDG_CONFIG_HOME, 'cikit', 'config.json') }]);
  assert.deepEqual(settingsFiles(null, { HOME: '/home/someone' }), [{ owner: 'user', file: path.join('/home/someone', '.config', 'cikit', 'config.json') }]);
});

test('config: with no root, only the user file and the environment count', (t) => {
  const { env } = settings(t, { user: { loop: { max_iterations: 8 } } });
  assert.equal(loadConfig(null, env).loop.max_iterations, 8);
  assert.equal(loadConfig(undefined, env).loop.max_iterations, 8);
});

test('config: a settings file that is broken or is not an object is ignored', (t) => {
  for (const bad of ['{"wait":', '[1, 2]', '"text"', '42', 'null']) {
    const { root, env } = settings(t, { user: bad, repo: bad });
    assert.deepEqual(loadConfig(root, env), DEFAULTS, bad);
  }
});

test('config: a section of the wrong type in a settings file leaves the defaults in place', (t) => {
  for (const file of ['user', 'repo']) {
    const { root, env } = settings(t, { [file]: { wait: null, guard: 'off', checks: [1], threads: 7, loop: { max_iterations: 9 } } });
    const cfg = loadConfig(root, env);
    assert.deepEqual(cfg.wait, DEFAULTS.wait, file);
    assert.deepEqual(cfg.guard, DEFAULTS.guard, file);
    assert.deepEqual(cfg.checks, DEFAULTS.checks, file);
    assert.deepEqual(cfg.threads, DEFAULTS.threads, file);
    assert.ok(cfg.guard.protected_paths.length > 0, file);
    assert.equal(cfg.loop.max_iterations, 9, 'a good section in the same file still counts');
  }
});

test('config: a wrong type below a section is ignored at any depth, and a list must stay a list', (t) => {
  const { root, env } = settings(t, {
    repo: {
      guard: { protected_paths: 'off', stop_gate: true },
      digest: { extra_patterns: { a: 1 }, max_chars: 100 },
      checks: { ignore: ['codecov/*'] },
    },
  });
  const cfg = loadConfig(root, env);
  assert.deepEqual(cfg.guard.protected_paths, DEFAULTS.guard.protected_paths);
  assert.equal(cfg.guard.stop_gate, true);
  assert.deepEqual(cfg.digest.extra_patterns, []);
  assert.equal(cfg.digest.max_chars, 100);
  assert.deepEqual(cfg.checks.ignore, ['codecov/*']);
});

test('config: values of another type are kept where the default is a scalar, and unknown keys pass through', (t) => {
  const { root, env } = settings(t, {
    repo: { checks: { required_only: true }, local_check: 'npm test', provider: './mine.mjs', extra: { anything: [1] } },
  });
  const cfg = loadConfig(root, env);
  assert.equal(cfg.checks.required_only, true);
  assert.equal(cfg.local_check, 'npm test');
  assert.equal(cfg.provider, './mine.mjs');
  assert.deepEqual(cfg.extra, { anything: [1] });
});

test('config: a number variable takes only digits, with an optional decimal part', (t) => {
  const { root, env } = settings(t, { repo: { loop: { max_iterations: 9 } } });
  for (const bad of ['5abc', '0x10', '1e3', '+5', '.5', '5.', '1,5', '5 5', 'Infinity', '--5']) {
    const cfg = loadConfig(root, { ...env, CIKIT_TIMEOUT_MINUTES: bad, CIKIT_GRACE_SECONDS: bad, CIKIT_MAX_ITERATIONS: bad });
    assert.equal(cfg.wait.timeout_minutes, 120, bad);
    assert.equal(cfg.checks.registration_grace_seconds, 300, bad);
    assert.equal(cfg.loop.max_iterations, 9, bad);
  }
  const good = loadConfig(root, { ...env, CIKIT_TIMEOUT_MINUTES: ' 7.5 ', CIKIT_GRACE_SECONDS: '10', CIKIT_MAX_ITERATIONS: '12' });
  assert.equal(good.wait.timeout_minutes, 7.5);
  assert.equal(good.checks.registration_grace_seconds, 10);
  assert.equal(good.loop.max_iterations, 12);
});

test('config: the number of iterations must be a whole number of at least 1', (t) => {
  const { root, env } = settings(t, { repo: { loop: { max_iterations: 9 } } });
  for (const bad of ['5.5', '0', '00']) assert.equal(loadConfig(root, { ...env, CIKIT_MAX_ITERATIONS: bad }).loop.max_iterations, 9, bad);
  assert.equal(loadConfig(root, { ...env, CIKIT_MAX_ITERATIONS: '007' }).loop.max_iterations, 7);
});

test('config: DEFAULTS cannot be changed, at any depth', () => {
  assert.throws(() => {
    DEFAULTS.provider = 'x';
  }, TypeError);
  assert.throws(() => {
    DEFAULTS.wait.timeout_minutes = 1;
  }, TypeError);
  assert.throws(() => DEFAULTS.guard.protected_paths.push('x'), TypeError);
  assert.throws(() => DEFAULTS.digest.extra_patterns.push('x'), TypeError);
});

test('config: the real process environment is the default', (t) => {
  const { root, env } = settings(t, { repo: { wait: { timeout_minutes: 40 } } });
  const code = `
    import { loadConfig } from ${JSON.stringify(path.join(path.dirname(UTIL), 'config.mjs'))};
    process.stdout.write(JSON.stringify(loadConfig(${JSON.stringify(root)}).wait.timeout_minutes));
  `;
  const plain = spawnSync(NODE, ['--input-type=module', '-e', code], { env: { ...process.env, ...env, CIKIT_TIMEOUT_MINUTES: '' }, encoding: 'utf8' });
  assert.equal(JSON.parse(plain.stdout), 40);
  const set = spawnSync(NODE, ['--input-type=module', '-e', code], { env: { ...process.env, ...env, CIKIT_TIMEOUT_MINUTES: '50' }, encoding: 'utf8' });
  assert.equal(JSON.parse(set.stdout), 50);
});

// ------------------------------------------------------------------------------ boolean flags and globs

test('parseArgs: a boolean flag given a value with = is a usage error, also in its --no- form', () => {
  for (const word of ['--now=0', '--now=false', '--now=', '--no-now=1']) {
    assert.throws(() => parseArgs([word], { bool: ['now'] }), (error) => error instanceof UsageError && /takes no value/.test(error.message), word);
  }
  assert.deepEqual(parseArgs(['--now', '--name=x'], { bool: ['now'] }).flags, { now: true, name: 'x' }, 'other flags still take =');
});

test('globToRegExp: ** and * match a path with a line break in it', () => {
  assert.ok(globToRegExp('.github/workflows/**').test('.github/workflows/a\nb.yml'));
  assert.ok(globToRegExp('**/ci.yml').test('a\nb/ci.yml'));
  assert.ok(globToRegExp('*.yml').test('a\nb.yml'));
  assert.ok(globToRegExp('a?c').test('a\nc'));
  assert.equal(matchesAny('.github/workflows/a\nb.yml', ['.github/workflows/**']), '.github/workflows/**');
  assert.ok(!globToRegExp('a.yml').test('a.yml\n'), 'the end of the pattern is the end of the path');
});
