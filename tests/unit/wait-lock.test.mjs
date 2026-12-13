// `cikit wait`, the lock: one waiter for each commit. A waiter on the same commit is ALREADY_WAITING, one on another commit is
// replaced, a lock of a dead process or one that is too old is taken over, a lock that cannot be settled is busy, and the
// lock is released at the end of every wait. Real git repository, the fake provider, clocks in tenths of a second.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readLock, writeLock } from '../../lib/state.mjs';
import { chk, ownWorld, useWorld } from '../support/next-world.mjs';
import { OLD, deadPid, lockPath, waited } from '../support/wait-world.mjs';

useWorld();

const remoteHead = (w) => w.repo.git(['rev-parse', 'refs/heads/feat'], { cwd: w.repo.origin });
const old = (name, bucket, extra = {}) => chk(name, bucket, { completedAt: OLD, ...extra });
const linesOf = (r) => r.text.split('\n');

/** A change as a provider gives it. */
const CHANGE = { number: 1, url: 'https://example.test/change/1', state: 'OPEN', draft: false, headSha: 'a'.repeat(40), headBranch: 'feat', baseBranch: 'main', mergeable: 'MERGEABLE', mergeState: 'BLOCKED', reviewDecision: null };
/** A provider of its own: one change, and whatever `checks` answers. */
const stub = (checks, members = {}) => ({ id: 'stub', change: () => ({ ...CHANGE }), checks, ...members });

// ==================================================================================================== the lock

test('the lock: during the wait it names this process, the commit, the change and the kind; after it, it is gone', async (t) => {
  const w = ownWorld(t);
  let held = null;
  const provider = stub(() => {
    held = readLock(w.root);
    return { ok: true, all: [old('build', 'pass')], required: [] };
  });
  await waited(w, { provider, kind: 'loop' });
  assert.equal(held.pid, process.pid);
  assert.equal(held.sha, CHANGE.headSha);
  assert.equal(held.pr, 1);
  assert.equal(held.kind, 'loop');
  assert.equal(readLock(w.root), null);
});

test('ALREADY_WAITING: a live process that waits on the same commit; nothing is read, and its lock stays', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  const sha = remoteHead(w);
  writeLock(w.root, { pid: process.ppid, sha, pr: 1, kind: 'wait' });
  const r = await waited(w);
  assert.equal(r.verdict, 'ALREADY_WAITING');
  assert.match(linesOf(r)[0], /^CI_VERDICT=ALREADY_WAITING pr=#1 sha=[0-9a-f]{7} waited=\d+s$/);
  assert.ok(linesOf(r)[1].includes(`pid ${process.ppid}`), 'the message names the other process');
  assert.ok(linesOf(r)[1].includes('wait'));
  assert.equal(w.calls('checks').length, 0);
  assert.equal(readLock(w.root).pid, process.ppid, 'the lock is the other one\'s still');
  assert.deepEqual(w.state().history, []);
  assert.ok(!fs.existsSync(path.join(w.root, '.cikit', 'logs', sha.slice(0, 7), 'summary.txt')), 'the other waiter\'s summary is not touched');
});

test('the lock: a waiter on another commit is replaced; this wait holds the lock and the other\'s record is gone after it', async (t) => {
  const w = ownWorld(t);
  writeLock(w.root, { pid: process.ppid, sha: 'f'.repeat(40), pr: 1, kind: 'wait' });
  let held = null;
  const provider = stub(() => {
    held = readLock(w.root);
    return { ok: true, all: [old('build', 'pass')], required: [] };
  });
  assert.equal((await waited(w, { provider })).verdict, 'GREEN');
  assert.equal(held.pid, process.pid);
  assert.equal(held.sha, CHANGE.headSha);
  assert.equal(readLock(w.root), null);
});

