// The decision, continued (the rules are in next.test.mjs): checks that still run, none or cancelled, green, the threads seam,
// a detached HEAD, the local line and unreadable checks. Every test runs the real code against a real git repository and the
// fake provider.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { renderDecision, start } from '../../lib/next.mjs';
import { nowIso } from '../../lib/util.mjs';
import fake from '../support/fake-provider.mjs';
import { chk, lines, ownWorld, sha7, useWorld, world } from '../support/next-world.mjs';

useWorld();

// --------------------------------------------------------------- checks that still run, none, cancelled

test('rule 6: checks that still run give WAIT, and hold back local work', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending'), chk('lint', 'pass')]] });
  const d = await w.decide();
  assert.equal(d.next, 'WAIT');
  assert.equal(d.reason, `1 check(s) still running on ${sha7(w.repo.head())}`);
  assert.match(lines(d).at(-1), /^DO: Start `cikit wait` in the background and end your turn; its result arrives on its own\. Do not poll or sleep\.$/);
  w.repo.commit('src/more.txt', 'x\n', 'more');
  const held = await w.decide();
  assert.equal(held.reason, `1 check(s) still running on ${sha7(w.repo.git(['rev-parse', 'origin/feat']))}; hold your local changes until this run ends or fails`);
});

test('rule 6: a failure outranks a check that still runs', async (t) => {
  const w = world(t, { checks: [[chk('build', 'pending'), chk('lint', 'fail')]] });
  assert.equal((await w.decide()).next, 'FIX');
});

test('rule 6: CI that timed out twice in a row gives ESCALATE', async (t) => {
  const w = world(t, { checks: [[chk('build', 'pending')]] });
  w.patchState({ timeouts: 1 });
  assert.equal((await w.decide()).next, 'WAIT');
  w.patchState({ timeouts: 2 });
  const d = await w.decide();
  assert.equal(d.next, 'ESCALATE');
  assert.equal(d.reason, `CI did not finish within the wait timeout twice in a row on ${sha7(w.repo.head())}`);
});

test('rule 7: no checks give NO_CHECKS', async (t) => {
  const w = world(t, { checks: [[]] });
  const d = await w.decide();
  assert.equal(d.next, 'NO_CHECKS');
  assert.equal(d.reason, `no checks exist for ${sha7(w.repo.head())}`);
  assert.match(lines(d).at(-1), /^DO: No CI ran for this commit\. .*do not push empty commits to poke CI\.$/);
});

test('rule 7: checks that settings ignore are no checks', async (t) => {
  const w = world(t, { checks: [[chk('codecov/patch', 'pass')]] });
  w.cfg.checks.ignore = ['codecov/*'];
  assert.equal((await w.decide()).next, 'NO_CHECKS');
});

test('rule 7: no checks right after a push of this commit give WAIT, until the grace is over', async (t) => {
  const w = world(t, { checks: [[]] });
  w.patchState({ pushes: [{ sha: w.repo.head(), at: nowIso(), forced: false }] });
  w.cfg.checks.registration_grace_seconds = 300;
  const fresh = await w.decide();
  assert.equal(fresh.next, 'WAIT');
  assert.equal(fresh.reason, 'checks are not registered yet for the commit you just pushed');
  w.cfg.checks.registration_grace_seconds = 10;
  w.patchState({ pushes: [{ sha: w.repo.head(), at: new Date(Date.now() - 11000).toISOString(), forced: false }] });
  assert.equal((await w.decide()).next, 'NO_CHECKS');
});

test('rule 7: cancelled checks give RERUN', async (t) => {
  const w = world(t, { checks: [[chk('build', 'pass'), chk('lint', 'cancel')]] });
  const d = await w.decide();
  assert.equal(d.next, 'RERUN');
  assert.equal(d.reason, '1 check(s) were cancelled: lint');
  assert.match(lines(d).at(-1), /^DO: `cikit rerun` \(bounded\), then `cikit wait` in the background\.$/);
});

// ------------------------------------------------------------------------------ green

test('rule 8: green with commits that are not pushed gives PUSH, and the reason says where the work stands', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/x.txt', 'x\n', 'x');
  const d = await w.decide();
  assert.equal(d.next, 'PUSH');
  assert.equal(d.reason, `CI is green on ${sha7(d.change.headSha)}, but your local work is not on the PR yet (commits not pushed yet)`);
  assert.match(lines(d).at(-1), /^DO: Run the local checks, commit, then `cikit push`\. One push for everything you have\.$/);
});

