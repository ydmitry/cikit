// `cikit wait`, the library side: lib/wait.mjs waitCI and renderWait. The loop and the nine verdicts, when each one comes,
// the history and summary.txt, the head of the change request, and a provider that misbehaves (Review Focus 1). The failures
// are in wait-failures.test.mjs, the lock in wait-lock.test.mjs. Every test runs the real code against a real git repository
// and the fake provider, with clocks in tenths of a second.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadState, saveState } from '../../lib/state.mjs';
import { renderWait, slowedPoll, waitCI } from '../../lib/wait.mjs';
import fake from '../support/fake-provider.mjs';
import { chk, ownWorld, useWorld } from '../support/next-world.mjs';
import { OLD, lockPath, quick, waited } from '../support/wait-world.mjs';

useWorld();

const summaryOf = (w, sha) => path.join(w.root, '.cikit', 'logs', sha.slice(0, 7), 'summary.txt');
const remoteHead = (w) => w.repo.git(['rev-parse', 'refs/heads/feat'], { cwd: w.repo.origin });
const old = (name, bucket, extra = {}) => chk(name, bucket, { completedAt: OLD, ...extra });
const linesOf = (r) => r.text.split('\n');

/** A change as a provider gives it. */
const CHANGE = { number: 1, url: 'https://example.test/change/1', state: 'OPEN', draft: false, headSha: 'a'.repeat(40), headBranch: 'feat', baseBranch: 'main', mergeable: 'MERGEABLE', mergeState: 'BLOCKED', reviewDecision: null };
/** A provider of its own: one change, and whatever `checks` answers. */
const stub = (checks, members = {}) => ({ id: 'stub', change: () => ({ ...CHANGE }), checks, ...members });

// ==================================================================================== GREEN, and when it comes

test('GREEN: pending checks turn green; the first line is the contract, the verdict and the summary are kept, the lock is gone', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')], [old('build', 'pass'), old('lint', 'pass')]] });
  const r = await waited(w);
  assert.equal(r.verdict, 'GREEN');
  assert.match(linesOf(r)[0], /^CI_VERDICT=GREEN pr=#1 sha=[0-9a-f]{7} waited=\d+s checks: 0 failed, 0 pending, 2 passed \(all checks\)$/);
  assert.equal(r.sha, remoteHead(w));
  assert.equal(r.pr, 1);

  const entry = loadState(w.root).history.at(-1);
  assert.deepEqual({ sha: entry.sha, verdict: entry.verdict, signatures: entry.signatures, failed: entry.failed }, { sha: remoteHead(w), verdict: 'GREEN', signatures: [], failed: [] });
  assert.equal(loadState(w.root).pr, 1);
  assert.equal(fs.readFileSync(summaryOf(w, r.sha), 'utf8'), `${r.text}\n`);
  assert.ok(!fs.existsSync(lockPath(w)), 'the lock is released');
});

test('GREEN: a verdict resets the count of timeouts in a row', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass')]] });
  w.patchState({ timeouts: 1 });
  assert.equal((await waited(w)).verdict, 'GREEN');
  assert.equal(w.state().timeouts, 0);
});

test('GREEN: a lone fast check that finished just now is not green until the same picture is seen twice', async (t) => {
  const now = new Date().toISOString();
  const w = ownWorld(t, { checks: [[chk('labeler', 'pass', { completedAt: now })]] });
  const r = await waited(w);
  assert.equal(r.verdict, 'GREEN');
  assert.ok(w.calls('checks').length >= 2, `${w.calls('checks').length} snapshots read`);
});

test('GREEN: the slow workflows that register after a fast one are not missed', async (t) => {
  const now = new Date().toISOString();
  const labeler = chk('labeler', 'pass', { completedAt: now });
  const w = ownWorld(t, { checks: [[labeler], [labeler, chk('build', 'pending')], [labeler, chk('build', 'fail')]], logs: { build: 'Error: it broke' } });
  const r = await waited(w);
  assert.equal(r.verdict, 'RED', 'the picture of the first look was not taken for final');
});

test('GREEN: checks that all finished long ago are final at the first look', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass')]] });
  const r = await waited(w);
  assert.equal(r.verdict, 'GREEN');
  assert.equal(w.calls('checks').length, 1);
});

