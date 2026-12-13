// Runner mode: CIKIT_RUNNER_WAITS=1 says that a runner (not the agent) waits for CI. `cikit wait` then takes no lock and
// asks nothing; `cikit push`, `cikit rerun` and the decision tell the agent to end its turn instead of starting a wait.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { renderDecision } from '../../lib/next.mjs';
import { recordVerdict } from '../../lib/state.mjs';
import * as sync from '../../lib/sync.mjs';
import { runnerWaits } from '../../lib/util.mjs';
import fake from '../support/fake-provider.mjs';
import { chk, cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { lockPath, run } from '../support/wait-world.mjs';

useWorld();

const RUNNER = { CIKIT_RUNNER_WAITS: '1' };
const TWO_LINES = 'CI_VERDICT=RUNNER_WAITS\nThe runner waits for CI; end your turn.\n';

/** Set CIKIT_RUNNER_WAITS for the library calls of one test, and put the variable back after it. */
function inRunnerMode(t, value = '1') {
  const before = process.env.CIKIT_RUNNER_WAITS;
  process.env.CIKIT_RUNNER_WAITS = value;
  t.after(() => {
    if (before === undefined) delete process.env.CIKIT_RUNNER_WAITS;
    else process.env.CIKIT_RUNNER_WAITS = before;
  });
}

// ========================================================================================== the switch

test('runnerWaits: only the value 1 switches the mode on, read at the time of the call', () => {
  assert.equal(runnerWaits({ CIKIT_RUNNER_WAITS: '1' }), true);
  for (const value of ['0', '', 'true', 'yes', ' 1', undefined]) assert.equal(runnerWaits({ CIKIT_RUNNER_WAITS: value }), false, String(value));
  assert.equal(runnerWaits({}), false);
});

// ====================================================================================== cikit wait

test('runner mode: cikit wait prints two lines, asks the provider nothing, takes no lock, makes no folder and exits 0', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  const r = run(w, ['wait'], { env: RUNNER });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, TWO_LINES);
  assert.equal(r.stderr, '');
  assert.ok(!fs.existsSync(lockPath(w)), 'no .cikit/wait.lock');
  assert.ok(!fs.existsSync(path.join(w.root, '.cikit')), 'no .cikit folder at all');
  assert.deepEqual(w.calls(), [], 'the provider was not called');
});

test('runner mode: with --exit-code the code is 3; the flags of the wait are accepted, --json gives a document', (t) => {
  const w = ownWorld(t);
  assert.equal(run(w, ['wait', '--exit-code'], { env: RUNNER }).status, 3);
  const flags = run(w, ['wait', '--quiet', '--no-next', '--no-fail-fast', '--scope', 'all', '--timeout', '5m', '--pr', '12'], { env: RUNNER });
  assert.equal(flags.status, 0);
  assert.equal(flags.stdout, TWO_LINES);
  const json = run(w, ['wait', '--json'], { env: RUNNER });
  assert.deepEqual(JSON.parse(json.stdout), { verdict: 'RUNNER_WAITS', message: 'The runner waits for CI; end your turn.' });
  assert.equal(run(w, ['wait', '--json', '--exit-code'], { env: RUNNER }).status, 3);
});

test('runner mode: a flag that is wrong is still a usage error', (t) => {
  const w = ownWorld(t);
  assert.equal(run(w, ['wait', '--scope', 'bogus'], { env: RUNNER }).status, 2);
  assert.equal(run(w, ['wait', '--exit-code=1'], { env: RUNNER }).status, 2);
});

test('runner mode: any other value than 1 is no runner mode: the wait runs', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pass', { completedAt: '2026-12-01T00:00:00Z' })]] });
  for (const value of ['0', '', 'false']) {
    const r = run(w, ['wait', '--quiet', '--no-next'], { env: { CIKIT_RUNNER_WAITS: value } });
    assert.match(r.stdout, /^CI_VERDICT=GREEN /, value);
  }
});

