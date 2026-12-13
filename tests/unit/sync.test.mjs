// The work-tree helpers of lib/sync.mjs: localStatus and worktreeSnapshot, on real git repositories.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { localStatus, worktreeSnapshot } from '../../lib/sync.mjs';
import { copyRepo, useWorld } from '../support/next-world.mjs';

useWorld();

// ------------------------------------------------- the work-tree helpers of lib/sync.mjs

test('localStatus: a clean clone reports the branch and the head', (t) => {
  const repo = copyRepo(t);
  const ls = localStatus(repo.work);
  assert.equal(ls.branch, 'feat');
  assert.equal(ls.head, repo.head());
  assert.equal(ls.detached, false);
  assert.equal(ls.dirty, false);
  assert.deepEqual(ls.dirtyFiles, []);
  assert.deepEqual(ls.trackedDirtyFiles, []);
  assert.equal(ls.preexisting, 0);
  assert.equal(ls.midOp, null);
});

test('localStatus: without a baseline only modified tracked files count; untracked files do not', (t) => {
  const repo = copyRepo(t);
  fs.appendFileSync(path.join(repo.work, 'README.md'), 'edit\n');
  fs.writeFileSync(path.join(repo.work, 'notes.txt'), 'scratch\n');
  const ls = localStatus(repo.work);
  assert.equal(ls.dirty, true);
  assert.deepEqual(ls.dirtyFiles, ['README.md']);
  assert.deepEqual(ls.trackedDirtyFiles, ['README.md']);
  assert.equal(ls.preexisting, 0);
});

test('localStatus: with a baseline only what changed since counts, and the rest is "preexisting"', (t) => {
  const repo = copyRepo(t);
  fs.appendFileSync(path.join(repo.work, 'README.md'), 'edit\n');
  fs.writeFileSync(path.join(repo.work, 'notes.txt'), 'scratch\n');
  const baseline = Object.fromEntries(Object.entries(worktreeSnapshot(repo.work)).map(([file, entry]) => [file, entry.fp]));
  const quiet = localStatus(repo.work, { baseline });
  assert.equal(quiet.dirty, false);
  assert.equal(quiet.preexisting, 2);
  assert.deepEqual(quiet.trackedDirtyFiles, ['README.md'], 'tracked files are listed whatever the baseline says');

  fs.appendFileSync(path.join(repo.work, 'README.md'), 'again\n');
  fs.writeFileSync(path.join(repo.work, 'new.txt'), 'n\n');
  const busy = localStatus(repo.work, { baseline });
  assert.deepEqual(busy.dirtyFiles.sort(), ['README.md', 'new.txt']);
  assert.equal(busy.preexisting, 1);
});

test('localStatus: a detached HEAD, and a merge or rebase in progress', (t) => {
  const repo = copyRepo(t);
  repo.git(['checkout', '-q', '--detach']);
  const ls = localStatus(repo.work);
  assert.equal(ls.branch, 'HEAD');
  assert.equal(ls.detached, true);
  assert.equal(ls.head, repo.head());
  fs.writeFileSync(path.join(repo.work, '.git', 'MERGE_HEAD'), `${repo.head()}\n`);
  assert.equal(localStatus(repo.work).midOp, 'MERGE_HEAD');
  fs.rmSync(path.join(repo.work, '.git', 'MERGE_HEAD'));
  fs.mkdirSync(path.join(repo.work, '.git', 'rebase-merge'));
  assert.equal(localStatus(repo.work).midOp, 'rebase-merge');
});

test('localStatus: a folder that is no repository gives empty values and no exception', (t) => {
  const dir = copyRepo(t).dir;
  const ls = localStatus(dir);
  assert.equal(ls.head, '');
  assert.equal(ls.dirty, false);
  assert.deepEqual(worktreeSnapshot(dir), {});
});

