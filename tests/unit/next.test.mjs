// The decision: lib/next.mjs `decide` and what it prints, rule by rule in the order of the contract. Every test runs the real
// code against a real git repository and the fake provider. The rest of the decision tests are in next-states.test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderDecision, start } from '../../lib/next.mjs';
import { recordVerdict } from '../../lib/state.mjs';
import { nowIso } from '../../lib/util.mjs';
import fake from '../support/fake-provider.mjs';
import { chk, FAR, lines, ownWorld, sha7, useWorld, world } from '../support/next-world.mjs';

useWorld();

// ------------------------------------------------------- the order of the rules, one test for each

test('rule 1: a loop that was escalated stays ESCALATED and asks the provider nothing', async (t) => {
  const w = world(t);
  w.patchState({ escalated: { reason: 'I need a human for the type of add()', at: nowIso() } });
  const d = await w.decide();
  assert.equal(d.next, 'ESCALATED');
  assert.equal(d.reason, 'I need a human for the type of add()');
  assert.deepEqual(w.calls(), []);
  assert.match(lines(d).at(-1), /^DO: .*ESCALATE\.md/);
});

test('rule 2: a provider that finds no change request gives NO_PR with its message', async (t) => {
  const w = world(t, { change: { error: { kind: 'no_change', message: 'no change request for branch feat' } } });
  const d = await w.decide();
  assert.equal(d.next, 'NO_PR');
  assert.equal(d.reason, 'no change request for branch feat');
  assert.match(lines(d).at(-1), /^DO: Open a pull request for this branch first.*`cikit start`/);
});

test('rule 2: any other provider error gives ERROR with its message, for every kind', async (t) => {
  for (const kind of ['auth', 'missing', 'error']) {
    const w = world(t, { change: { error: { kind, message: `${kind} went wrong` } } });
    const d = await w.decide();
    assert.equal(d.next, 'ERROR', kind);
    assert.equal(d.reason, `${kind} went wrong`);
  }
});

test('rule 2: a provider that throws in change() gives ERROR with the message and does not crash', async (t) => {
  const w = world(t);
  const provider = { ...fake, change: () => { throw new Error('kaboom in change'); } };
  const d = await w.decide({ provider });
  assert.equal(d.next, 'ERROR');
  assert.match(d.reason, /kaboom in change/);
  assert.match(d.reason, /change/);
  assert.ok(renderDecision(d).startsWith('CIKIT_NEXT=ERROR\n'));
});

test('rule 2: a provider whose change() rejects, or answers nothing, gives ERROR too', async (t) => {
  const w = world(t);
  const rejects = await w.decide({ provider: { ...fake, change: async () => { throw new Error('async boom'); } } });
  assert.equal(rejects.next, 'ERROR');
  assert.match(rejects.reason, /async boom/);
  const nothing = await w.decide({ provider: { ...fake, change: () => undefined } });
  assert.equal(nothing.next, 'ERROR');
});

test('rule 2: a closed or merged change request is DONE, and its checks are never read', async (t) => {
  for (const state of ['MERGED', 'CLOSED']) {
    const w = world(t, { change: { state, headSha: FAR, headBranch: 'feat' } });
    const d = await w.decide();
    assert.equal(d.next, 'DONE', state);
    assert.equal(d.reason, `the pull request is ${state.toLowerCase()}`);
    assert.equal(w.calls('checks').length, 0);
  }
});

test('rule 2: a mergeable state of UNKNOWN is asked again, with a pause, and the later answer counts', async (t) => {
  const w = world(t, (me) => ({ change: [me.change({ mergeable: 'UNKNOWN' }), me.change({ mergeable: 'CONFLICTING' })] }));
  const d = await w.decide();
  assert.equal(d.next, 'SYNC');
  assert.equal(w.calls('change').length, 2);
  assert.deepEqual(w.pauses, [1500]);
});