test('rule 8: green with uncommitted work gives PUSH; an amended head is called rewritten', async (t) => {
  const w = ownWorld(t);
  fs.appendFileSync(path.join(w.root, 'README.md'), 'edit\n');
  const dirty = await w.decide();
  assert.equal(dirty.next, 'PUSH');
  assert.equal(dirty.local, 'uncommitted changes from this loop in 1 file(s): README.md');
  w.repo.git(['checkout', '--', 'README.md']);
  w.repo.git(['commit', '--amend', '-q', '-m', 'amended']);
  const rewritten = await w.decide();
  assert.equal(rewritten.next, 'PUSH');
  assert.equal(rewritten.local, 'rewritten relative to the PR head (rebased or amended), not pushed yet');
});

test('rule 8: green right after a push of cikit, or right after a check completed, is WAIT: more checks may still appear', async (t) => {
  const w = world(t, { checks: [[chk('quick', 'pass')]] });
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  w.patchState({ pushes: [{ sha: w.repo.head(), at: ago(5000), forced: false }] });
  const fresh = await w.decide();
  assert.equal(fresh.next, 'WAIT');
  assert.equal(fresh.reason, `every check on ${sha7(w.repo.head())} passed, but the last push or check result is under two minutes old; more checks may still appear`);
  assert.equal((await w.decide({ afterWait: true })).next, 'DONE', 'a wait that just ended has let CI settle');
  w.patchState({ pushes: [{ sha: w.repo.head(), at: ago(3 * 60 * 1000), forced: false }] });
  assert.equal((await w.decide()).next, 'DONE', 'two minutes after the push');
  w.patchState({ pushes: [] });
  w.set({ checks: [[chk('quick', 'pass', { completedAt: ago(30 * 1000) })]] });
  assert.equal((await w.decide()).next, 'WAIT', 'a check that completed half a minute ago, on a commit cikit did not push');
  w.set({ checks: [[chk('quick', 'pass', { completedAt: ago(3 * 60 * 1000) })]] });
  assert.equal((await w.decide()).next, 'DONE');
});