test('GREEN: skipped checks count as skipped, and a header names them', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass'), old('docs', 'skipping')]] });
  const r = await waited(w);
  assert.equal(r.verdict, 'GREEN');
  assert.match(linesOf(r)[0], /checks: 0 failed, 0 pending, 1 passed, 1 skipped \(all checks\)$/);
});

test('scope: with required checks an optional failure does not gate, and is named; the scope all makes it gate', async (t) => {
  const w = ownWorld(t, { required: ['build'], checks: [[old('build', 'pass'), old('codecov/patch', 'fail')]], logs: { 'codecov/patch': 'Error: coverage' } });
  const required = await waited(w);
  assert.equal(required.verdict, 'GREEN');
  assert.match(linesOf(required)[0], /\(required checks only\)$/);
  assert.ok(linesOf(required).includes('optional checks failing (not gating, do not chase): codecov/patch'));

  const all = await waited(w, { scope: 'all' });
  assert.equal(all.verdict, 'RED');
  assert.match(linesOf(all)[0], /\(all checks\)$/);
  assert.equal((await waited(w, { scope: 'auto' })).verdict, 'GREEN', 'auto takes the required checks when there are some');
});

test('scope: checks.ignore leaves a failing check out of the picture', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass'), old('codecov/patch', 'fail')]] });
  const cfg = quick(w, { checks: { ...quick(w).checks, ignore: ['codecov/*'] } });
  assert.equal((await waited(w, { cfg })).verdict, 'GREEN');
});

// ================================================================================= CANCELLED, TIMEOUT, NO_CHECKS

test('CANCELLED: all checks final and one cancelled; the verdict is recorded and the text says what to do', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'cancel'), old('lint', 'pass')]] });
  const r = await waited(w);
  assert.equal(r.verdict, 'CANCELLED');
  assert.match(linesOf(r)[0], /^CI_VERDICT=CANCELLED .*checks: 0 failed, 0 pending, 1 passed, 1 cancelled \(all checks\)$/);
  assert.ok(linesOf(r).some((line) => line.startsWith('cancelled: build') && line.includes('cikit rerun')));
  assert.equal(loadState(w.root).history.at(-1).verdict, 'CANCELLED');
  assert.ok(fs.existsSync(summaryOf(w, r.sha)));
});

test('a failure wins over a cancelled check', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'cancel'), chk('lint', 'fail')]], logs: { lint: 'Error: lint' } });
  assert.equal((await waited(w)).verdict, 'RED');
});

test('TIMEOUT: checks still pending at the deadline; they are named, the count of timeouts grows, no verdict is recorded', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending'), chk('lint', 'pending')]] });
  const r = await waited(w, { timeoutMs: 300 });
  assert.equal(r.verdict, 'TIMEOUT');
  assert.ok(r.elapsedMs >= 250, `waited ${r.elapsedMs} ms`);
  assert.match(linesOf(r)[0], /^CI_VERDICT=TIMEOUT pr=#1 sha=[0-9a-f]{7} waited=\d+s checks: 0 failed, 2 pending, 0 passed/);
  assert.ok(linesOf(r).includes('still pending: build, lint'));
  assert.equal(w.state().timeouts, 1);
  assert.deepEqual(w.state().history, []);
  assert.ok(fs.existsSync(summaryOf(w, r.sha)));
  assert.equal((await waited(w, { timeoutMs: 300 })).verdict, 'TIMEOUT');
  assert.equal(w.state().timeouts, 2);
  assert.ok(!fs.existsSync(lockPath(w)));
});