test('rule 2: a mergeable state that stays UNKNOWN is asked three more times, then taken as it is', async (t) => {
  const w = world(t, (me) => ({ change: me.change({ mergeable: 'UNKNOWN' }) }));
  const d = await w.decide();
  assert.equal(d.next, 'DONE');
  assert.equal(w.calls('change').length, 4);
  assert.deepEqual(w.pauses, [1500, 1500, 1500]);
});

test('rule 3: a push of the last two minutes that the host has not registered gives WAIT, after six more looks', async (t) => {
  const w = world(t);
  const head = w.repo.head();
  w.patchState({ pushes: [{ sha: head, at: nowIso(), forced: false }] });
  w.set({ change: { headSha: FAR, headBranch: 'feat' } });
  const d = await w.decide();
  assert.equal(d.next, 'WAIT');
  assert.equal(d.reason, `the host has not registered your push of ${sha7(head)} yet`);
  assert.equal(w.calls('change').length, 7);
  assert.deepEqual(w.pauses, [2000, 2000, 2000, 2000, 2000, 2000]);
  assert.equal(w.calls('checks').length, 0);
});

test('rule 3: a push that shows up on the second look carries on to the checks', async (t) => {
  const w = world(t);
  w.patchState({ pushes: [{ sha: w.repo.head(), at: nowIso(), forced: false }] });
  w.set({ change: [{ headSha: FAR, headBranch: 'feat' }, w.change()] });
  const d = await w.decide();
  // The checks were read: the answer is the wait for CI to settle on a push this fresh (rule 8), not "not registered yet".
  assert.equal(d.next, 'WAIT');
  assert.match(d.reason, /^every check on [0-9a-f]{7} passed, but the last push/);
  assert.equal(w.calls('checks').length, 1);
  assert.deepEqual(w.pauses, [2000]);
  assert.equal(d.change.headSha, w.repo.head());
});

test('rule 3: a push older than two minutes is not waited for', async (t) => {
  const w = world(t);
  w.patchState({ pushes: [{ sha: w.repo.head(), at: new Date(Date.now() - 125000).toISOString(), forced: false }] });
  w.set({ change: { headSha: FAR, headBranch: 'feat' } });
  const d = await w.decide();
  assert.notEqual(d.next, 'WAIT');
  assert.deepEqual(w.pauses, []);
});

test('rule 3: a recent push of another commit than the local head is not waited for', async (t) => {
  const w = world(t);
  w.patchState({ pushes: [{ sha: 'a'.repeat(40), at: nowIso(), forced: false }] });
  w.set({ change: { headSha: FAR, headBranch: 'feat' } });
  const d = await w.decide();
  assert.equal(d.next, 'PULL', 'the host shows a commit we do not have; our push is not the one it lags behind');
  assert.deepEqual(w.pauses, []);
  assert.equal(w.calls('change').length, 1);
});

test('rule 3: a recent push of the local head is not waited for when the change is on another branch', async (t) => {
  const w = world(t, (me) => ({ change: me.change({ headBranch: 'other', head_from_git: undefined, headSha: FAR }) }));
  w.patchState({ pushes: [{ sha: w.repo.head(), at: nowIso(), forced: false }] });
  const d = await w.decide();
  assert.notEqual(d.next, 'WAIT');
  assert.deepEqual(w.pauses, []);
  assert.equal(w.calls('change').length, 1);
});

test('rule 3: commits of someone else on the branch give PULL, never PUSH', async (t) => {
  const w = ownWorld(t);
  const other = path.join(w.repo.dir, 'other');
  w.repo.git(['clone', '-q', '-b', 'feat', w.repo.origin, other], { cwd: w.repo.dir });
  fs.writeFileSync(path.join(other, 'teammate.txt'), 'hi\n');
  w.repo.git(['add', '.'], { cwd: other });
  w.repo.git(['commit', '-qm', 'teammate'], { cwd: other });
  w.repo.git(['push', '-q', 'origin', 'feat'], { cwd: other });
  const theirs = w.repo.git(['rev-parse', 'HEAD'], { cwd: other });
  const d = await w.decide();
  assert.equal(d.next, 'PULL');
  assert.equal(d.reason, `the PR branch has commits you do not have locally (${sha7(theirs)}); someone else pushed`);
  assert.equal(d.local, 'behind the PR branch');
  assert.match(lines(d).at(-1), /^DO: Get those commits first .*Never push over them\./);
  w.repo.git(['pull', '-q', '--rebase', 'origin', 'feat']);
  assert.equal((await w.decide()).next, 'DONE');
});

