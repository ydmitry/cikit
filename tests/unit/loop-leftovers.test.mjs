// `cikit loop`, what an agent leaves behind: background jobs of a turn that ended are stopped before the next turn, at the
// end of the loop and before the caller's output is closed; an agent that ignores SIGTERM at the turn limit is killed. Real git repository, the fake provider, agents that are small shell
// scripts. A test that starts long jobs reaps them in a `finally`: the hooks of the world run first and would remove the
// files that name them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { chk, ownWorld, useWorld } from '../support/next-world.mjs';
import { BUILD_LOG, agentScript, alive, loop, reap } from '../support/loop-world.mjs';

useWorld();

const jobFiles = (w) => fs.readdirSync(w.repo.dir).filter((name) => /^job-\d+\.pid$/.test(name)).map((name) => path.join(w.repo.dir, name));
const jobIds = (w) => jobFiles(w).map((file) => Number(fs.readFileSync(file, 'utf8').trim()));

/** Run `body`, then reap whatever job files the agent left, whatever happened. */
async function reaping(w, body) {
  try {
    return await body();
  } finally {
    reap(...jobFiles(w));
  }
}

test('background jobs left by an agent that ended normally are stopped before the next turn', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(
    w,
    `if [ "$CIKIT_TURN" = 1 ]; then
  sleep 303 >/dev/null 2>&1 &
  echo $! > "$DIR/job-1.pid"
elif kill -0 "$(cat "$DIR/job-1.pid")" 2>/dev/null; then
  echo alive > "$DIR/job-state.txt"
else
  echo gone > "$DIR/job-state.txt"
fi`,
  );
  await reaping(w, () => {
    const r = loop(w, ['--agent-cmd', agent, '--max-turns', '3']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /\[turn 1\] .*left running/, 'the loop says what it stopped');
    assert.equal(fs.readFileSync(path.join(w.repo.dir, 'job-state.txt'), 'utf8').trim(), 'gone', 'the job of turn 1 was stopped before turn 2 began');
    assert.ok(jobIds(w).every((pid) => !alive(pid)), 'and nothing is left when the loop ends');
  });
});

test('a job that holds the standard output of the loop does not keep its caller waiting', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  // No redirect: the job has the output pipe of the loop open for as long as it lives.
  const agent = agentScript(w, `sleep 304 &\necho $! > "$DIR/job-$CIKIT_TURN.pid"`);
  await reaping(w, () => {
    const started = Date.now();
    const r = loop(w, ['--agent-cmd', agent, '--max-turns', '1']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(Date.now() - started < 30_000, 'the loop and its output ended long before the job would have');
    assert.ok(jobIds(w).every((pid) => !alive(pid)));
  });
});

test('a leftover job that ignores SIGTERM is killed after the grace period', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, `( trap '' TERM; exec sleep 306 ) >/dev/null 2>&1 &\necho $! > "$DIR/job-$CIKIT_TURN.pid"`);
  await reaping(w, () => {
    const r = loop(w, ['--agent-cmd', agent, '--max-turns', '1']);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok(jobIds(w).every((pid) => !alive(pid)), 'killed, not only asked to stop');
  });
});

test('an agent that leaves nothing running gets no note about it', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, 'echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"');
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '3']);
  assert.doesNotMatch(r.stdout, /left running/);
});

test('turn limit: an agent that ignores SIGTERM is killed after the grace period', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  // The shell ignores SIGTERM and so does what it starts: only SIGKILL ends them.
  const agent = agentScript(w, `trap '' TERM\nsleep 300 &\necho $! > "$DIR/job-$CIKIT_TURN.pid"\necho armed > "$DIR/armed.txt"\nwait`);
  await reaping(w, () => {
    const started = Date.now();
    const r = loop(w, ['--agent-cmd', agent, '--max-turns', '1'], { CIKIT_TURN_TIMEOUT_MINUTES: '0.03' });
    assert.match(r.stdout, /the agent was stopped after 0\.03 minutes/, r.stdout + r.stderr);
    assert.ok(fs.existsSync(path.join(w.repo.dir, 'armed.txt')), 'the agent was set up to ignore SIGTERM');
    assert.ok(Date.now() - started >= 3500, 'it took the grace period of SIGTERM before the kill');
    assert.ok(jobIds(w).every((pid) => !alive(pid)), 'killed, not only asked to stop');
  });
});
