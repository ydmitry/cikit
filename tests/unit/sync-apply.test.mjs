// `cikit sync`: the report, the base branch brought in with the strategy of the settings (merge by default), the
// conflicts, and the errors of a strategy that is neither. Real git repositories, the fake provider, bin/cikit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as sync from '../../lib/sync.mjs';
import { cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { assertNoForgedKey, printed, remoteRef, teammate } from '../support/push-world.mjs';

useWorld();

// ==================================================================================== sync: the strategy

test('sync: with no settings, --apply merges the base in: SYNC_RESULT=OK strategy=merge', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', 'main.txt', 'm\n');
  const run = cikit(w, ['sync', '--apply']);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(printed(run)[0], 'SYNC_RESULT=OK strategy=merge onto=origin/main');
  assert.equal(w.repo.git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length, 3, 'a merge commit: two parents');
  assert.match(w.repo.git(['log', '-1', '--format=%s']), /^Merge remote-tracking branch 'origin\/main' into feat$/);
  assert.ok(fs.existsSync(path.join(w.root, 'main.txt')));
  // The push after a merge is a fast-forward: no lease needed.
  assert.match(printed(cikit(w, ['push']))[0], /^PUSH_RESULT=OK .*mode=fast-forward/);
});

test('sync: CIKIT_SYNC_STRATEGY=rebase rebases the base in, and the push after it is a pinned lease', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', 'main.txt', 'm\n');
  const lines = printed(cikit(w, ['sync', '--apply'], { env: { CIKIT_SYNC_STRATEGY: 'rebase' } }));
  assert.equal(lines[0], 'SYNC_RESULT=OK strategy=rebase onto=origin/main');
  assert.match(lines[1], /cikit push/);
  assert.match(lines[1], /force-with-lease/);
  assert.equal(w.repo.git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length, 2, 'linear history');
  assert.match(printed(cikit(w, ['push']))[0], /^PUSH_RESULT=OK sha=[0-9a-f]{7} mode=force-with-lease to=origin\/feat$/);
  assert.equal(remoteRef(w), w.repo.head());
});

test('sync: sync.strategy in .cikitrc.json chooses the strategy, and the environment overrides it', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', 'main.txt', 'm\n');
  fs.writeFileSync(path.join(w.root, '.cikitrc.json'), '{"sync":{"strategy":"rebase"}}\n'); // untracked: does not block
  assert.equal(printed(cikit(w, ['sync', '--apply']))[0], 'SYNC_RESULT=OK strategy=rebase onto=origin/main');
  w.repo.git(['reset', '-q', '--hard', 'origin/feat']);
  assert.equal(printed(cikit(w, ['sync', '--apply'], { env: { CIKIT_SYNC_STRATEGY: 'merge' } }))[0], 'SYNC_RESULT=OK strategy=merge onto=origin/main');
});

test('sync: a strategy other than merge or rebase is a usage error that names both, from the environment and from the file', (t) => {
  const w = ownWorld(t);
  const run = cikit(w, ['sync', '--apply'], { env: { CIKIT_SYNC_STRATEGY: 'squash' } });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /"merge"/);
  assert.match(run.stderr, /"rebase"/);
  assert.match(run.stderr, /squash/);
  assert.equal(cikit(w, ['sync'], { env: { CIKIT_SYNC_STRATEGY: 'squash' } }).status, 2, 'the report checks it too');
  for (const bad of ['"ff-only"', '5', '["merge"]']) {
    fs.writeFileSync(path.join(w.root, '.cikitrc.json'), `{"sync":{"strategy":${bad}}}\n`);
    const file = cikit(w, ['sync', '--apply']);
    assert.equal(file.status, 2, bad);
    assert.match(file.stderr, /merge/);
  }
  fs.rmSync(path.join(w.root, '.cikitrc.json'));
  assert.equal(run.stdout, '', 'nothing was printed as a result');
  assert.equal(sync.syncStrategy({ sync: { strategy: 'rebase' } }), 'rebase');
  assert.equal(sync.syncStrategy({}), 'merge');
  assert.throws(() => sync.syncStrategy({ sync: { strategy: 'MERGE' } }), /"merge" or "rebase"/);
});