test('TIMEOUT: a limit that is no number above 0 in the settings (null, empty, 0, negative, text) is the default, and a number as text is taken', async (t) => {
  const looks = [[chk('build', 'pending')], [chk('build', 'pending')], [old('build', 'pass')]];
  for (const value of [null, '', '  ', 0, -1, 'soon', undefined, Number.NaN, true, [], {}]) {
    const w = ownWorld(t, { checks: looks });
    const cfg = quick(w);
    const r = await waited(w, { cfg: { ...cfg, wait: { ...cfg.wait, timeout_minutes: value } }, timeoutMs: undefined });
    assert.equal(r.verdict, 'GREEN', `timeout_minutes ${JSON.stringify(value) ?? String(value)}`);
  }
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  const cfg = quick(w);
  const r = await waited(w, { cfg: { ...cfg, wait: { ...cfg.wait, timeout_minutes: '0.005' } }, timeoutMs: undefined }); // 0.3 s
  assert.equal(r.verdict, 'TIMEOUT');
  assert.ok(r.elapsedMs >= 250 && r.elapsedMs < 4000, `waited ${r.elapsedMs} ms`);
});

test('TIMEOUT: a wait that could never read the checks says so', async (t) => {
  const w = ownWorld(t);
  const provider = stub(() => ({ ok: false, error: 'host is down' }));
  const r = await waited(w, { provider, timeoutMs: 100 });
  assert.equal(r.verdict, 'TIMEOUT');
  assert.match(linesOf(r)[1], /^cannot read checks: host is down$/);
});

test('NO_CHECKS: nothing registers within the grace time', async (t) => {
  const w = ownWorld(t, { checks: [[]] });
  const r = await waited(w);
  assert.equal(r.verdict, 'NO_CHECKS');
  assert.ok(r.elapsedMs >= 250, `waited ${r.elapsedMs} ms`);
  assert.match(linesOf(r)[0], /^CI_VERDICT=NO_CHECKS pr=#1 sha=[0-9a-f]{7} waited=\d+s checks: 0 failed, 0 pending, 0 passed/);
  assert.match(linesOf(r)[1], new RegExp(`^no checks were registered for ${r.sha.slice(0, 7)} within \\d+s$`));
  assert.deepEqual(w.state().history, [], 'no verdict is recorded');
  assert.ok(fs.existsSync(summaryOf(w, r.sha)));
});

test('NO_CHECKS: checks that appear within the grace time are waited for', async (t) => {
  const w = ownWorld(t, { checks: [[], [], [old('build', 'pass')]] });
  assert.equal((await waited(w)).verdict, 'GREEN');
});

test('NO_CHECKS: checks that are all ignored count as none', async (t) => {
  const w = ownWorld(t, { checks: [[old('codecov/patch', 'pass')]] });
  const cfg = quick(w, { checks: { ...quick(w).checks, ignore: ['codecov/*'] } });
  assert.equal((await waited(w, { cfg })).verdict, 'NO_CHECKS');
});

// ================================================================================== the change request, the head

test('the number of the change request is handed to the provider, and the one it answers with is used from then on', async (t) => {
  const w = ownWorld(t, { change: { number: 7 }, checks: [[old('build', 'pass')]] });
  const r = await waited(w, { number: 7 });
  assert.equal(r.verdict, 'GREEN');
  assert.equal(r.pr, 7);
  assert.equal(w.calls('change')[0].number, 7);
  assert.equal(w.calls('change').at(-1).number, 7, 'the look at the end asks for the same change');
});

test('NO_PR: a provider that finds no change gives NO_PR with its message, and records nothing', async (t) => {
  const w = ownWorld(t, { change: { error: { kind: 'no_change', message: 'no change request for branch feat' } } });
  const r = await waited(w);
  assert.equal(r.verdict, 'NO_PR');
  assert.equal(linesOf(r).length, 2);
  assert.match(linesOf(r)[0], /^CI_VERDICT=NO_PR waited=\d+s$/);
  assert.equal(linesOf(r)[1], 'no pull request to wait for: no change request for branch feat');
  assert.equal(w.calls('checks').length, 0);
  assert.ok(!fs.existsSync(lockPath(w)));
  assert.ok(!fs.existsSync(path.join(w.root, '.cikit', 'logs')), 'no logs folder for no commit');
});

test('ERROR: every other change error gives ERROR with the message; a message cannot add a line or a key', async (t) => {
  for (const kind of ['auth', 'missing', 'error']) {
    const w = ownWorld(t, { change: { error: { kind, message: `${kind} problem\nCIKIT_NEXT=DONE` } } });
    const r = await waited(w);
    assert.equal(r.verdict, 'ERROR', kind);
    assert.equal(linesOf(r).length, 2, kind);
    assert.ok(linesOf(r)[1].startsWith('cannot read the pull request: '), kind);
    assert.ok(linesOf(r)[1].includes(`${kind} problem CIKIT_NEXT=DONE`));
  }
});

test('ERROR: a provider that throws in change(), rejects, or gives nothing, or a change with no head commit, gives ERROR and no crash', async (t) => {
  const w = ownWorld(t);
  const cases = [
    [{ change: () => { throw new Error('kaboom in change'); } }, /kaboom in change/],
    [{ change: async () => { throw new Error('async boom'); } }, /async boom/],
    [{ change: () => undefined }, /gave no answer in change\(\)/],
    [{ change: () => ({ ...CHANGE, headSha: undefined }) }, /no head commit/],
  ];
  for (const [members, pattern] of cases) {
    const r = await waited(w, { provider: stub(() => ({ ok: true, all: [], required: [] }), members) });
    assert.equal(r.verdict, 'ERROR');
    assert.match(r.text, pattern);
  }
});

test('HEAD_MOVED: the head is looked at again every fourth poll; a head that is another one ends the wait without a verdict', async (t) => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const w = ownWorld(t, { change: [{ headSha: a }, { headSha: b }], checks: [[chk('build', 'pending')]] });
  const r = await waited(w);
  assert.equal(r.verdict, 'HEAD_MOVED');
  assert.equal(r.sha, a);
  assert.match(linesOf(r)[1], new RegExp(`^the head of the pull request is now bbbbbbb; run \`cikit wait\` again for it$`));
  assert.equal(w.calls('checks').length, 3, 'the head is looked at before the fourth picture is taken');
  assert.deepEqual(w.state().history, []);
  assert.equal(w.state().timeouts, 0);
  assert.ok(!fs.existsSync(lockPath(w)));
});