test('rule 4: a branch that conflicts with its base gives SYNC, whatever the checks say', async (t) => {
  const w = world(t, (me) => ({ change: me.change({ mergeable: 'CONFLICTING' }), checks: [[chk('build', 'fail')]] }));
  const d = await w.decide();
  assert.equal(d.next, 'SYNC');
  assert.equal(d.reason, 'the branch conflicts with its base; CI for the change may not start until that is resolved');
  assert.match(lines(d).at(-1), /^DO: `cikit sync` explains; `cikit sync --apply` updates the branch\./);
  assert.equal(w.calls('checks').length, 1, 'the checks are read for the CI line, then ignored');
});

test('rule 5: a failed check that counts gives FIX, naming up to five of them', async (t) => {
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const w = world(t, { checks: [[...names.map((n) => chk(n, 'fail')), chk('ok', 'pass')]] });
  const d = await w.decide();
  assert.equal(d.next, 'FIX');
  assert.equal(d.reason, `6 check(s) failed on ${sha7(w.repo.head())}: a, b, c, d, e`);
});

test('rule 5: FIX tells where the digest is; after a wait it says the digest is above', async (t) => {
  const w = world(t, { checks: [[chk('build', 'fail')]] });
  const plain = lines(await w.decide()).at(-1);
  assert.match(plain, /^DO: Get the failure digest: `cikit wait` returns at once when CI is final\. Reproduce locally, fix the cause, run the local checks, commit, then `cikit push`\.$/);
  const after = lines(await w.decide({ afterWait: true })).at(-1);
  assert.match(after, /^DO: The digest is above\. Reproduce locally/);
  assert.doesNotMatch(after, /Get the failure digest/);
});

test('rule 5: the local check command and the place of the last digest appear in the FIX text', async (t) => {
  const w = world(t, { checks: [[chk('build', 'fail')]] });
  w.cfg.local_check = 'npm test';
  const head = w.repo.head();
  w.patchState((st) => {
    recordVerdict(st, { sha: head, verdict: 'RED', failed: ['build'], signatures: ['aaaaaaaaaa'] });
  });
  const d = await w.decide();
  assert.equal(d.next, 'FIX');
  assert.equal(d.summary, `.cikit/logs/${sha7(head)}/summary.txt`);
  const text = lines(d).at(-1);
  assert.match(text, new RegExp(`\\(last digest: \\.cikit/logs/${sha7(head)}/summary\\.txt\\)`));
  assert.match(text, /run the local checks \(`npm test`\), commit, then `cikit push`\./);
});

test('rule 5: a failed optional check does not count when required checks exist, and the CI line says so', async (t) => {
  const w = world(t, { required: ['build'], checks: [[chk('build', 'pass'), chk('flaky', 'fail')]] });
  const d = await w.decide();
  assert.equal(d.next, 'DONE');
  assert.equal(d.scope, 'required');
  assert.deepEqual(d.optionalFailed, ['flaky']);
  assert.ok(lines(d).includes('CI: 0 failed, 0 pending, 1 passed (required checks only); optional failing, not gating: flaky'));
});

