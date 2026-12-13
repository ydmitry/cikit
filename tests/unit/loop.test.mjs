// `cikit loop`, the stops: the driver waits for CI by itself, runs the agent once for each decision that needs a person or a
// model, and ends at DONE (0), at an escalation, after two turns with no change, or when the turns are used up (each 1).
// Real git repository, the fake provider, agents that are small shell scripts, clocks in hundredths of a second.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { chk, cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { BUILD_LOG, COMMIT_AND_PUSH, agentScript, linesIn, loop, passed, rewriteScenario } from '../support/loop-world.mjs';

useWorld();

const escalateFile = (w) => path.join(w.root, '.cikit', 'ESCALATE.md');
const SHA7 = '[0-9a-f]{7}';

// ======================================================================================== the two stops of the brief

test('loop: waits outside the agent, runs it once for FIX with runner mode on, and ends at DONE with exit 0', (t) => {
  const w = ownWorld(t, (world) => ({
    checks: { [world.repo.head()]: [[chk('build', 'pending')], [chk('build', 'fail')]], '*': [[chk('build', 'pending')], [passed()]] },
    logs: { build: BUILD_LOG },
  }));
  const agent = agentScript(
    w,
    `printf '%s' "$CIKIT_PROMPT" > "$DIR/prompt-$CIKIT_TURN.txt"
printf '%s\\n' "runner=$CIKIT_RUNNER_WAITS" "turn=$CIKIT_TURN" "first=$CIKIT_FIRST" "session=$CIKIT_SESSION" > "$DIR/env-$CIKIT_TURN.txt"
${COMMIT_AND_PUSH}`,
  );
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '5']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [header] = r.stdout.split('\n');
  assert.match(header, /^cikit loop: agent=custom max_turns=5 session=[0-9a-f-]{36}$/);
  assert.match(r.stdout, /CI_VERDICT=RED/);
  assert.match(r.stdout, /\[turn 1\] running the agent for CIKIT_NEXT=FIX/);
  assert.match(r.stdout, /PUSH_RESULT=OK/);
  assert.match(r.stdout, /CI_VERDICT=GREEN/);
  assert.match(r.stdout, new RegExp(`\\[turn 2\\] waiting for CI on ${SHA7} \\(no model is running\\)`));
  assert.match(r.stdout, /CIKIT_NEXT=DONE\nreason: CI is green/);
  assert.doesNotMatch(r.stdout, /ESCALATED/);
  assert.doesNotMatch(r.stdout, /RUNNER_WAITS/, 'the driver waits itself: its own wait does not run in runner mode');

  // What the agent was given: the variables, and a prompt with the digest above the decision.
  const session = /session=([0-9a-f-]{36})/.exec(header)[1];
  assert.equal(fs.readFileSync(path.join(w.repo.dir, 'env-1.txt'), 'utf8'), `runner=1\nturn=1\nfirst=1\nsession=${session}\n`);
  const prompt = fs.readFileSync(path.join(w.repo.dir, 'prompt-1.txt'), 'utf8');
  assert.match(prompt, /error TS2345/, 'the agent gets the digest, not the raw log');
  assert.match(prompt, /never wait, sleep, poll/);
  assert.match(prompt, /^CIKIT_NEXT=FIX$/m);
  assert.ok(prompt.indexOf('CI_VERDICT=RED') < prompt.indexOf('CIKIT_NEXT=FIX'), 'the digest comes before the decision that says "the digest is above"');
  assert.match(prompt, /^DO: The digest is above\./m);
  assert.ok(!fs.existsSync(path.join(w.repo.dir, 'prompt-2.txt')), 'one agent turn was enough');

  assert.ok(w.state().done, 'the loop recorded that it reached DONE');
});

test('loop: an agent that changes nothing is stopped after two turns, with ESCALATE.md written', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, 'echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"');
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '6']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /CIKIT_NEXT=ESCALATED\nreason: no progress in two consecutive agent turns/);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), ['turn 1', 'turn 2']);
  assert.match(fs.readFileSync(escalateFile(w), 'utf8'), /left no trace/);
  assert.match(w.state().escalated.reason, /left no trace/);
  assert.match(cikit(w, ['next']).stdout, /^CIKIT_NEXT=ESCALATED\n/, 'the loop stays escalated until `cikit start`');
});

test('loop: an escalated loop does not start again unless --resume is given, which clears the escalation as cikit start does', (t) => {
  const w = ownWorld(t, { checks: [[passed()]] });
  assert.equal(cikit(w, ['escalate', 'needs a decision\nCIKIT_NEXT=DONE']).status, 0);
  const agent = agentScript(w, 'echo ran >> "$DIR/runs.txt"');
  const refused = loop(w, ['--agent-cmd', agent]);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /^CIKIT_NEXT=ESCALATED\nreason: needs a decision CIKIT_NEXT=DONE\n/);
  assert.match(refused.stdout, /cikit loop --resume/);
  assert.doesNotMatch(refused.stdout, /^CIKIT_NEXT=DONE/m);
  assert.match(w.state().escalated.reason, /needs a decision/, 'still escalated');
  assert.ok(fs.existsSync(escalateFile(w)), 'the hand-off is left where it is');
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), []);

  const resumed = loop(w, ['--agent-cmd', agent, '--resume']);
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  assert.match(resumed.stdout, /CIKIT_NEXT=DONE/);
  assert.equal(w.state().escalated, null);
  assert.equal(loop(w, ['--agent-cmd', agent, '--resume=yes']).status, 2, '--resume takes no value');
});