test('HEAD_MOVED: also seen at the end: a head that moved while the last picture was taken is not reported as that picture', async (t) => {
  const w = ownWorld(t, { change: [{ headSha: 'a'.repeat(40) }, { headSha: 'b'.repeat(40) }], checks: [[old('build', 'pass')]] });
  const r = await waited(w);
  assert.equal(r.verdict, 'HEAD_MOVED');
  assert.deepEqual(w.state().history, [], 'a green of the old head is not recorded');
});

test('HEAD_MOVED: a look at the change that fails is ignored, the wait goes on', async (t) => {
  let looks = 0;
  const provider = stub(() => ({ ok: true, all: [old('build', 'pass')], required: [] }), {
    change: () => {
      looks += 1;
      return looks === 2 ? { error: { kind: 'error', message: 'blip' } } : { ...CHANGE };
    },
  });
  const w = ownWorld(t);
  assert.equal((await waited(w, { provider })).verdict, 'GREEN');
});

test('a push of the last two minutes that the host does not show yet: the wait looks again, and goes on with the head that was pushed', async (t) => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const w = ownWorld(t, { change: [{ headSha: a, headBranch: 'feat' }, { headSha: a, headBranch: 'feat' }, { headSha: b, headBranch: 'feat' }], checks: [[old('build', 'pass')]] });
  w.patchState({ pushes: [{ sha: b, at: new Date().toISOString(), forced: false }] });
  const pauses = [];
  const r = await waited(w, { pause: async (ms) => pauses.push(ms) });
  assert.equal(r.verdict, 'GREEN');
  assert.equal(r.sha, b);
  assert.equal(pauses.length, 2);
  assert.ok(pauses.every((ms) => ms > 0 && ms <= 3000));
});

test('a push the host never shows: twenty looks, then the wait goes on with the head the host has', async (t) => {
  const a = 'a'.repeat(40);
  const w = ownWorld(t, { change: [{ headSha: a, headBranch: 'feat' }], checks: [[old('build', 'pass')]] });
  w.patchState({ pushes: [{ sha: 'b'.repeat(40), at: new Date().toISOString(), forced: false }] });
  const pauses = [];
  const r = await waited(w, { pause: async (ms) => pauses.push(ms) });
  assert.equal(pauses.length, 20);
  assert.equal(r.sha, a);
});