test('worktreeSnapshot: lists changed and untracked files with a fingerprint of their content', (t) => {
  const repo = copyRepo(t);
  assert.deepEqual(worktreeSnapshot(repo.work), {});
  fs.appendFileSync(path.join(repo.work, 'README.md'), 'edit\n');
  fs.writeFileSync(path.join(repo.work, 'a.txt'), 'same\n');
  fs.writeFileSync(path.join(repo.work, 'b.txt'), 'same\n');
  const snap = worktreeSnapshot(repo.work);
  assert.deepEqual(Object.keys(snap).sort(), ['README.md', 'a.txt', 'b.txt']);
  assert.equal(snap['README.md'].untracked, false);
  assert.equal(snap['a.txt'].untracked, true);
  assert.equal(snap['a.txt'].fp, snap['b.txt'].fp, 'the same content, the same fingerprint');
  assert.match(snap['a.txt'].fp, /^[0-9a-f]{40}$/);
  fs.appendFileSync(path.join(repo.work, 'a.txt'), 'more\n');
  assert.notEqual(worktreeSnapshot(repo.work)['a.txt'].fp, snap['a.txt'].fp);
});

test('worktreeSnapshot: a deleted file, an untracked folder and a staged new file', (t) => {
  const repo = copyRepo(t);
  fs.rmSync(path.join(repo.work, 'README.md'));
  fs.mkdirSync(path.join(repo.work, 'scratch'));
  fs.writeFileSync(path.join(repo.work, 'scratch', 'x.txt'), 'x\n');
  fs.writeFileSync(path.join(repo.work, 'staged.txt'), 's\n');
  repo.git(['add', 'staged.txt']);
  const snap = worktreeSnapshot(repo.work);
  assert.equal(snap['README.md'].fp, 'deleted');
  assert.equal(snap['README.md'].untracked, false);
  assert.equal(snap['scratch/'].fp, 'dir');
  assert.equal(snap['scratch/'].untracked, true);
  assert.equal(snap['staged.txt'].untracked, false);
});

test('worktreeSnapshot: names with spaces, accents and a rename are plain, unquoted paths', (t) => {
  const repo = copyRepo(t);
  fs.writeFileSync(path.join(repo.work, 'my notes é.txt'), 'n\n');
  repo.git(['mv', 'README.md', 'read me.md']);
  const snap = worktreeSnapshot(repo.work);
  assert.deepEqual(Object.keys(snap).sort(), ['my notes é.txt', 'read me.md']);
  assert.match(snap['my notes é.txt'].fp, /^[0-9a-f]{40}$/);
  assert.equal(snap['read me.md'].untracked, false);
});

test('worktreeSnapshot: a dangling link does not spoil the fingerprints of the others', (t) => {
  const repo = copyRepo(t);
  fs.symlinkSync('nowhere', path.join(repo.work, 'dangling'));
  fs.writeFileSync(path.join(repo.work, 'real.txt'), 'r\n');
  const snap = worktreeSnapshot(repo.work);
  assert.match(snap['real.txt'].fp, /^[0-9a-f]{40}$/);
  assert.equal(snap.dangling.fp, 'link:nowhere');
});

test('worktreeSnapshot: past 400 files the rest are fingerprinted by size', (t) => {
  const repo = copyRepo(t);
  fs.mkdirSync(path.join(repo.work, 'many'));
  for (let i = 0; i < 403; i += 1) fs.writeFileSync(path.join(repo.work, 'many', `f${String(i).padStart(3, '0')}.txt`), `${i}\n`);
  // Git collapses the untracked folder; stage everything so that every file is listed.
  repo.git(['add', '--all']);
  const fps = Object.values(worktreeSnapshot(repo.work)).map((entry) => entry.fp);
  assert.equal(fps.length, 403);
  assert.equal(fps.filter((fp) => /^[0-9a-f]{40}$/.test(fp)).length, 400);
  assert.equal(fps.filter((fp) => /^size:\d+$/.test(fp)).length, 3);
});