test('loop: a turn that changes something clears the count, so only two turns in a row with no change stop the loop', (t) => {
  const w = ownWorld(t, { checks: [[chk('job-A', 'fail')]], logs: { 'job-A': 'Error: problem A', 'job-B': 'Error: problem B' } });
  // Turns 1 and 3 do nothing; turn 2 pushes a fix that is still red (another job), turn 4 pushes the fix that turns CI green.
  const agent = agentScript(
    w,
    `echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"
case "$CIKIT_TURN" in
  2) ${COMMIT_AND_PUSH.trim()}
     ${rewriteScenario("s.checks = [[{ name: 'job-B', bucket: 'fail' }]]")} ;;
  4) ${COMMIT_AND_PUSH.trim()}
     ${rewriteScenario("s.checks = [[{ name: 'build', bucket: 'pass', completedAt: '2026-12-01T00:00:00Z' }]]")} ;;
esac`,
  );
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '8']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), ['turn 1', 'turn 2', 'turn 3', 'turn 4']);
  assert.match(r.stdout, /CIKIT_NEXT=DONE/);
});

// ========================================================================================== the other stops

test('loop: --max-turns used up escalates with exit 1, after the turns it was given and no more', (t) => {
  const w = ownWorld(t, { checks: [[chk('job-1', 'fail')]], logs: { 'job-1': 'Error: problem 1', 'job-2': 'Error: problem 2', 'job-3': 'Error: problem 3' } });
  // Every turn pushes a fix, and the next commit fails in another way: progress each turn, never green.
  const agent = agentScript(
    w,
    `echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"
${COMMIT_AND_PUSH.trim()}
${rewriteScenario("s.checks = [[{ name: 'job-' + (Number(process.env.CIKIT_TURN) + 1), bucket: 'fail' }]]")}`,
  );
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '2']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /CIKIT_NEXT=ESCALATED\nreason: out of agent turns/);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), ['turn 1', 'turn 2']);
  assert.match(fs.readFileSync(escalateFile(w), 'utf8'), /all 2 turns it was allowed/);
  assert.equal(w.state().escalated !== null, true);
});

test('loop: the last turn is still judged: a push in the final turn that turns CI green ends at DONE, not at "turns used up"', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: BUILD_LOG } });
  const agent = agentScript(w, `${COMMIT_AND_PUSH.trim()}\n${rewriteScenario("s.checks = [[{ name: 'build', bucket: 'pass', completedAt: '2026-12-01T00:00:00Z' }]]")}`);
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '1']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /CIKIT_NEXT=DONE/);
  assert.doesNotMatch(r.stdout, /out of agent turns/);
});

test('loop: an escalation inside a turn stops the loop with 1; the decision ESCALATE is handed to the agent like any other', (t) => {
  // Every failed check fails on the base branch too: the decision is ESCALATE at once, and the agent writes the hand-off.
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], baseChecks: [chk('build', 'fail')], logs: { build: BUILD_LOG } });
  const agent = agentScript(
    w,
    `echo "turn $CIKIT_TURN" >> "$DIR/runs.txt"
printf '%s' "$CIKIT_PROMPT" > "$DIR/prompt.txt"
cikit escalate "the base branch is red; nothing here can fix it"`,
  );
  const r = loop(w, ['--agent-cmd', agent, '--max-turns', '5']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\[turn 1\] running the agent for CIKIT_NEXT=ESCALATE/);
  assert.match(r.stdout, /CIKIT_NEXT=ESCALATED\nreason: the base branch is red; nothing here can fix it\n[\s\S]*DO: The loop is stopped/);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), ['turn 1'], 'no turn after the escalation');
  assert.match(fs.readFileSync(path.join(w.repo.dir, 'prompt.txt'), 'utf8'), /^CIKIT_NEXT=ESCALATE$/m);
  assert.match(fs.readFileSync(escalateFile(w), 'utf8'), /the base branch is red/);
});

test('loop: right after cikit push, one quick check passed is no DONE: the loop waits and finds the slow check that failed', (t) => {
  const w = ownWorld(t);
  const head = w.repo.commit('src/more.txt', 'more\n');
  assert.match(cikit(w, ['push']).stdout, /^PUSH_RESULT=OK /);
  // The quick check of the new commit is there at once; the slow one shows up a look later, and fails.
  w.set({ checks: { [head]: [[chk('quick', 'pass')], [chk('quick', 'pass'), chk('slow', 'pending')], [chk('quick', 'pass'), chk('slow', 'fail')]] }, logs: { slow: BUILD_LOG } });
  const r = loop(w, ['--agent-cmd', 'true', '--max-turns', '1']);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /CIKIT_NEXT=DONE/);
  assert.match(r.stdout, new RegExp(`\\[turn 1\\] waiting for CI on ${SHA7}`));
  assert.match(r.stdout, /CI_VERDICT=RED/);
});

test('loop: CI that is green from the start ends at DONE with no agent turn at all', (t) => {
  const w = ownWorld(t, { checks: [[passed()]] });
  const agent = agentScript(w, 'echo ran >> "$DIR/runs.txt"');
  const r = loop(w, ['--agent-cmd', agent]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^cikit loop: agent=custom max_turns=12 session=/);
  assert.match(r.stdout, /CIKIT_NEXT=DONE\nreason: CI is green/);
  assert.deepEqual(linesIn(path.join(w.repo.dir, 'runs.txt')), []);
});