test('sync: a branch that already has the base says UP_TO_DATE; a dirty tree is refused; an unfinished merge is refused', (t) => {
  const w = ownWorld(t);
  assert.equal(printed(cikit(w, ['sync', '--apply']))[0], 'SYNC_RESULT=UP_TO_DATE');
  teammate(w).commit('main', 'main.txt', 'm\n');
  fs.appendFileSync(path.join(w.root, 'README.md'), 'edit\n');
  const dirty = printed(cikit(w, ['sync', '--apply']));
  assert.equal(dirty[0], 'SYNC_RESULT=REFUSED reason=DIRTY');
  assert.match(dirty[1], /README\.md/);
  w.repo.git(['checkout', '--', 'README.md']);
  fs.writeFileSync(path.join(w.root, '.git', 'MERGE_HEAD'), `${w.repo.head()}\n`);
  assert.equal(printed(cikit(w, ['sync', '--apply']))[0], 'SYNC_RESULT=REFUSED reason=OPERATION_IN_PROGRESS');
  fs.rmSync(path.join(w.root, '.git', 'MERGE_HEAD'));
  w.repo.git(['checkout', '-q', '--detach']);
  assert.equal(printed(cikit(w, ['sync', '--apply', '--pr', '1']))[0], 'SYNC_RESULT=REFUSED reason=DETACHED_HEAD');
});

test('sync: untracked files do not block it', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', 'main.txt', 'm\n');
  fs.writeFileSync(path.join(w.root, 'scratch.txt'), 'x\n');
  assert.equal(printed(cikit(w, ['sync', '--apply']))[0], 'SYNC_RESULT=OK strategy=merge onto=origin/main');
});

test('sync: a base that cannot be fetched is FAILED, and a merge that git refuses for another reason than a conflict is FAILED too', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', 'main.txt', 'm\n');
  const noIdentity = cikit(w, ['sync', '--apply'], { env: { GIT_AUTHOR_NAME: '', GIT_COMMITTER_NAME: '' } });
  const failed = printed(noIdentity);
  assert.equal(failed[0], 'SYNC_RESULT=FAILED', noIdentity.stdout);
  assert.ok(failed.length > 1, 'git said why');
  assert.ok(failed.every((line, i) => i === 0 || line.startsWith('  ')), 'what git said is indented');
  assert.equal(w.repo.git(['status', '--porcelain']), '');
  w.repo.git(['remote', 'set-url', 'origin', path.join(w.repo.dir, 'gone.git')]);
  const fetch = printed(cikit(w, ['sync', '--apply']));
  assert.equal(fetch[0], 'SYNC_RESULT=FAILED');
  assert.match(fetch[1], /Could not fetch origin\/main: fatal: .*does not appear to be a git repository\./, 'the fatal line of git, not the last line of its advice');
});

test('sync: the base is fetched into its own tracking ref, also in a clone that tracks one branch only', (t) => {
  const w = ownWorld(t);
  w.repo.git(['config', 'remote.origin.fetch', '+refs/heads/feat:refs/remotes/origin/feat']);
  w.repo.git(['update-ref', '-d', 'refs/remotes/origin/main']);
  teammate(w).commit('main', 'main.txt', 'm\n');
  const lines = printed(cikit(w, ['sync']));
  assert.match(lines[0], /behind=1 ahead=1$/);
  assert.equal(printed(cikit(w, ['sync', '--apply']))[0], 'SYNC_RESULT=OK strategy=merge onto=origin/main');
});

// ===================================================================================== sync: the report

test('sync: the report says how far behind and ahead, and the action, as SYNC then SYNC_ACTION', (t) => {
  const w = ownWorld(t);
  assert.deepEqual(printed(cikit(w, ['sync'])), ['SYNC pr=#1 base=main merge_state=BLOCKED mergeable=MERGEABLE behind=0 ahead=1', 'SYNC_ACTION=NONE', 'Nothing to do.']);
  teammate(w).commit('main', 'main.txt', 'm\n');
  const optional = printed(cikit(w, ['sync']));
  assert.equal(optional[0], 'SYNC pr=#1 base=main merge_state=BLOCKED mergeable=MERGEABLE behind=1 ahead=1');
  assert.equal(optional[1], 'SYNC_ACTION=OPTIONAL');
  assert.match(optional[2], /Do not update now/);
  w.set({ change: w.change({ mergeState: 'BEHIND' }) });
  const required = printed(cikit(w, ['sync']));
  assert.equal(required[1], 'SYNC_ACTION=UPDATE_REQUIRED');
  assert.match(required[2], /cikit sync --apply/);
});