test('rule 5: a red head with commits that are not pushed gives PUSH; with uncommitted work it gives FIX', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]] });
  w.repo.commit('src/fix.txt', 'fix\n', 'a fix');
  const pushed = await w.decide();
  assert.equal(pushed.next, 'PUSH');
  assert.equal(pushed.reason, `CI is red on ${sha7(pushed.change.headSha)} and you have commits that are not pushed`);
  assert.equal(pushed.local, 'commits not pushed yet');
  fs.appendFileSync(path.join(w.root, 'src', 'fix.txt'), 'more\n');
  const dirty = await w.decide();
  assert.equal(dirty.next, 'FIX');
  assert.match(dirty.local, /^uncommitted changes from this loop in 1 file\(s\): src\/fix\.txt$/);
});

test('rule 5: the same failure signatures after a fix give ESCALATE', async (t) => {
  const w = world(t, { checks: [[chk('build', 'fail')]] });
  const head = w.repo.head();
  w.patchState((st) => {
    recordVerdict(st, { sha: 'a'.repeat(40), verdict: 'RED', failed: ['build'], signatures: ['1111111111'] });
    recordVerdict(st, { sha: head, verdict: 'RED', failed: ['build'], signatures: ['1111111111'] });
  });
  const d = await w.decide();
  assert.equal(d.next, 'ESCALATE');
  assert.equal(d.reason, 'the same failure came back after a fix was pushed (same signature twice)');
  assert.match(lines(d).at(-1), /^DO: Stop changing code\. Run: cikit escalate "<what fails, what you tried, what you need from the human>"$/);
});

test('rule 5: two earlier reds with one signature are no repeat for a head that has no verdict yet', async (t) => {
  const w = world(t, { checks: [[chk('build', 'fail')]] });
  w.patchState((st) => {
    recordVerdict(st, { sha: 'a'.repeat(40), verdict: 'RED', failed: ['build'], signatures: ['1111111111'] });
    recordVerdict(st, { sha: 'b'.repeat(40), verdict: 'RED', failed: ['build'], signatures: ['1111111111'] });
  });
  const d = await w.decide();
  assert.equal(d.next, 'FIX', d.reason);
});

test('rule 5: a new signature after a fix is not a repeat', async (t) => {
  const w = world(t, { checks: [[chk('build', 'fail')]] });
  const head = w.repo.head();
  w.patchState((st) => {
    recordVerdict(st, { sha: 'a'.repeat(40), verdict: 'RED', failed: ['build'], signatures: ['1111111111'] });
    recordVerdict(st, { sha: head, verdict: 'RED', failed: ['build'], signatures: ['2222222222'] });
  });
  assert.equal((await w.decide()).next, 'FIX');
});

test('rule 5: red results that reach the limit give ESCALATE, with the limit from the state or else the settings', async (t) => {
  const w = world(t, { checks: [[chk('build', 'fail')]] });
  w.patchState((st) => {
    st.max_iterations = 2;
    recordVerdict(st, { sha: 'a'.repeat(40), verdict: 'RED', failed: ['build'], signatures: ['1111111111'] });
  });
  const limited = await w.decide();
  assert.equal(limited.next, 'ESCALATE');
  assert.equal(limited.reason, '2 red results reached the limit of 2 (loop.max_iterations)');

  w.patchState({ max_iterations: 3 });
  assert.equal((await w.decide()).next, 'FIX', 'two attempts of three');

  w.patchState({ max_iterations: null });
  w.cfg.loop.max_iterations = 2;
  assert.equal((await w.decide()).next, 'ESCALATE', 'the setting applies when the state has no limit');
});

test('rule 5: the red result of this very commit is not counted twice', async (t) => {
  const w = world(t, { checks: [[chk('build', 'fail')]] });
  const head = w.repo.head();
  w.patchState((st) => {
    st.max_iterations = 2;
    recordVerdict(st, { sha: 'a'.repeat(40), verdict: 'RED', failed: ['x'], signatures: ['1111111111'] });
    recordVerdict(st, { sha: head, verdict: 'RED', failed: ['build'], signatures: ['2222222222'] });
  });
  const d = await w.decide();
  assert.equal(d.next, 'ESCALATE');
  assert.equal(d.reason, '2 red results reached the limit of 2 (loop.max_iterations)');
});
