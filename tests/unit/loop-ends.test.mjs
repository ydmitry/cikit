// `cikit loop`, the stops that are not DONE or a turn of the agent: a wait that times out or cannot be made, no change
// request or no checks, a head that keeps moving, review items answered one at a time, the arming, the flags.
// Real git repository, the fake provider, agents that are small shell scripts, clocks in hundredths of a second.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { acquireLock } from '../../lib/state.mjs';
import { chk, ownWorld, useWorld } from '../support/next-world.mjs';
import { BUILD_LOG, agentScript, linesIn, loop, passed, rewriteScenario } from '../support/loop-world.mjs';

useWorld();

const escalateFile = (w) => path.join(w.root, '.cikit', 'ESCALATE.md');

test('loop: a wait that times out escalates at once (exit 1) and the agent never runs', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  const agent = agentScript(w, 'echo ran >> "$DIR/runs.txt"');
  const r = loop(w, ['--agent-cmd', agent], { CIKIT_TIMEOUT_MINUTES: '0.0005' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /CI_VERDICT=TIMEOUT/);
  assert.match(r.stdout, /CIKIT_NEXT=ESCALATED\nreason: CI did not finish/);
  assert.match(fs.readFileSync(escalateFile(w), 'utf8'), /CI did not finish/);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), []);
});

test('loop: a pull request closed without a merge ends the loop with 1, as next --exit-code does', (t) => {
  const w = ownWorld(t, (me) => ({ change: me.change({ state: 'CLOSED' }), checks: [[chk('build', 'pass')]] }));
  const r = loop(w, ['--agent-cmd', 'true']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /CIKIT_NEXT=DONE/);
});

test('loop: another waiter on the same commit ends the loop with 1 and says so; the agent never runs', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  // This test process holds the lock of the commit, so it is a live waiter that is not the loop.
  assert.equal(acquireLock(w.root, { sha: w.repo.head(), pr: 1, kind: 'wait' }).ok, true);
  const agent = agentScript(w, 'echo ran >> "$DIR/runs.txt"');
  const r = loop(w, ['--agent-cmd', agent]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /CI_VERDICT=ALREADY_WAITING/);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), []);
});

test('loop: no change request and no checks are stops too (exit 1), with the decision printed', (t) => {
  const none = ownWorld(t, { checks: [[]] });
  const r = loop(none, ['--agent-cmd', 'true'], { CIKIT_GRACE_SECONDS: '0.05' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /CIKIT_NEXT=NO_CHECKS/);

  const missing = ownWorld(t, { change: { error: { kind: 'no_change', message: 'no pull request for this branch' } } });
  const r2 = loop(missing, ['--agent-cmd', 'true']);
  assert.equal(r2.status, 1, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /CIKIT_NEXT=NO_PR/);
});

test('loop: a reply or a resolve is progress: three review items answered one at a time end at DONE', (t) => {
  const item = (id) => ({ id, path: 'app.ts', line: 3, resolved: false, outdated: false, comments: [{ author: 'alice', body: `please look at ${id}`, at: '2026-12-01T10:00:00Z' }] });
  const w = ownWorld(t, { checks: [[passed()]], threads: [item('T1'), item('T2'), item('T3')] });
  // Each turn answers the item that is first in the list and leaves the others: nothing is committed or pushed.
  const agent = agentScript(w, `echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"\ncikit threads reply "T$CIKIT_TURN" "done"\n${rewriteScenario('s.threads.shift()')}`);
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '6']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\[turn 1\] running the agent for CIKIT_NEXT=THREADS/);
  assert.match(r.stdout, /THREADS: 2 waiting on you/);
  assert.match(r.stdout, /CIKIT_NEXT=DONE/);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), ['turn 1', 'turn 2', 'turn 3']);
});

test('loop: a head that keeps moving never lets a wait end in a result: the loop gives up and hands over to a person', (t) => {
  // Another head on every look at the change request, and checks that never end: each wait ends HEAD_MOVED.
  const heads = Array.from({ length: 300 }, (_, i) => ({ headBranch: 'elsewhere', headSha: String(i + 1).padStart(40, '0') }));
  const w = ownWorld(t, { change: heads, checks: [[chk('build', 'pending')]] });
  const agent = agentScript(w, 'echo ran >> "$DIR/runs.txt"');
  const r = loop(w, ['--agent-cmd', agent]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /CI_VERDICT=HEAD_MOVED/);
  assert.match(r.stdout, /CIKIT_NEXT=ESCALATED\nreason: CI did not settle/);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), []);
  assert.match(fs.readFileSync(escalateFile(w), 'utf8'), /waits in a row/);
});

test('loop: it arms the loop, so the guards are on while an agent turn runs', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, 'cikit state --json > "$DIR/state-during.json"');
  loop(w, ['--agent-cmd', agent, '--max-turns', '1']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.repo.dir, 'state-during.json'), 'utf8')).active, true);
});

test('loop: boolean flags take no value, and --pr and --max are checked like those of start', (t) => {
  const w = ownWorld(t, { checks: [[passed()]] });
  assert.equal(loop(w, ['--agent-cmd', 'true', '--fresh=yes']).status, 2);
  assert.equal(loop(w, ['--agent-cmd', 'true', '--pr', 'abc']).status, 2);
  assert.equal(loop(w, ['--agent-cmd', 'true', '--max', '0']).status, 2);
  assert.ok(!fs.existsSync(path.join(w.root, '.cikit')), 'nothing was armed');
  assert.equal(loop(w, ['--agent-cmd', 'true', '--pr', '1']).status, 0);
});
