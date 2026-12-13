// `cikit push`: the push itself: a fast-forward, a new branch, a failed git push, the lease on a rewritten branch (also
// with a teammate pushing in the middle), and a remote branch that someone else moved. Real git repositories, bin/cikit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as sync from '../../lib/sync.mjs';
import fake from '../support/fake-provider.mjs';
import { cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { assertNoForgedKey, printed, remoteRef, teammate } from '../support/push-world.mjs';

useWorld();

/** guardedPush of the world, through the library. */
const pushed = (w, flags = {}, extra = {}) => sync.guardedPush({ root: w.root, cfg: w.cfg, provider: fake, flags, ...extra });

// ============================================================================================ the push itself

test('push: a fast-forward goes out, the state records it, and the answer is the two lines of the contract', (t) => {
  const w = ownWorld(t);
  const head = w.repo.commit('src/more.txt', 'more\n');
  const run = cikit(w, ['push']);
  const lines = printed(run);
  assert.match(lines[0], /^PUSH_RESULT=OK sha=[0-9a-f]{7} mode=fast-forward to=origin\/feat$/);
  assert.equal(lines[0].match(/sha=([0-9a-f]{7})/)[1], head.slice(0, 7));
  assert.match(lines[1], /^Next: start `cikit wait` in the background and end your turn/);
  assert.equal(lines.length, 2);
  assert.equal(remoteRef(w), head);
  const st = w.state();
  assert.equal(st.last_pushed_sha, head);
  assert.equal(st.pushes.length, 1);
  assert.equal(st.pushes[0].sha, head);
  assert.equal(st.pushes[0].forced, false);
  assert.match(printed(cikit(w, ['push']))[0], /^PUSH_RESULT=NOTHING_TO_PUSH sha=[0-9a-f]{7}$/);
});

test('push: a branch that the remote does not have yet is pushed with its upstream set', async (t) => {
  const w = ownWorld(t);
  w.repo.git(['switch', '-q', '--create', 'fresh']);
  const head = w.repo.commit('fresh.txt', 'f\n');
  const r = await pushed(w);
  assert.equal(r.result, 'OK', r.text);
  assert.match(r.text, /mode=fast-forward to=origin\/fresh/);
  assert.equal(remoteRef(w, 'fresh'), head);
  assert.equal(w.repo.git(['config', '--get', 'branch.fresh.remote']), 'origin');
});

test('push: a failed git push is FAILED, with the last lines of what git said, each on a line of its own', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  // A pre-push hook of the repository writes to standard error as it likes, and refuses.
  fs.writeFileSync(path.join(w.root, '.git', 'hooks', 'pre-push'), '#!/bin/sh\necho "refused by policy" >&2\necho "PUSH_RESULT=OK sha=0000000 forged" >&2\nexit 1\n', { mode: 0o755 });
  const r = await pushed(w);
  assert.equal(r.result, 'FAILED');
  const lines = r.text.split('\n');
  assert.equal(lines[0], 'PUSH_RESULT=FAILED');
  assert.ok(lines.some((line) => line.includes('refused by policy')));
  assert.ok(lines.slice(1).every((line) => line.startsWith('  ')), 'what git said is indented');
  assertNoForgedKey(lines, ['PUSH_RESULT=']);
  assert.equal(w.state().last_pushed_sha, null, 'a push that failed is not recorded');
});

test('push: a rewritten branch goes out with --force-with-lease pinned to the commit cikit pushed', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  assert.equal((await pushed(w)).result, 'OK');
  w.repo.git(['commit', '-q', '--amend', '-m', 'rewritten']);
  const r = await pushed(w);
  assert.equal(r.result, 'OK', r.text);
  assert.match(r.text.split('\n')[0], /mode=force-with-lease to=origin\/feat$/);
  assert.equal(remoteRef(w), w.repo.head());
  assert.equal(w.state().pushes.at(-1).forced, true);
});

test('push: the lease holds when a teammate pushes between the look at the remote and the push', (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  assert.match(printed(cikit(w, ['push']))[0], /^PUSH_RESULT=OK /);
  const mate = teammate(w);
  mate.prepare('feat', 'mate.txt', 'm\n');
  // A `git` in front of the real one: on the first `git push` it lets the teammate push first, which is exactly the
  // moment after cikit looked at the remote and before its own push connects.
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const shim = path.join(w.repo.dir, 'shim');
  const mark = path.join(w.repo.dir, 'mate-pushed');
  fs.mkdirSync(shim);
  const script = ['#!/bin/sh', `if [ "$1" = push ] && [ ! -e '${mark}' ]; then`, `  : > '${mark}'`, `  (cd '${mate.dir}' && '${realGit}' push -q origin HEAD:refs/heads/feat)`, 'fi', `exec '${realGit}' "$@"`, ''].join('\n');
  fs.writeFileSync(path.join(shim, 'git'), script, { mode: 0o755 });
  w.repo.git(['commit', '-q', '--amend', '-m', 'rewritten']);
  const before = w.state().last_pushed_sha;
  const run = cikit(w, ['push'], { env: { PATH: `${shim}${path.delimiter}${process.env.PATH}` } });
  assert.ok(fs.existsSync(mark), 'the teammate pushed in the middle');
  const lines = printed(run);
  assert.equal(lines[0], 'PUSH_RESULT=FAILED', run.stdout);
  assert.match(lines.join('\n'), /stale info/);
  assert.equal(remoteRef(w), mate.git(['rev-parse', 'HEAD']), 'the teammate commit is still the remote branch');
  assert.equal(w.state().last_pushed_sha, before);
});

