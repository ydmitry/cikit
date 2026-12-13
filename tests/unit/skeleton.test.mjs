// The command line skeleton: routing, exit codes, package metadata.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commands } from '../../lib/cli.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'cikit');

const cikit = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });

// Every command name the tool routes.
const COMMANDS = ['wait', 'next', 'start', 'stop', 'escalate', 'loop', 'threads', 'sync', 'push', 'rerun', 'digest', 'state', 'guard', 'hook', 'doctor'];

test('help exits 0 and its first line names the version', () => {
  const r = cikit('help');
  assert.equal(r.status, 0);
  assert.match(r.stdout.split('\n')[0], /^cikit 0\.2\.0\b/);
});

test('help lists every command', () => {
  const { stdout } = cikit('help');
  for (const name of [...COMMANDS, 'version', 'help']) assert.match(stdout, new RegExp(`cikit ${name}\\b`), name);
});

test('no argument, --help and -h print the help', () => {
  const help = cikit('help').stdout;
  for (const args of [[], ['--help'], ['-h']]) {
    const r = cikit(...args);
    assert.equal(r.status, 0, args.join(' '));
    assert.equal(r.stdout, help, args.join(' '));
  }
});

test('version prints the version alone; --version and -v do the same', () => {
  for (const args of [['version'], ['--version'], ['-v']]) {
    const r = cikit(...args);
    assert.equal(r.status, 0, args.join(' '));
    assert.equal(r.stdout, '0.2.0\n', args.join(' '));
  }
});

test('an unknown command exits 2 with "unknown command" on standard error', () => {
  const r = cikit('frobnicate');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown command/);
  assert.equal(r.stdout, '');
});

test('names inherited from Object.prototype are unknown commands too', () => {
  for (const name of ['constructor', 'toString', '__proto__']) {
    const r = cikit(name);
    assert.equal(r.status, 2, name);
    assert.match(r.stderr, /unknown command/, name);
  }
});

test('the table of commands holds exactly the commands of the tool, each a function', () => {
  assert.deepEqual(Object.keys(commands).sort(), [...COMMANDS, 'help', 'version'].sort());
  for (const name of Object.keys(commands)) assert.equal(typeof commands[name], 'function', name);
});

test('an unexpected error exits 70 and says so on standard error', () => {
  const code = `
    import { main, commands } from ${JSON.stringify(path.join(ROOT, 'lib', 'cli.mjs'))};
    const boom = () => { throw new Error('boom'); };
    process.exitCode = await main(['wait'], { ...commands, wait: boom });
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 70);
  assert.match(r.stderr, /unexpected error: .*boom/s);
});

test('package.json carries the name, version, licence, bin, engine and test script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'cikit');
  assert.equal(pkg.version, '0.2.0');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.bin.cikit, 'bin/cikit');
  assert.equal(pkg.engines.node, '>=20.11');
  assert.equal(pkg.scripts.test, 'node --test --test-timeout=60000 tests/unit/*.test.mjs');
  assert.ok(!pkg.dependencies && !pkg.devDependencies, 'no npm dependency');
});

test('the licence is MIT with a copyright line for 2026 and a name', () => {
  const text = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  assert.match(text, /^MIT License\n/);
  assert.match(text, /^Copyright \(c\) 2026 \S.*$/m);
});

test('.gitignore keeps node_modules and the per-branch state folder out', () => {
  const lines = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n');
  assert.ok(lines.includes('node_modules/'));
  assert.ok(lines.includes('.cikit/'));
});

test('the launcher is executable', { skip: process.platform === 'win32' }, () => {
  assert.ok(fs.statSync(BIN).mode & 0o111);
});