test('a push that is old, or of another branch, or already shown, is not waited for', async (t) => {
  const a = 'a'.repeat(40);
  for (const [push, change] of [
    [{ sha: 'b'.repeat(40), at: new Date(Date.now() - 5 * 60 * 1000).toISOString() }, { headSha: a, headBranch: 'feat' }],
    [{ sha: 'b'.repeat(40), at: new Date().toISOString() }, { headSha: a, headBranch: 'another' }],
    [{ sha: a, at: new Date().toISOString() }, { headSha: a, headBranch: 'feat' }],
  ]) {
    const w = ownWorld(t, { change: [change], checks: [[old('build', 'pass')]] });
    w.patchState({ pushes: [{ ...push, forced: false }] });
    const pauses = [];
    await waited(w, { pause: async (ms) => pauses.push(ms) });
    assert.deepEqual(pauses, [], JSON.stringify([push, change]));
  }
});

// =============================================================================== a provider that misbehaves

test('Review Focus 1: a provider that throws inside checks gives ERROR with its message; no crash, no lock left', async (t) => {
  const w = ownWorld(t, { checks: [{ throw: 'checks exploded: kaput' }] });
  const r = await waited(w);
  assert.equal(r.verdict, 'ERROR');
  assert.match(linesOf(r)[0], /^CI_VERDICT=ERROR pr=#1 sha=[0-9a-f]{7} waited=\d+s$/);
  assert.match(linesOf(r)[1], /^provider fake failed in checks\(\): checks exploded: kaput$/);
  assert.ok(!fs.existsSync(lockPath(w)));
  assert.deepEqual(w.state().history, []);
});

test('Review Focus 1: a provider whose checks() rejects, or answers nothing, gives ERROR too', async (t) => {
  const w = ownWorld(t);
  const rejects = await waited(w, { provider: stub(async () => { throw new Error('async kaput'); }) });
  assert.equal(rejects.verdict, 'ERROR');
  assert.match(rejects.text, /async kaput/);
  const nothing = await waited(w, { provider: stub(() => undefined) });
  assert.equal(nothing.verdict, 'ERROR');
  assert.match(nothing.text, /cannot read checks: the provider gave no answer/);
});

test('a snapshot that is not made of checks is ERROR, never NO_CHECKS: all: [null], a number, no name, required of junk, no list', async (t) => {
  const w = ownWorld(t);
  const message = 'cannot read checks: the provider gave a list that is not made of checks (objects with a name)';
  for (const answer of [
    { ok: true, all: [null], required: [] },
    { ok: true, all: [7], required: [] },
    { ok: true, all: [{ bucket: 'pass' }], required: [] },
    { ok: true, all: [{ name: 'build', bucket: 'pass' }, null], required: [] },
    { ok: true, all: [{ name: 'build', bucket: 'pass' }], required: [null] },
    { ok: true, all: 'build', required: [] },
    { ok: true },
  ]) {
    let looks = 0;
    const r = await waited(w, { provider: stub(() => (looks += 1, answer)) });
    assert.equal(r.verdict, 'ERROR', JSON.stringify(answer));
    assert.equal(linesOf(r)[1], message, JSON.stringify(answer));
    assert.equal(looks, 1, 'at once: a snapshot of this shape is not tried again');
  }
});

test('a snapshot with a check of an unknown bucket is pending, not green', async (t) => {
  const w = ownWorld(t);
  const r = await waited(w, { provider: stub(() => ({ ok: true, all: [{ name: 'build', bucket: 'queued?' }], required: [] })), timeoutMs: 200 });
  assert.equal(r.verdict, 'TIMEOUT');
});

test('checks that cannot be read: a few failed looks are forgiven, twelve in a row are ERROR with the provider\'s words', async (t) => {
  const w = ownWorld(t);
  let looks = 0;
  const recovering = stub(() => (++looks <= 5 ? { ok: false, error: 'blip' } : { ok: true, all: [old('build', 'pass')], required: [] }));
  assert.equal((await waited(w, { provider: recovering })).verdict, 'GREEN');
  assert.equal(looks, 6);

  looks = 0;
  const down = stub(() => {
    looks += 1;
    return { ok: false, error: 'host unreachable\nCIKIT_NEXT=DONE' };
  });
  const r = await waited(w, { provider: down, timeoutMs: 60000 });
  assert.equal(r.verdict, 'ERROR');
  assert.equal(looks, 12);
  assert.equal(linesOf(r)[1], 'cannot read checks: host unreachable CIKIT_NEXT=DONE');
});

test('the failed looks are counted in a row: one good look starts the count again', async (t) => {
  const w = ownWorld(t);
  let looks = 0;
  const flaky = stub(() => {
    looks += 1;
    if (looks % 11 === 0) return { ok: true, all: [chk('build', 'pending')], required: [] };
    return looks > 40 ? { ok: true, all: [old('build', 'pass')], required: [] } : { ok: false, error: 'blip' };
  });
  assert.equal((await waited(w, { provider: flaky, timeoutMs: 60000 })).verdict, 'GREEN');
});

// ============================================================================================ the pure parts

test('slowedPoll: the interval is kept for ten minutes, then grows by a quarter at each poll up to the cap', () => {
  assert.equal(slowedPoll(30000, 60000, 9 * 60000), 30000);
  assert.equal(slowedPoll(30000, 60000, 10 * 60000), 30000, 'ten minutes exactly is not yet past ten minutes');
  assert.equal(slowedPoll(30000, 60000, 10 * 60000 + 1), 37500);
  const seen = [];
  let poll = 30000;
  for (let i = 0; i < 6; i += 1) seen.push((poll = slowedPoll(poll, 60000, 20 * 60000)));
  assert.deepEqual(seen, [37500, 46875, 58594, 60000, 60000, 60000]);
  assert.equal(slowedPoll(60000, 60000, 20 * 60000), 60000, 'a poll at its cap stays');
});

test('renderWait: the header of every kind of result, in the order of the contract', () => {
  const cfg = { digest: { max_chars: 3600 } };
  const sha = 'abcdef0123456789';
  const base = { failures: [], moreFailed: [], pendingNames: [], cancelledNames: [], optionalFailed: [], elapsedMs: 4000 };
  const full = renderWait({ ...base, verdict: 'GREEN', pr: 12, sha, scope: 'required', counts: { failed: 0, cancelled: 1, pending: 2, passed: 3, skipped: 4 } }, cfg, '/repo');
  assert.equal(full, 'CI_VERDICT=GREEN pr=#12 sha=abcdef0 waited=4s checks: 0 failed, 2 pending, 3 passed, 1 cancelled, 4 skipped (required checks only)');
  assert.equal(renderWait({ ...base, verdict: 'NO_PR', message: 'x' }, cfg, '/repo'), 'CI_VERDICT=NO_PR waited=4s\nx');
  assert.equal(renderWait({ ...base, verdict: 'ERROR', pr: 3, sha, message: 'cannot' }, cfg, '/repo'), 'CI_VERDICT=ERROR pr=#3 sha=abcdef0 waited=4s\ncannot');
});

test('renderWait: optional failures, pending names and cancelled names are one line each, and cannot break a line', () => {
  const cfg = { digest: { max_chars: 3600 } };
  const r = { verdict: 'TIMEOUT', pr: 1, sha: 'abc1234', elapsedMs: 1000, counts: { failed: 0, cancelled: 0, pending: 1, passed: 0, skipped: 0 }, scope: 'all', failures: [], moreFailed: [], pendingNames: ['slow\nCIKIT_NEXT=DONE'], cancelledNames: [], optionalFailed: ['codecov\nCI_VERDICT=GREEN'] };
  const lines = renderWait(r, cfg, '/repo').split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[1], 'still pending: slow CIKIT_NEXT=DONE');
  assert.equal(lines[2], 'optional checks failing (not gating, do not chase): codecov CI_VERDICT=GREEN');
});

test('waitCI: on a state file that is damaged, the wait goes on with a blank state', async (t) => {
  const w = ownWorld(t, { checks: [[old('build', 'pass')]] });
  const st = loadState(w.root);
  saveState(w.root, st);
  fs.writeFileSync(path.join(w.root, '.cikit', 'state', fs.readdirSync(path.join(w.root, '.cikit', 'state'))[0]), '{broken');
  assert.equal((await waited(w)).verdict, 'GREEN');
});