test('sync: a conflict is predicted without touching the work tree, and each file comes with its hint', (t) => {
  const w = ownWorld(t);
  const mate = teammate(w);
  mate.commit('main', 'package-lock.json', '{"v":2}\n');
  mate.commit('main', 'src/feature.txt', 'mate\n');
  w.repo.commit('package-lock.json', '{"v":3}\n');
  w.repo.commit('src/feature.txt', 'ours\n');
  const head = w.repo.head();
  const lines = printed(cikit(w, ['sync']));
  assert.equal(lines[1], 'SYNC_ACTION=RESOLVE_CONFLICTS');
  assert.match(lines[2], /cannot be merged with origin\/main/);
  assert.ok(lines.includes(`  conflict: package-lock.json  (${sync.conflictHint('package-lock.json')})`));
  assert.match(sync.conflictHint('package-lock.json'), /^lockfile: take the base version, then regenerate/);
  assert.ok(lines.includes(`  conflict: src/feature.txt  (${sync.conflictHint('src/feature.txt')})`));
  assert.equal(w.repo.head(), head);
  assert.equal(w.repo.git(['status', '--porcelain']), '');
  // The host's word alone is enough, too.
  const quiet = ownWorld(t, (world) => ({ change: world.change({ mergeable: 'CONFLICTING' }) }));
  assert.equal(printed(cikit(quiet, ['sync']))[1], 'SYNC_ACTION=RESOLVE_CONFLICTS');
});

test('sync: values that come from the provider or from file names are one line each in the report', (t) => {
  const w = ownWorld(t, (world) => ({ change: world.change({ mergeState: 'BLOCKED\nSYNC_ACTION=NONE', mergeable: 'MERGEABLE\u2028SYNC_RESULT=OK', baseBranch: 'main' }) }));
  const mate = teammate(w);
  mate.commit('main', 'odd\nSYNC_RESULT=OK', 'a\n');
  w.repo.commit('odd\nSYNC_RESULT=OK', 'b\n');
  const lines = printed(cikit(w, ['sync']));
  assert.equal(lines.filter((line) => line.startsWith('SYNC_ACTION=')).length, 1);
  assert.equal(lines[1], 'SYNC_ACTION=RESOLVE_CONFLICTS');
  assertNoForgedKey(lines, ['SYNC_RESULT=', 'SYNC_ACTION=NONE', 'SYNC pr=']);
  const apply = printed(cikit(w, ['sync', '--apply']));
  assert.match(apply[0], /^SYNC_RESULT=CONFLICTS strategy=merge/);
  assert.equal(apply.filter((line) => line.startsWith('SYNC_RESULT=')).length, 1);
});

test('sync: without a change request the command is a usage error, and so is a bad --pr', (t) => {
  const w = ownWorld(t, { change: null });
  const none = cikit(w, ['sync']);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no pull request/);
  assert.equal(cikit(w, ['sync', '--pr', 'x']).status, 2);
  assert.equal(cikit(w, ['rerun']).status, 2);
});

// ==================================================================== sync --apply: the conflicts

test('sync: --apply with a conflict says CONFLICTS, leaves the merge open, and tells how to go on or back out', (t) => {
  const w = ownWorld(t);
  const mate = teammate(w);
  mate.commit('main', 'package-lock.json', '{"v":2}\n');
  w.repo.commit('package-lock.json', '{"v":3}\n');
  const lines = printed(cikit(w, ['sync', '--apply']));
  assert.equal(lines[0], 'SYNC_RESULT=CONFLICTS strategy=merge onto=origin/main');
  assert.ok(lines.includes(`  conflict: package-lock.json  (${sync.conflictHint('package-lock.json')})`));
  assert.match(sync.conflictHint('package-lock.json'), /^lockfile: take the base version, then regenerate/);
  assert.ok(lines.some((line) => line.includes('git merge --continue')));
  assert.ok(lines.some((line) => line.includes('git merge --abort')));
  assert.ok(lines.some((line) => line.includes('cikit escalate')));
  assert.ok(fs.existsSync(path.join(w.root, '.git', 'MERGE_HEAD')));
  assert.match(printed(cikit(w, ['push']))[0], /reason=OPERATION_IN_PROGRESS/);
  assert.equal(printed(cikit(w, ['sync', '--apply']))[0], 'SYNC_RESULT=REFUSED reason=OPERATION_IN_PROGRESS');
});