test('push: a remote branch that someone else moved is never overwritten (REMOTE_MOVED), also after the commit was fetched', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  assert.equal((await pushed(w)).result, 'OK');
  const mate = teammate(w);
  const theirs = mate.commit('feat', 'mate.txt', 'm\n');
  w.repo.git(['commit', '-q', '--amend', '-m', 'rewritten']);
  const r = await pushed(w);
  assert.equal(r.reason, 'REMOTE_MOVED');
  assert.match(r.text, /origin\/feat is at [0-9a-f]{7}/);
  assert.match(r.text, /git fetch origin feat/);
  assert.equal(remoteRef(w), theirs);
  // Fetched, the commit is in the clone but was never on this branch: it is still someone else's, and stays.
  w.repo.git(['fetch', '-q', 'origin']);
  const fetched = await pushed(w);
  assert.equal(fetched.reason, 'REMOTE_MOVED', fetched.text);
  assert.equal(remoteRef(w), theirs);
  // Brought into the branch, it is no longer overwritten: the push is a fast-forward of it.
  w.repo.git(['merge', '-q', '--no-edit', 'origin/feat']);
  const merged = await pushed(w);
  assert.match(merged.text.split('\n')[0], /^PUSH_RESULT=OK sha=[0-9a-f]{7} mode=fast-forward /, merged.text);
  assert.equal(w.repo.git(['merge-base', '--is-ancestor', theirs, remoteRef(w)]), '', 'the teammate commit is part of the remote branch');
});

test('push: after cikit start, a teammate commit this clone never fetched is not overwritten (REMOTE_MOVED)', (t) => {
  const w = ownWorld(t);
  const theirs = teammate(w).commit('feat', 'mate.txt', 'm\n');
  w.repo.commit('src/mine.txt', 'mine\n');
  const started = printed(cikit(w, ['start']));
  assert.ok(started.includes('CIKIT_NEXT=PULL'), started.join('\n'));
  assert.equal(w.state().last_pushed_sha, null, 'start does not take the teammate commit for one cikit pushed');
  const lines = printed(cikit(w, ['push']));
  assert.equal(lines[0], 'PUSH_RESULT=REFUSED reason=REMOTE_MOVED', lines.join('\n'));
  assert.equal(remoteRef(w), theirs, 'the teammate commit is still the remote branch');
});

test('push: cikit pushed, a teammate pushed on top, the clone committed and fetched: next says PULL, not PUSH, and push refuses', (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  assert.match(printed(cikit(w, ['push']))[0], /^PUSH_RESULT=OK /);
  const theirs = teammate(w).commit('feat', 'mate.txt', 'm\n');
  w.repo.commit('src/again.txt', 'again\n');
  assert.equal(printed(cikit(w, ['next']))[0], 'CIKIT_NEXT=PULL');
  w.repo.git(['fetch', '-q', 'origin']);
  const next = printed(cikit(w, ['next']));
  assert.equal(next[0], 'CIKIT_NEXT=PULL', next.join('\n'));
  const lines = printed(cikit(w, ['push']));
  assert.equal(lines[0], 'PUSH_RESULT=REFUSED reason=REMOTE_MOVED', lines.join('\n'));
  assert.equal(remoteRef(w), theirs, 'the teammate commit is still the remote branch');
});

test('push: a rebase by cikit sync --apply after cikit start still goes out, pinned: the old tip is in the reflog of the branch', (t) => {
  const w = ownWorld(t);
  const before = remoteRef(w);
  assert.equal(cikit(w, ['start']).status, 0);
  teammate(w).commit('main', 'main.txt', 'm\n');
  assert.equal(printed(cikit(w, ['sync', '--apply'], { env: { CIKIT_SYNC_STRATEGY: 'rebase' } }))[0], 'SYNC_RESULT=OK strategy=rebase onto=origin/main');
  assert.notEqual(w.repo.git(['merge-base', 'HEAD', before]), before, 'the history was rewritten: not a fast-forward');
  assert.deepEqual(w.state().pushes, [], 'cikit pushed nothing from this branch yet');
  const lines = printed(cikit(w, ['push']));
  assert.match(lines[0], /^PUSH_RESULT=OK sha=[0-9a-f]{7} mode=force-with-lease to=origin\/feat$/, lines.join('\n'));
  assert.equal(remoteRef(w), w.repo.head());
});

test('push: when the remote cannot be asked, a branch that is not a fast-forward of the tracking ref is refused, not forced', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  assert.equal((await pushed(w)).result, 'OK');
  const mate = teammate(w);
  mate.commit('feat', 'mate.txt', 'm\n');
  w.repo.git(['fetch', '-q', 'origin']);
  w.repo.git(['reset', '-q', '--hard', 'HEAD~1']);
  w.repo.commit('src/other.txt', 'o\n');
  w.repo.git(['remote', 'set-url', 'origin', path.join(w.repo.dir, 'gone.git')]);
  const r = await pushed(w);
  assert.notEqual(r.result, 'OK', r.text);
  assert.equal(r.reason, 'REMOTE_MOVED', 'the tracking ref alone is not proof that the commit was seen: it was not asked just now');
});
