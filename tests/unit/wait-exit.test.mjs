// `cikit wait --exit-code` through the real bin/cikit: 0 for green, 1 for a red to fix, 2 when the decision after the wait is
// ESCALATE, 3 for everything else, and 0 for every verdict without the flag. Real git repositories and the fake provider.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeLock } from '../../lib/state.mjs';
import { chk, ownWorld, useWorld } from '../support/next-world.mjs';
import { OLD, run } from '../support/wait-world.mjs';

useWorld();

const old = (name, bucket, extra = {}) => chk(name, bucket, { completedAt: OLD, ...extra });
const head = (w) => w.repo.git(['rev-parse', 'refs/heads/feat'], { cwd: w.repo.origin });

// ================================================================================================ the exit codes

const codes = (w, extra = []) => run(w, ['wait', '--quiet', '--exit-code', ...extra]).status;

test('wait --exit-code: green 0, a red with a fix to do 1, a pending wait cut short 3', (t) => {
  const green = ownWorld(t, { checks: [[old('build', 'pass')]] });
  assert.equal(codes(green), 0);
  const red = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: x' } });
  assert.equal(codes(red), 1);
  const pending = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  assert.equal(codes(pending, ['--timeout', '300ms']), 3);
});

test('wait --exit-code: a red that repeats is 2, because the decision is ESCALATE', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: the same failure' } });
  assert.equal(codes(w), 1, 'the first red is one to fix');
  w.repo.commit('src/fix.txt', 'a fix that does not help\n');
  w.repo.push();
  const again = run(w, ['wait', '--quiet', '--exit-code']);
  assert.match(again.stdout, /CIKIT_NEXT=ESCALATE\nreason: the same failure came back/);
  assert.equal(again.status, 2);
});

test('wait --exit-code: a second timeout in a row is 2 too, since the decision is then ESCALATE', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  assert.equal(codes(w, ['--timeout', '300ms']), 3);
  assert.equal(codes(w, ['--timeout', '300ms']), 2);
});

test('wait --exit-code: everything else is 3: no change request, an error, a head that moved, another waiter, a cancelled run', (t) => {
  assert.equal(codes(ownWorld(t, { change: { error: { kind: 'no_change', message: 'none' } } })), 3);
  assert.equal(codes(ownWorld(t, { change: { error: { kind: 'auth', message: 'no' } } })), 3);
  assert.equal(codes(ownWorld(t, { change: [{ headSha: 'a'.repeat(40) }, { headSha: 'b'.repeat(40) }], checks: [[chk('build', 'pending')]] })), 3);
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  writeLock(w.root, { pid: process.pid, sha: head(w), pr: 1, kind: 'wait' });
  assert.equal(codes(w), 3);
  assert.equal(codes(ownWorld(t, { checks: [[old('build', 'cancel')]] })), 3);
  assert.equal(codes(ownWorld(t, { checks: [[]] }), []), 3, 'no checks');
});

test('wait --exit-code: a loop that was escalated is 2 as well, as it is for next --exit-code, whatever CI says', (t) => {
  const green = ownWorld(t, { checks: [[old('build', 'pass')]] });
  assert.match(run(green, ['escalate', 'because the type of add() is not mine to decide']).stdout, /^CIKIT_NEXT=ESCALATED/);
  const waited = run(green, ['wait', '--quiet', '--exit-code']);
  assert.match(waited.stdout, /^CI_VERDICT=GREEN[\s\S]*\nCIKIT_NEXT=ESCALATED\n/);
  assert.equal(waited.status, 2);
  assert.equal(run(green, ['next', '--exit-code']).status, 2, 'next agrees');

  const red = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: x' } });
  run(red, ['escalate', 'stuck']);
  assert.equal(codes(red), 2, 'a red is 2 too once the loop is escalated');
  assert.equal(codes(red, ['--no-next']), 1, 'with no decision taken the verdict decides');
  assert.equal(run(red, ['wait', '--quiet', '--json', '--exit-code']).status, 2);
});

test('wait --exit-code with --no-next: no decision is taken, so a red that repeats is still 1', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: the same failure' } });
  assert.equal(codes(w, ['--no-next']), 1);
  w.repo.commit('src/fix.txt', 'again\n');
  w.repo.push();
  assert.equal(codes(w, ['--no-next']), 1);
});

test('wait --exit-code with --json: the code is the same, and the JSON names the decision', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: x' } });
  const r = run(w, ['wait', '--quiet', '--json', '--exit-code']);
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).decision.next, 'FIX');
});

test('without --exit-code every verdict exits 0', (t) => {
  for (const w of [ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: x' } }), ownWorld(t, { checks: [[chk('build', 'pending')]] }), ownWorld(t, { change: { error: { kind: 'auth', message: 'no' } } })]) {
    assert.equal(run(w, ['wait', '--quiet', '--timeout', '200ms']).status, 0);
  }
});