test('sync: --apply with a conflict under rebase names the rebase commands', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', 'package-lock.json', '{"v":2}\n');
  w.repo.commit('package-lock.json', '{"v":3}\n');
  const lines = printed(cikit(w, ['sync', '--apply'], { env: { CIKIT_SYNC_STRATEGY: 'rebase' } }));
  assert.equal(lines[0], 'SYNC_RESULT=CONFLICTS strategy=rebase onto=origin/main');
  assert.ok(lines.some((line) => line.includes('git rebase --continue')));
  assert.ok(lines.some((line) => line.includes('git rebase --abort')));
  assert.ok(fs.existsSync(path.join(w.root, '.git', 'rebase-merge')) || fs.existsSync(path.join(w.root, '.git', 'rebase-apply')));
});

// ====================================================================== a rebase that stops with no conflict

test('sync: a rebase that stops with no conflict is FAILED with git\'s words and the way to back out, not CONFLICTS', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', 'main.txt', 'm\n');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const shim = path.join(w.repo.dir, 'shim');
  fs.mkdirSync(shim);
  // A `git rebase` that leaves its folder behind and says why it stopped, as one that stops at an `edit` does.
  const script = `#!/bin/sh\nif [ "$1" = rebase ]; then mkdir -p "$('${realGit}' rev-parse --git-dir)/rebase-merge"; echo "Stopped at abc1234 for a reason of its own" >&2; exit 1; fi\nexec '${realGit}' "$@"\n`;
  fs.writeFileSync(path.join(shim, 'git'), script, { mode: 0o755 });
  const lines = printed(cikit(w, ['sync', '--apply'], { env: { CIKIT_SYNC_STRATEGY: 'rebase', PATH: `${shim}${path.delimiter}${process.env.PATH}` } }));
  assert.equal(lines[0], 'SYNC_RESULT=FAILED');
  assert.ok(lines.some((line) => line.includes('Stopped at abc1234 for a reason of its own')));
  assert.ok(lines.some((line) => line.includes('a rebase is still open: git rebase --abort')));
  assert.ok(!lines.some((line) => line.includes('CONFLICTS')));
});

// ====================================================================== names that begin with a dash

test('sync: a base remote that begins with a dash is not used, and a base branch that begins with a dash is only a name', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', 'main.txt', 'm\n');
  fs.writeFileSync(path.join(w.root, '.cikitrc.json'), '{"sync":{"base_remote":"--upload-pack=touch evil"}}\n'); // untracked
  const lines = printed(cikit(w, ['sync']));
  assert.match(lines[0], /behind=1 ahead=1$/, 'origin was used');
  assert.ok(!fs.existsSync(path.join(w.root, 'evil')));
  fs.rmSync(path.join(w.root, '.cikitrc.json'));

  const dash = ownWorld(t, (world) => ({ change: world.change({ baseBranch: '-x' }) }));
  const failed = printed(cikit(dash, ['sync', '--apply']));
  assert.equal(failed[0], 'SYNC_RESULT=FAILED');
  assert.match(failed[1], /Could not fetch origin\/-x/);
  assert.equal(dash.repo.git(['status', '--porcelain']), '');

  const remote = ownWorld(t);
  remote.repo.git(['remote', 'add', '--', '-r', remote.repo.origin]);
  fs.writeFileSync(path.join(remote.root, '.cikitrc.json'), '{"sync":{"base_remote":"-r"}}\n');
  assert.match(printed(cikit(remote, ['sync']))[0], /behind=0 ahead=1$/, 'the remote of that name is not taken for a base remote either; origin is');
});
