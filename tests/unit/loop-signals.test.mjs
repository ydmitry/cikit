// `cikit loop`, signals: a signal (the terminal, a closed terminal, a kill) stops the agent's whole process group, leaves no
// lock behind and ends the loop with the code of the signal, as `cikit wait` ends: 130 for SIGINT, 129 for SIGHUP, 143 for SIGTERM.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { chk, ownWorld, useWorld } from '../support/next-world.mjs';
import { BUILD_LOG, agentScript, alive, linesIn, reap, startLoop, until } from '../support/loop-world.mjs';

useWorld();

const CODES = { SIGINT: 130, SIGHUP: 129, SIGTERM: 143 };

for (const [signal, code] of Object.entries(CODES)) {
  test(`${signal} during an agent turn: the agent and what it started are stopped, the loop exits ${code}, no lock is left`, async (t) => {
    const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
    const agentPid = path.join(w.repo.dir, 'agent.pid');
    const childPid = path.join(w.repo.dir, 'grandchild.pid');
    // The agent starts a long job in the background, then waits for it: two processes in one group, both far from done.
    const agent = agentScript(w, `sleep 300 &\necho $! > "$DIR/grandchild.pid"\necho $$ > "$DIR/agent.pid"\nwait`);
    const { child, done } = startLoop(w, ['--agent-cmd', agent]);
    // Not in t.after: those hooks run in the order they were made, and the world's own would remove the pid files first.
    try {
      const written = (file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== '';
      await until(() => written(agentPid) && written(childPid), 'the agent to start its job');
      const ids = [agentPid, childPid].map((file) => Number(fs.readFileSync(file, 'utf8').trim()));
      assert.ok(ids.every(alive), 'both processes run before the signal');

      const sent = Date.now();
      child.kill(signal);
      const ended = await done;
      assert.equal(ended.status, code, ended.stdout + ended.stderr);
      assert.ok(Date.now() - sent < 2500, `the stop took ${Date.now() - sent} ms: the group is stopped without waiting out the grace period of 3 s`);
      await until(() => ids.every((pid) => !alive(pid)), 'the agent group to end', 5000);
      assert.ok(!fs.existsSync(path.join(w.root, '.cikit', 'wait.lock')), 'no lock is left');
    } finally {
      reap(agentPid, childPid);
      child.kill('SIGKILL');
    }
  });
}

test('a signal ends the loop for good: no new turn starts while the agent\'s group is being stopped', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const job = path.join(w.repo.dir, 'job-1.pid');
  // The agent itself ends at once on SIGTERM, but its background job ignores it, so stopping the group takes the whole grace
  // period of 3 s. The driver sees the agent end at the start of that time and must not take it for the end of an ordinary turn.
  const agent = agentScript(w, `echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"\n( trap '' TERM; exec sleep 307 ) >/dev/null 2>&1 &\necho $! > "$DIR/job-$CIKIT_TURN.pid"\nwait`);
  const { child, done } = startLoop(w, ['--agent-cmd', agent]);
  const jobs = () => fs.readdirSync(w.repo.dir).filter((name) => /^job-\d+\.pid$/.test(name)).map((name) => path.join(w.repo.dir, name));
  try {
    await until(() => fs.existsSync(job) && fs.readFileSync(job, 'utf8').trim() !== '', 'the agent to start its job');
    child.kill('SIGTERM');
    const ended = await done;
    assert.equal(ended.status, 143, ended.stdout + ended.stderr);
    assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), ['turn 1'], 'the agent was started once');
    assert.equal(jobs().length, 1, 'and left one job, which is gone');
    assert.ok(!alive(Number(fs.readFileSync(job, 'utf8').trim())), 'killed after the grace period');
  } finally {
    reap(...jobs());
    child.kill('SIGKILL');
  }
});

test('a second signal while the group is being stopped kills it at once and ends the loop with the code of the first', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agentPid = path.join(w.repo.dir, 'agent.pid');
  const jobPid = path.join(w.repo.dir, 'job.pid');
  // Neither the agent nor its job gives way to SIGTERM, so only a SIGKILL ends them: the first signal starts the 3 s of grace, the second ends it.
  const agent = agentScript(w, `trap '' TERM\n( trap '' TERM; exec sleep 308 ) >/dev/null 2>&1 &\necho $! > "$DIR/job.pid"\necho $$ > "$DIR/agent.pid"\nwait`);
  const { child, done } = startLoop(w, ['--agent-cmd', agent]);
  try {
    const written = (file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== '';
    await until(() => written(agentPid) && written(jobPid), 'the agent to start its job');
    const ids = [agentPid, jobPid].map((file) => Number(fs.readFileSync(file, 'utf8').trim()));
    child.kill('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(ids.every(alive), 'the first signal alone leaves both standing: they ignore SIGTERM');
    const second = Date.now();
    child.kill('SIGINT');
    const ended = await done;
    assert.equal(ended.status, 130, `ended by ${ended.signal}: ${ended.stdout}${ended.stderr}`);
    assert.ok(Date.now() - second < 2000, 'the second signal did not wait out the grace period');
    await until(() => ids.every((pid) => !alive(pid)), 'the agent and its job to be killed', 5000);
    assert.ok(!fs.existsSync(path.join(w.root, '.cikit', 'wait.lock')), 'no lock is left');
  } finally {
    reap(agentPid, jobPid);
    child.kill('SIGKILL');
  }
});

test('SIGTERM while the driver waits for CI: the lock is released at once and the loop exits 143', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  const agent = agentScript(w, 'echo ran >> "$DIR/runs.txt"');
  const { child, done } = startLoop(w, ['--agent-cmd', agent]);
  t.after(() => child.kill('SIGKILL'));
  const lock = path.join(w.root, '.cikit', 'wait.lock');

  await until(() => fs.existsSync(lock), 'the wait to take its lock');
  child.kill('SIGTERM');
  const ended = await done;
  assert.equal(ended.status, 143, ended.stdout + ended.stderr);
  assert.ok(!fs.existsSync(lock), 'the lock of the wait is gone');
  assert.ok(!fs.existsSync(path.join(w.repo.dir, 'runs.txt')), 'no agent ran');
});

test('a loop that ends by itself leaves no process and no lock behind', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, 'echo done');
  const { child, done } = startLoop(w, ['--agent-cmd', agent, '--max-turns', '3']);
  t.after(() => child.kill('SIGKILL'));
  const ended = await done;
  assert.equal(ended.status, 1, ended.stdout + ended.stderr);
  assert.ok(!fs.existsSync(path.join(w.root, '.cikit', 'wait.lock')));
});
