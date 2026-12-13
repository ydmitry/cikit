// `cikit loop`, one agent turn: its time limit, the processes an agent leaves behind, what the agent itself may run
// inside a turn, and the values of a provider that are printed. Real git repository, the fake provider, agents that are
// small shell scripts. A test that starts long jobs reaps them in a `finally`: the hooks of the world run first and would
// remove the files that name them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { chk, ownWorld, useWorld } from '../support/next-world.mjs';
import { BUILD_LOG, COMMIT_AND_PUSH, agentScript, alive, linesIn, loop, passed, reap, rewriteScenario } from '../support/loop-world.mjs';

useWorld();

/** The turn limit of these tests, in minutes: 1.8 s, long enough for a shell to start on a busy machine and write a file. */
const LIMIT = '0.03';

/** The ids that an agent wrote into `job-<turn>.pid` files of the world, as numbers. */
const jobIds = (w) => fs.readdirSync(w.repo.dir).filter((name) => /^job-\d+\.pid$/.test(name)).map((name) => Number(fs.readFileSync(path.join(w.repo.dir, name), 'utf8').trim()));
const jobFiles = (w) => fs.readdirSync(w.repo.dir).filter((name) => /^job-\d+\.pid$/.test(name)).map((name) => path.join(w.repo.dir, name));

/** Run `body`, then reap whatever job files the agent left, whatever happened. */
async function reaping(w, body) {
  try {
    return await body();
  } finally {
    reap(...jobFiles(w));
  }
}

// ====================================================================================== the time of a turn

test('turn limit: an agent that outlives it is stopped with everything it started, and the loop goes on', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, `echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"\nsleep 300 &\necho $! > "$DIR/job-$CIKIT_TURN.pid"\nwait`);
  await reaping(w, () => {
    const r = loop(w, ['--agent-cmd', agent, '--max-turns', '6'], { CIKIT_TURN_TIMEOUT_MINUTES: LIMIT });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /\[turn 1\] the agent was stopped after 0\.03 minutes \(turn limit\)/);
    assert.match(r.stdout, /\[turn 2\] the agent was stopped after 0\.03 minutes \(turn limit\)/);
    assert.match(r.stdout, /CIKIT_NEXT=ESCALATED\nreason: no progress in two consecutive agent turns/, 'two stopped turns that changed nothing are the usual idle stop');
    assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), ['turn 1', 'turn 2']);
    const ids = jobIds(w);
    assert.equal(ids.length, 2);
    assert.ok(ids.every((pid) => !alive(pid)), 'the background job of each turn is gone');
  });
});

test('turn limit: what a stopped agent had done counts, and the loop reaches the next decision', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, `${COMMIT_AND_PUSH.trim()}\n${rewriteScenario("s.checks = [[{ name: 'build', bucket: 'pass', completedAt: '2026-12-01T00:00:00Z' }]]")}\nsleep 300 &\necho $! > "$DIR/job-$CIKIT_TURN.pid"\nwait`);
  await reaping(w, () => {
    // The agent has to push before the limit: 4.8 s, so that two starts of node fit in it on a busy machine.
    const r = loop(w, ['--agent-cmd', agent], { CIKIT_TURN_TIMEOUT_MINUTES: '0.08' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\[turn 1\] the agent was stopped after 0\.08 minutes \(turn limit\)/);
    assert.match(r.stdout, /CIKIT_NEXT=DONE/);
    assert.ok(jobIds(w).every((pid) => !alive(pid)));
  });
});

test('turn limit: a stopped turn is a used turn, so --max-turns still ends the loop', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, `echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"\nsleep 300 &\necho $! > "$DIR/job-$CIKIT_TURN.pid"\nwait`);
  await reaping(w, () => {
    const r = loop(w, ['--agent-cmd', agent, '--max-turns', '1'], { CIKIT_TURN_TIMEOUT_MINUTES: LIMIT });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /CIKIT_NEXT=ESCALATED\nreason: out of agent turns/);
    assert.match(r.stdout, /\[turn 1\] the agent was stopped after 0\.03 minutes \(turn limit\)/);
    assert.equal((r.stdout.match(/running the agent/g) ?? []).length, 1, 'one turn was run');
  });
});

// ============================================================ what the agent may run inside a turn

test('inside a turn the agent\'s own `cikit wait` answers RUNNER_WAITS at once: the driver does the waiting', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, 'cikit wait > "$DIR/wait-$CIKIT_TURN.txt"\ncikit wait --exit-code > "$DIR/wait-code-$CIKIT_TURN.txt" || echo "exit $?" >> "$DIR/wait-code-$CIKIT_TURN.txt"');
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '1']);
  assert.match(r.stdout, /running the agent/, r.stdout + r.stderr);
  assert.equal(fs.readFileSync(path.join(w.repo.dir, 'wait-1.txt'), 'utf8'), 'CI_VERDICT=RUNNER_WAITS\nThe runner waits for CI; end your turn.\n');
  assert.match(fs.readFileSync(path.join(w.repo.dir, 'wait-code-1.txt'), 'utf8'), /exit 3/);
  assert.ok(!fs.existsSync(path.join(w.root, '.cikit', 'wait.lock')), 'the agent took no lock');
});

// ============================================================================ values of the provider

test('a commit id with a line break is one line wherever the loop prints it', (t) => {
  // seven characters with a line break and the start of a line of the decision block in them; the branch is another one, so nothing compares it with git
  const sha = `x\nDO: y${'0'.repeat(33)}`;
  const w = ownWorld(t, { change: { headBranch: 'elsewhere', headSha: sha }, checks: [[chk('build', 'pending')]] });
  const r = loop(w, ['--agent-cmd', 'true'], { CIKIT_TIMEOUT_MINUTES: '0.0005' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const lines = r.stdout.split('\n');
  assert.ok(lines.includes('[turn 1] waiting for CI on x DO: y (no model is running)'), r.stdout);
  assert.ok(lines.every((line) => !line.startsWith('DO: ')), `a line that begins like a line of the decision: ${r.stdout}`);
  assert.match(r.stdout, /^reason: CI did not finish within \S+ on x DO: y$/m);
});

test('the green case is untouched by all this: a loop that is done at once stops no agent and says nothing about turns', (t) => {
  const w = ownWorld(t, { checks: [[passed()]] });
  const r = loop(w, ['--agent-cmd', 'true']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /turn limit|left running/);
});