test('rule 8: green and clean gives DONE with the merge state as the reason', async (t) => {
  const cases = [
    [{ mergeState: 'CLEAN' }, 'ready to merge'],
    [{ mergeState: 'HAS_HOOKS' }, 'ready to merge'],
    [{ mergeState: 'BLOCKED' }, 'CI is green and nothing is waiting on you; waiting for approval or another required condition'],
    [{ mergeState: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED' }, 'everything is answered; waiting for the reviewer who requested changes'],
    [{ mergeState: 'UNSTABLE' }, 'mergeable; only optional checks are failing'],
    [{ mergeState: 'CLEAN', draft: true }, 'CI is green; the PR is still a draft'],
    [{ mergeState: 'WEIRD' }, 'CI is green and nothing is waiting on you (merge state WEIRD)'],
  ];
  for (const [fields, reason] of cases) {
    const w = world(t, (me) => ({ change: me.change(fields) }));
    const d = await w.decide();
    assert.equal(d.next, 'DONE', JSON.stringify(fields));
    assert.equal(d.reason, reason);
    assert.match(lines(d).at(-1), /^DO: Nothing is left for you to do\. Report this state to the human and stop\.$/);
  }
});

test('rule 8: a host that wants the branch up to date gives SYNC after the work is pushed', async (t) => {
  const w = ownWorld(t, (me) => ({ change: me.change({ mergeState: 'BEHIND' }) }));
  const d = await w.decide();
  assert.equal(d.next, 'SYNC');
  assert.equal(d.reason, 'branch protection requires the branch to be up to date with its base');
  w.repo.commit('src/x.txt', 'x\n', 'x');
  assert.equal((await w.decide()).next, 'PUSH', 'unpushed work comes before the update');
});

test('rule 8: skipped checks alone are green', async (t) => {
  const w = world(t, { checks: [[chk('docs', 'skipping')]] });
  assert.equal((await w.decide()).next, 'DONE');
});

// --------------------------------------------------------------------------- the threads seam

const COUNTS = { actionable: 2, human: 1, bot: 1, summaries: 0, awaitingReviewer: 3 };

test('threads seam: with nothing plugged in no thread is read and no THREADS line is printed', async (t) => {
  const w = world(t, { threads: [{ id: 'T1', resolved: false, outdated: false, comments: [{ author: 'alice', body: 'hm', at: nowIso() }] }] });
  const d = await w.decide();
  assert.equal(d.next, 'DONE');
  assert.equal(d.threads, null);
  assert.ok(!renderDecision(d).includes('THREADS:'));
  assert.equal(w.calls('threads').length, 0);
});

test('threads seam: items waiting on the author give THREADS, with the counts in the reason and the block', async (t) => {
  const w = world(t);
  const seen = [];
  const readThreads = async (arg) => {
    seen.push(Object.keys(arg).sort().join(','));
    return { ok: true, counts: COUNTS };
  };
  const d = await w.decide({ readThreads });
  assert.equal(d.next, 'THREADS');
  assert.equal(d.reason, '2 review item(s) are waiting on you (1 human thread(s), 1 bot thread(s), 0 review summary(ies))');
  assert.deepEqual(seen, ['cfg,change,provider,root,st']);
  assert.ok(lines(d).includes('THREADS: 2 waiting on you, 3 waiting on reviewers'));
  assert.match(lines(d).at(-1), /^DO: `cikit threads` lists them\./);
});

test('threads seam: nothing waiting on the author goes on; a failed read is shown and goes on', async (t) => {
  const w = world(t);
  const none = await w.decide({ readThreads: async () => ({ ok: true, counts: { ...COUNTS, actionable: 0 } }) });
  assert.equal(none.next, 'DONE');
  assert.ok(lines(none).includes('THREADS: 0 waiting on you, 3 waiting on reviewers'));
  const failed = await w.decide({ readThreads: async () => ({ ok: false, error: 'rate limited' }) });
  assert.equal(failed.next, 'DONE');
  assert.ok(lines(failed).includes('THREADS: could not be read (rate limited)'));
  const thrown = await w.decide({ readThreads: async () => { throw new Error('threads boom'); } });
  assert.equal(thrown.next, 'DONE');
  assert.match(renderDecision(thrown), /THREADS: could not be read \(.*threads boom\)/);
});

test('threads seam: it is asked only once CI is green and the work is pushed', async (t) => {
  let asked = 0;
  const readThreads = async () => {
    asked += 1;
    return { ok: true, counts: COUNTS };
  };
  const red = world(t, { checks: [[chk('build', 'fail')]] });
  assert.equal((await red.decide({ readThreads })).next, 'FIX');
  const pending = world(t, { checks: [[chk('build', 'pending')]] });
  assert.equal((await pending.decide({ readThreads })).next, 'WAIT');
  const green = ownWorld(t);
  green.repo.commit('src/x.txt', 'x\n', 'x');
  assert.equal((await green.decide({ readThreads })).next, 'PUSH');
  assert.equal(asked, 0);
});

test('threads seam: counts that are no object are a failed read, not an exception', async (t) => {
  const w = world(t);
  for (const counts of [undefined, null, 'many', 7, [], [1, 2]]) {
    const d = await w.decide({ readThreads: async () => ({ ok: true, counts }) });
    assert.equal(d.next, 'DONE', JSON.stringify(counts));
    assert.equal(d.threads, null);
    assert.match(lines(d).find((line) => line.startsWith('THREADS: ')), /^THREADS: could not be read \(.+\)$/, JSON.stringify(counts));
  }
  const empty = await w.decide({ readThreads: async () => undefined });
  assert.equal(empty.next, 'DONE');
});

test('threads seam: counts that are not numbers count as zero, and the ones given are used', async (t) => {
  const w = world(t);
  const odd = await w.decide({ readThreads: async () => ({ ok: true, counts: { actionable: 'many', human: null, bot: -1, summaries: NaN, awaitingReviewer: {} } }) });
  assert.equal(odd.next, 'DONE');
  assert.ok(lines(odd).includes('THREADS: 0 waiting on you, 0 waiting on reviewers'));
  const partial = await w.decide({ readThreads: async () => ({ ok: true, counts: { actionable: 2 } }) });
  assert.equal(partial.next, 'THREADS');
  assert.equal(partial.reason, '2 review item(s) are waiting on you (0 human thread(s), 0 bot thread(s), 0 review summary(ies))');
});

test('threads seam: THREADS comes before the branch update', async (t) => {
  const w = world(t, (me) => ({ change: me.change({ mergeState: 'BEHIND' }) }));
  assert.equal((await w.decide({ readThreads: async () => ({ ok: true, counts: COUNTS }) })).next, 'THREADS');
});

// ---------------------------------------------------------- Review Focus 3: a detached HEAD

test('detached HEAD: next gives NO_PR, names the fix, and does not ask the provider', async (t) => {
  const w = ownWorld(t);
  w.repo.git(['checkout', '-q', '--detach']);
  const d = await w.decide();
  assert.equal(d.next, 'NO_PR');
  const text = renderDecision(d);
  assert.match(text, /^CIKIT_NEXT=NO_PR\nreason: HEAD is detached/);
  assert.match(lines(d).at(-1), /^DO: Check out the branch of the pull request \(`git switch <branch>`\).*`cikit next --pr N`/);
  assert.match(lines(d)[1], /git switch <branch>/);
  assert.equal(w.calls('change').length, 0);
});

test('detached HEAD: naming the change request with a number still asks the provider', async (t) => {
  const w = ownWorld(t);
  w.repo.git(['checkout', '-q', '--detach']);
  const d = await w.decide({ number: 1 });
  assert.equal(w.calls('change').length, 1);
  assert.deepEqual(w.calls('change')[0], { method: 'change', number: 1 });
  assert.equal(d.next, 'DONE');
  assert.equal(d.local, 'on branch HEAD, not the PR branch; local state not compared');
});

// -------------------------------------------------------------------- the local state line

test('local line: clean at the head of the change, and on a branch that is not the one of the change', async (t) => {
  const w = world(t);
  assert.equal((await w.decide()).local, 'clean, same commit as the PR head');
  w.set({ change: w.change({ headBranch: 'other' }), checks: [[chk('build', 'pass')]] });
  assert.equal((await w.decide()).local, 'on branch feat, not the PR branch; local state not compared');
});

test('local line: files changed before the loop started are left alone, and what changes later counts', async (t) => {
  const w = ownWorld(t);
  fs.writeFileSync(path.join(w.root, 'app.txt'), 'my experiment\n');
  fs.appendFileSync(path.join(w.root, 'README.md'), 'mine\n');
  assert.equal((await w.decide()).next, 'PUSH', 'without a baseline a modified tracked file counts');

  await start({ root: w.root, cfg: w.cfg, provider: fake });
  const quiet = await w.decide();
  assert.equal(quiet.next, 'DONE');
  assert.equal(quiet.local, 'clean, same commit as the PR head; 2 file(s) were already changed before the loop started and are left alone');

  fs.writeFileSync(path.join(w.root, 'new-helper.txt'), 'h\n');
  const loop = await w.decide();
  assert.equal(loop.next, 'PUSH');
  assert.match(loop.local, /^uncommitted changes from this loop in 1 file\(s\): new-helper\.txt; 2 file\(s\) were already changed before the loop started and are left alone$/);

  fs.appendFileSync(path.join(w.root, 'README.md'), 'changed again\n');
  assert.match((await w.decide()).local, /uncommitted changes from this loop in 2 file\(s\): /);
});

test('local line: at most five files are named', async (t) => {
  const w = ownWorld(t);
  for (let i = 0; i < 7; i += 1) fs.writeFileSync(path.join(w.root, `f${i}.txt`), 'x\n');
  w.repo.git(['add', '.']);
  const d = await w.decide();
  assert.match(d.local, /^uncommitted changes from this loop in 7 file\(s\): f0\.txt, f1\.txt, f2\.txt, f3\.txt, f4\.txt$/);
});

// ------------------------------------------------------------------------ the checks cannot be read

test('checks: {ok: false} gives ERROR "cannot read checks: <error>", with the change in the block', async (t) => {
  const w = world(t, { checks: [{ ok: false, error: 'rate limit exceeded' }] });
  const d = await w.decide();
  assert.equal(d.next, 'ERROR');
  assert.equal(d.reason, 'cannot read checks: rate limit exceeded');
  assert.match(lines(d)[2], /^PR=#1 /);
  assert.match(lines(d).at(-1), /^DO: Fix the access problem above .*`cikit next` again\.$/);
});

test('checks: a provider that throws in checks() gives ERROR with the message and does not crash', async (t) => {
  const w = world(t, { checks: [{ throw: 'checks exploded' }] });
  const d = await w.decide();
  assert.equal(d.next, 'ERROR');
  assert.match(d.reason, /checks exploded/);
  const rejecting = await w.decide({ provider: { ...fake, checks: async () => { throw new Error('late boom'); } } });
  assert.equal(rejecting.next, 'ERROR');
  assert.match(rejecting.reason, /late boom/);
});

test('checks: an answer that is empty, or has no ok, is an ERROR too', async (t) => {
  const w = world(t);
  for (const answer of [undefined, null, {}, { all: [], required: [] }, { ok: 'yes', all: [], required: [] }]) {
    const d = await w.decide({ provider: { ...fake, checks: () => answer } });
    assert.equal(d.next, 'ERROR', JSON.stringify(answer));
    assert.match(d.reason, /^cannot read checks: /);
  }
});

test('checks: an error given as an object with a message is read too', async (t) => {
  const w = world(t);
  const d = await w.decide({ provider: { ...fake, checks: () => ({ ok: false, error: { message: 'odd shape' } }) } });
  assert.equal(d.next, 'ERROR');
  assert.equal(d.reason, 'cannot read checks: odd shape');
});