test('runner mode: it needs no repository and no provider', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-runner-'));
  try {
    const r = run({ root: folder, repo: { env: process.env }, file: '/nonexistent' }, ['wait'], { cwd: folder, env: { ...RUNNER, CIKIT_PROVIDER: path.join(folder, 'missing.mjs') } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, TWO_LINES);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

// ============================================================================ push, rerun and the decision

test('runner mode: cikit push ends with "Next: end your turn."; without the mode it tells the agent to start a wait', (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  const pushed = cikit(w, ['push'], { env: RUNNER });
  const lines = pushed.stdout.trim().split('\n');
  assert.match(lines[0], /^PUSH_RESULT=OK /);
  assert.equal(lines.at(-1), 'Next: end your turn.');
  assert.equal(lines.length, 2);

  w.repo.commit('src/again.txt', 'again\n');
  const normal = cikit(w, ['push']);
  assert.match(normal.stdout.trim().split('\n').at(-1), /^Next: start `cikit wait` in the background and end your turn/);
});

test('runner mode: cikit rerun ends with "Next: end your turn."', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'cancel')]] });
  inRunnerMode(t);
  const change = fake.change({ number: 1 });
  const r = await sync.rerun({ root: w.root, cfg: w.cfg, provider: fake, change });
  assert.equal(r.result, 'OK');
  assert.equal(r.text.split('\n').at(-1), 'Next: end your turn.');
});

test('runner mode: a push held back for a pending run says to end the turn, not to run cikit wait', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  w.repo.commit('src/more.txt', 'more\n');
  inRunnerMode(t);
  const r = await sync.guardedPush({ root: w.root, cfg: w.cfg, provider: fake, flags: {} });
  assert.equal(r.reason, 'CI_STILL_GREEN_PENDING');
  assert.doesNotMatch(r.text, /cikit wait/);
  assert.match(r.text, /End your turn/);
  assert.match(r.text, /cikit push --now/);
});

test('runner mode: the decisions that told the agent to run cikit wait now tell it to end its turn', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  inRunnerMode(t);
  const wait = await w.decide();
  assert.equal(wait.next, 'WAIT');
  const doLine = renderDecision(wait).split('\n').at(-1);
  assert.match(doLine, /^DO: .*end your turn/);
  assert.doesNotMatch(doLine, /cikit wait/);
  assert.match(doLine, /Do not poll or sleep/);

  w.set({ checks: [[chk('build', 'cancel')]] });
  const rerun = await w.decide();
  assert.equal(rerun.next, 'RERUN');
  assert.doesNotMatch(renderDecision(rerun), /cikit wait/);
  assert.match(renderDecision(rerun).split('\n').at(-1), /`cikit rerun` \(bounded\), then end your turn/);
});

test('runner mode: FIX does not send the agent to cikit wait for a digest; it names the summary file, or says where the digest is', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]] });
  inRunnerMode(t);
  const without = await w.decide();
  assert.equal(without.next, 'FIX');
  assert.doesNotMatch(renderDecision(without).split('\n').at(-1), /cikit wait/);
  assert.match(renderDecision(without).split('\n').at(-1), /^DO: The failure digest is in the last result of the runner/);

  const head = without.change.headSha;
  w.patchState((st) => recordVerdict(st, { sha: head, verdict: 'RED', signatures: ['0123456789'], failed: ['build'] }));
  const withSummary = await w.decide();
  assert.match(renderDecision(withSummary).split('\n').at(-1), new RegExp(`^DO: The failure digest is in \\.cikit/logs/${head.slice(0, 7)}/summary\\.txt\\. Reproduce locally`));

  const afterWait = await w.decide({ afterWait: true });
  assert.match(renderDecision(afterWait).split('\n').at(-1), /^DO: The digest is above\. Reproduce locally/);
});

test('without the mode the texts send the agent to `cikit wait`', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  const wait = await w.decide();
  assert.match(renderDecision(wait).split('\n').at(-1), /^DO: Start `cikit wait` in the background and end your turn; its result arrives on its own\. Do not poll or sleep\.$/);
  w.set({ checks: [[chk('build', 'cancel')]] });
  assert.match(renderDecision(await w.decide()).split('\n').at(-1), /^DO: `cikit rerun` \(bounded\), then `cikit wait` in the background\.$/);
});