test('the lock: a lock of a process that is gone, or older than the longest wait, is replaced', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass')]] });
  const sha = remoteHead(w);
  writeLock(w.root, { pid: deadPid(), sha, pr: 1, kind: 'wait' });
  assert.equal((await waited(w)).verdict, 'GREEN');
  const longAgo = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  writeLock(w.root, { pid: process.ppid, sha, pr: 1, kind: 'wait', at: longAgo });
  assert.equal((await waited(w, { timeoutMs: 5000 })).verdict, 'GREEN');
});

test('the lock: a waiter never blocks itself; a lock whose holder is this very process is taken over', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass')]] });
  writeLock(w.root, { sha: remoteHead(w), pr: 1, kind: 'wait' });
  assert.equal((await waited(w)).verdict, 'GREEN');
});

test('the lock: one that cannot be settled (a takeover in progress) is retried, then ERROR says it is busy; nothing crashes', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass')]] });
  writeLock(w.root, { pid: deadPid(), sha: remoteHead(w), pr: 1, kind: 'wait' });
  const guard = `${lockPath(w)}.takeover`;
  fs.writeFileSync(guard, 'another process');
  let tries = 0;
  const r = await waited(w, { pause: async () => { tries += 1; } });
  fs.rmSync(guard, { force: true });
  assert.equal(r.verdict, 'ERROR');
  assert.match(r.text, /the wait lock is busy/);
  assert.ok(tries >= 1, 'it tried again before it gave up');
  assert.equal(w.calls('checks').length, 0);
});

test('the lock: the wait listens for the signals that end it before it takes the lock, and stops listening after, whatever the end', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass')]] });
  const signals = ['SIGINT', 'SIGHUP', 'SIGTERM'];
  const listening = () => signals.map((signal) => process.listenerCount(signal));
  const before = listening();
  // A takeover in progress keeps the lock from being taken at the first try; the pause between two tries is a moment before the lock is taken.
  writeLock(w.root, { pid: deadPid(), sha: remoteHead(w), pr: 1, kind: 'wait' });
  const guard = `${lockPath(w)}.takeover`;
  fs.writeFileSync(guard, 'another process');
  let during = null;
  const r = await waited(w, {
    pause: async () => {
      during ??= listening();
      fs.rmSync(guard, { force: true });
    },
  });
  assert.equal(r.verdict, 'GREEN', r.text);
  assert.deepEqual(during, before.map((count) => count + 1), 'a handler for each signal was in place before the lock was taken');
  assert.deepEqual(listening(), before, 'none is left after the wait');
  // A wait that never gets the lock stops listening too.
  writeLock(w.root, { pid: deadPid(), sha: remoteHead(w), pr: 1, kind: 'wait' });
  fs.writeFileSync(guard, 'another process');
  const busy = await waited(w, { pause: async () => {} });
  fs.rmSync(guard, { force: true });
  assert.equal(busy.verdict, 'ERROR');
  assert.deepEqual(listening(), before);
});

test('the lock: a folder that cannot be written is ERROR with the reason, not a crash', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass')]] });
  fs.writeFileSync(path.join(w.root, '.cikit'), 'in the way');
  const r = await waited(w);
  assert.equal(r.verdict, 'ERROR');
  assert.match(linesOf(r)[1], /^cannot take the wait lock: /);
  assert.equal(w.calls('checks').length, 0);
});

test('the lock is released when the wait ends in any verdict, and after a provider that throws', async (t) => {
  const w = ownWorld(t);
  for (const provider of [
    stub(() => ({ ok: true, all: [chk('build', 'fail')], required: [] })),
    stub(() => ({ ok: true, all: [old('build', 'cancel')], required: [] })),
    stub(() => ({ ok: true, all: [chk('build', 'pending')], required: [] })),
    stub(() => { throw new Error('x'); }),
    stub(() => ({ ok: true, all: [null] })),
  ]) {
    await waited(w, { provider, timeoutMs: 120 });
    assert.ok(!fs.existsSync(lockPath(w)), 'the lock is gone');
  }
});
