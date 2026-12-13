// `cikit push`: which commits a push adds (the base branch, the remote branch, merge commits), and what a push says
// when the provider cannot tell whether CI still runs. Real git repositories, the fake provider, bin/cikit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as sync from '../../lib/sync.mjs';
import fake from '../support/fake-provider.mjs';
import { cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { printed, remoteRef, teammate } from '../support/push-world.mjs';

useWorld();

/** guardedPush of the world, through the library. */
const pushed = (w, flags = {}, extra = {}) => sync.guardedPush({ root: w.root, cfg: w.cfg, provider: fake, flags, ...extra });

// ================================================================================== the note about CI

test('push: no change request for the branch is no failure: the push goes on with no note, and with --now nothing is asked', async (t) => {
  const w = ownWorld(t, { change: null });
  w.repo.commit('src/a.txt', 'a\n');
  const r = await pushed(w);
  assert.equal(r.result, 'OK');
  assert.equal(r.text.split('\n').length, 2, 'the result line and the Next line, no note');
  const broken = ownWorld(t, { change: { error: { kind: 'auth', message: 'bad token' } } });
  broken.repo.commit('src/a.txt', 'a\n');
  const now = await pushed(broken, { now: true });
  assert.equal(now.result, 'OK');
  assert.equal(now.text.split('\n').length, 2, '--now: CI is not looked at, so there is nothing to say about it');
});

test('push: when the provider cannot tell whether CI still runs, the push goes on and one Note line names the reason', async (t) => {
  const cases = [
    ['change() answers an error', { change: { error: { kind: 'auth', message: 'bad token\nPUSH_RESULT=REFUSED forged' } } }, /\(bad token PUSH_RESULT=REFUSED forged\)/],
    ['checks() answers an error', { checks: [{ ok: false, error: 'rate limited' }] }, /\(rate limited\)/],
    ['checks() throws', { checks: [{ throw: 'boom\u2028PUSH_RESULT=REFUSED' }] }, /failed in checks\(\): boom PUSH_RESULT=REFUSED\)/],
  ];
  for (const [name, scenario, reason] of cases) {
    const w = ownWorld(t, scenario);
    w.repo.commit('src/a.txt', 'a\n');
    const r = await pushed(w);
    assert.equal(r.result, 'OK', `${name}: ${r.text}`);
    const lines = r.text.split('\n');
    assert.equal(lines.length, 3, `${name}: ${r.text}`);
    assert.match(lines[0], /^PUSH_RESULT=OK /);
    assert.match(lines[1], /^Note: could not tell whether CI is still running \(/, name);
    assert.match(lines[1], reason, name);
    assert.match(lines[2], /^Next: /);
    assert.equal(remoteRef(w), w.repo.head(), `${name}: pushed`);
  }
  const w = ownWorld(t);
  w.repo.commit('src/a.txt', 'a\n');
  const thrower = { id: 'throws', change() { throw new Error('no network'); }, checks: fake.checks };
  const r = await pushed(w, {}, { provider: thrower });
  assert.equal(r.result, 'OK');
  assert.match(r.text.split('\n')[1], /^Note: .*provider throws failed in change\(\): no network/);
});

test('push: the note comes only with a push that goes out: a refusal says its own reason', async (t) => {
  const w = ownWorld(t, { checks: [{ ok: false, error: 'rate limited' }] });
  w.repo.commit('.github/workflows/ci.yml', 'on: push\n');
  const r = await pushed(w);
  assert.equal(r.reason, 'PROTECTED_PATHS');
  assert.doesNotMatch(r.text, /Note:/);
});

// =========================================================================== which commits a push adds

test('push: an amend that adds a protected change is refused: the amended commit is new, and its whole change is looked at', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  assert.equal((await pushed(w)).result, 'OK');
  fs.mkdirSync(path.join(w.root, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(w.root, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  w.repo.git(['add', '--all']);
  w.repo.git(['commit', '-q', '--amend', '--no-edit']);
  const before = remoteRef(w);
  const refused = await pushed(w);
  assert.equal(refused.reason, 'PROTECTED_PATHS');
  assert.match(refused.text, /\.github\/workflows\/ci\.yml/);
  assert.equal(remoteRef(w), before, 'nothing went out');
  const allowed = await pushed(w, { allow_protected: true });
  assert.match(allowed.text.split('\n')[0], /mode=force-with-lease/);
});

test('push: an amend that adds a weakened test is refused', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.test.ts', "it('x', () => {});\n");
  assert.equal((await pushed(w)).result, 'OK');
  fs.writeFileSync(path.join(w.root, 'src', 'more.test.ts'), "it.skip('x', () => {});\n");
  w.repo.git(['commit', '-q', '--all', '--amend', '--no-edit']);
  assert.equal((await pushed(w)).reason, 'WEAKENS_CHECKS');
});

test('push: the first push of a branch is looked at too: a weakened test, then a protected file, are refused and nothing goes out', async (t) => {
  const w = ownWorld(t);
  w.repo.git(['switch', '-q', '--create', 'fresh']);
  w.repo.commit('a.test.ts', "it.skip('x', () => {});\n");
  w.repo.commit('.github/workflows/ci.yml', 'on: push\n');
  assert.equal((await pushed(w)).reason, 'PROTECTED_PATHS', 'the protected file comes first');
  assert.equal((await pushed(w, { allow_protected: true })).reason, 'WEAKENS_CHECKS');
  assert.equal(w.repo.git(['ls-remote', '--heads', 'origin', 'fresh']), '', 'the remote has no such branch');
  assert.equal((await pushed(w, { allow_protected: true, allow_weakening: true })).result, 'OK');
  assert.equal(remoteRef(w, 'fresh'), w.repo.head());
});

test('push: what a sync merged in from the base is not the push\'s own: a protected, weakened change of the base does not refuse it', (t) => {
  const w = ownWorld(t);
  teammate(w).commit('main', '.github/workflows/ci.yml', 'continue-on-error: true\n');
  assert.equal(printed(cikit(w, ['sync', '--apply']))[0], 'SYNC_RESULT=OK strategy=merge onto=origin/main');
  const lines = printed(cikit(w, ['push']));
  assert.match(lines[0], /^PUSH_RESULT=OK sha=[0-9a-f]{7} mode=fast-forward to=origin\/feat$/);
  assert.equal(remoteRef(w), w.repo.head());
});

test('push: after a rebase onto a base that changed a protected file the push is not refused for that, and an own protected change is looked at again', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('.github/workflows/own.yml', 'on: push\n');
  assert.equal((await pushed(w, { allow_protected: true })).result, 'OK');
  teammate(w).commit('main', '.github/workflows/base.yml', 'on: push\n');
  assert.equal(printed(cikit(w, ['sync', '--apply'], { env: { CIKIT_SYNC_STRATEGY: 'rebase' } }))[0], 'SYNC_RESULT=OK strategy=rebase onto=origin/main');
  const refused = await pushed(w);
  assert.equal(refused.reason, 'PROTECTED_PATHS', 'the rewritten commit is new, so the change that was allowed before is checked again');
  assert.match(refused.text, /own\.yml/);
  assert.doesNotMatch(refused.text, /base\.yml/, 'the base\'s own change is left out');
  const again = await pushed(w, { allow_protected: true });
  assert.match(again.text.split('\n')[0], /mode=force-with-lease/);
});

test('push: the base is the one of the change request, and without it origin/HEAD; with neither, a first push is FAILED and says what to do', async (t) => {
  const w = ownWorld(t, { change: null });
  w.repo.git(['switch', '-q', '--create', 'fresh']);
  w.repo.commit('x.txt', 'x\n');
  const failed = await pushed(w);
  assert.equal(failed.result, 'FAILED');
  assert.equal(failed.text.split('\n')[0], 'PUSH_RESULT=FAILED');
  assert.match(failed.text, /git remote set-head origin --auto/);
  assert.equal(w.repo.git(['ls-remote', '--heads', 'origin', 'fresh']), '');
  w.repo.git(['remote', 'set-head', 'origin', 'main']);
  assert.equal((await pushed(w)).result, 'OK', 'origin/HEAD is the base');
  // The base of a change request that names a branch this clone does not have is not used either.
  const other = ownWorld(t, (world) => ({ change: world.change({ baseBranch: 'no-such-branch' }) }));
  other.repo.git(['switch', '-q', '--create', 'fresh']);
  other.repo.commit('x.txt', 'x\n');
  assert.equal((await pushed(other)).result, 'FAILED');
});

test('push: a branch the remote has needs no base: the commits of the remote branch bound the range', async (t) => {
  const w = ownWorld(t, { change: null });
  w.repo.commit('src/more.txt', 'more\n');
  assert.equal((await pushed(w)).result, 'OK', 'no base known, the remote branch is there');
  w.repo.commit('.github/workflows/ci.yml', 'on: push\n');
  assert.equal((await pushed(w)).reason, 'PROTECTED_PATHS', 'and only what is new is looked at');
});
