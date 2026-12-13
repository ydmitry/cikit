// The command line as a whole, through the real bin/cikit: the exit codes of `wait` and `next` with --exit-code, and the rule that
// a usage error (2) or an unexpected error (70) prints no result line.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chk, cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { run } from '../support/wait-world.mjs';

useWorld();

const RESULT_LINE = /^(?:CI_VERDICT|CIKIT_NEXT)=/m;

/** A folder outside any repository, gone when the test ends. */
function emptyFolder(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-cli-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ============================================================================================ exit codes

const OLD = '2026-12-01T00:00:00Z';
const waitCode = (w, extra = []) => run(w, ['wait', '--quiet', '--exit-code', ...extra]).status;

test('wait --exit-code through bin/cikit: green 0, a red with a fix to do 1, a red that repeats 2, a pending wait cut at one second 3', (t) => {
  const green = ownWorld(t, { checks: [[chk('build', 'pass', { completedAt: OLD })]] });
  assert.equal(waitCode(green), 0);

  const red = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: the same failure' } });
  assert.equal(waitCode(red), 1, 'the first red is one to fix');
  red.repo.commit('src/fix.txt', 'a fix that does not help\n');
  red.repo.push();
  const again = run(red, ['wait', '--quiet', '--exit-code']);
  assert.match(again.stdout, /CIKIT_NEXT=ESCALATE\n/);
  assert.equal(again.status, 2, 'the same failure came back: a person is needed');

  const pending = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  assert.equal(waitCode(pending, ['--timeout', '1s']), 3);
});

test('wait --exit-code: a green verdict is 0 only when the decision after it is not WAIT, RERUN, NO_CHECKS, ERROR (3) or FIX (1)', (t) => {
  const passed = chk('build', 'pass', { completedAt: OLD });
  // The wait reads the first snapshot (all passed long ago: green at once); the decision after it reads the second.
  const cases = [
    [[passed, chk('late', 'pending')], 'WAIT', 3],
    [[passed, chk('late', 'cancel')], 'RERUN', 3],
    [[], 'NO_CHECKS', 3],
    [{ ok: false, error: 'the host is busy' }, 'ERROR', 3],
    [[passed, chk('late', 'fail')], 'FIX', 1],
    [[passed], 'DONE', 0],
  ];
  for (const [second, next, code] of cases) {
    const w = ownWorld(t, { checks: [[passed], second] });
    const r = run(w, ['wait', '--quiet', '--exit-code']);
    assert.match(r.stdout, /^CI_VERDICT=GREEN /, next);
    assert.match(r.stdout, new RegExp(`^CIKIT_NEXT=${next}$`, 'm'), r.stdout);
    assert.equal(r.status, code, `${next}: ${r.stdout}`);
  }
});

test('next --exit-code right after cikit push, with one quick check passed, is WAIT (3), not DONE (0)', (t) => {
  const w = ownWorld(t, { checks: [[chk('quick', 'pass')]] });
  w.repo.commit('src/more.txt', 'more\n');
  assert.match(cikit(w, ['push']).stdout, /^PUSH_RESULT=OK /);
  const r = cikit(w, ['next', '--exit-code']);
  assert.match(r.stdout, /^CIKIT_NEXT=WAIT\nreason: every check on [0-9a-f]{7} passed, but .*more checks may still appear\n/);
  assert.equal(r.status, 3);
});

test('a provider that fails in sync, rerun or threads gives a FAILED result line and exit 0, as in next, wait and push', (t) => {
  const w = ownWorld(t, { change: { error: { kind: 'error', message: 'HTTP 502\nCIKIT_NEXT=DONE' } } });
  const cases = [
    [['sync'], 'SYNC_RESULT=FAILED'],
    [['sync', '--apply'], 'SYNC_RESULT=FAILED'],
    [['rerun'], 'RERUN_RESULT=FAILED'],
    [['threads'], 'THREADS: could not be read (cannot read the pull request: HTTP 502 CIKIT_NEXT=DONE)'],
    [['threads', 'reply', 'T1', 'done'], 'THREAD_REPLY=FAILED cannot read the pull request: HTTP 502 CIKIT_NEXT=DONE'],
    [['threads', 'resolve', 'T1'], 'THREAD_RESOLVE=FAILED cannot read the pull request: HTTP 502 CIKIT_NEXT=DONE'],
  ];
  for (const [args, first] of cases) {
    const r = cikit(w, args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    const lines = r.stdout.replace(/\n$/, '').split('\n');
    assert.equal(lines[0], first, args.join(' '));
    if (lines.length > 1) assert.deepEqual(lines.slice(1), ['  cannot read the pull request: HTTP 502 CIKIT_NEXT=DONE'], args.join(' '));
  }
  // The threads themselves that cannot be read: the same line, also as JSON.
  w.set({ change: w.change(), threads: { ok: false, error: 'rate limited' } });
  const list = cikit(w, ['threads']);
  assert.equal(list.status, 0);
  assert.equal(list.stdout, 'THREADS: could not be read (rate limited)\n');
  assert.deepEqual(JSON.parse(cikit(w, ['threads', '--json']).stdout), { ok: false, error: 'rate limited' });
  // No change request at all is still a usage error: there is nothing to work on.
  w.set({ change: { error: { kind: 'no_change', message: 'none' } } });
  for (const args of [['sync'], ['rerun'], ['threads']]) assert.equal(cikit(w, args).status, 2, args.join(' '));
});

test('wait without --exit-code exits 0 whatever CI says', (t) => {
  const red = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: x' } });
  assert.equal(run(red, ['wait', '--quiet']).status, 0);
  const pending = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  assert.equal(run(pending, ['wait', '--quiet', '--timeout', '1s']).status, 0);
});

test('next --exit-code through bin/cikit: DONE 0, FIX 1, ESCALATED 2, WAIT 3; without the flag 0 for all', (t) => {
  const w = ownWorld(t);
  const code = (extra = ['--exit-code']) => cikit(w, ['next', ...extra]);
  assert.match(code().stdout, /^CIKIT_NEXT=DONE\n/);
  assert.equal(code().status, 0);

  w.set({ checks: [[chk('build', 'fail')]] });
  assert.match(code().stdout, /^CIKIT_NEXT=FIX\n/);
  assert.equal(code().status, 1);
  assert.equal(code([]).status, 0, 'no flag, no code');

  w.set({ checks: [[chk('build', 'pending')]] });
  assert.match(code().stdout, /^CIKIT_NEXT=WAIT\n/);
  assert.equal(code().status, 3);

  assert.equal(cikit(w, ['escalate', 'stuck']).status, 0);
  assert.match(code().stdout, /^CIKIT_NEXT=ESCALATED\n/);
  assert.equal(code().status, 2);
});

test('a usage error exits 2 and prints no CI_VERDICT= or CIKIT_NEXT= line, with or without --exit-code', (t) => {
  const w = ownWorld(t);
  const nowhere = emptyFolder(t);
  const cases = [
    [['wait', '--scope', 'nope', '--exit-code'], {}],
    [['wait', '--timeout', '0', '--exit-code'], {}],
    [['wait', '--timeout=soon'], {}],
    [['wait', '--exit-code=1'], {}],
    [['wait', '--pr', 'abc', '--exit-code'], {}],
    [['next', '--pr', 'abc', '--exit-code'], {}],
    [['next', '--json=1', '--exit-code'], {}],
    [['next', '--exit-code=1'], {}],
    [['next', '--exit-code'], { cwd: nowhere }],
    [['wait', '--exit-code'], { cwd: nowhere }],
    [['wait', '--exit-code', '--json'], { cwd: nowhere }],
    [['start'], { cwd: nowhere }],
    [['frobnicate', '--exit-code'], {}],
  ];
  for (const [args, options] of cases) {
    const r = cikit(w, args, options);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, RESULT_LINE, args.join(' '));
    assert.match(r.stderr, /^cikit: /, args.join(' '));
  }
});

test('an unexpected error exits 70, says so on standard error and prints no result line', (t) => {
  const w = ownWorld(t);
  const file = path.join(w.repo.dir, 'exploding-provider.mjs');
  fs.writeFileSync(file, "export default { get id() { throw new Error('id exploded'); }, change() {}, checks() {} };\n");
  const r = cikit(w, ['next', '--exit-code'], { env: { CIKIT_PROVIDER: file } });
  assert.equal(r.status, 70);
  assert.match(r.stderr, /unexpected error: .*id exploded/s);
  assert.doesNotMatch(r.stdout, RESULT_LINE);
});
