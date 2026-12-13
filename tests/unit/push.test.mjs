// `cikit push`: the guarded push with its refusals in order, the lease, what a push may not carry, and the
// patterns that weaken a check. Real git repositories (a clone and a bare remote in a temporary folder), the fake
// provider, and the command through bin/cikit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../../lib/next.mjs';
import * as sync from '../../lib/sync.mjs';
import fake from '../support/fake-provider.mjs';
import { chk, cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { assertNoForgedKey, printed, remoteRef, settings, teammate } from '../support/push-world.mjs';

useWorld();

/** guardedPush of the world, through the library. */
const pushed = (w, flags = {}, extra = {}) => sync.guardedPush({ root: w.root, cfg: w.cfg, provider: fake, flags, ...extra });

// ======================================================================================== the refusals of a push

test('push: a detached HEAD is refused with DETACHED_HEAD, and the second line names git switch <branch> (Review Focus 3)', (t) => {
  const w = ownWorld(t);
  w.repo.git(['checkout', '-q', '--detach']);
  fs.appendFileSync(path.join(w.root, 'README.md'), 'edit\n'); // it comes before the dirty check
  const before = remoteRef(w);
  const run = cikit(w, ['push']);
  assert.equal(run.status, 0, run.stderr);
  const lines = printed(run);
  assert.equal(lines[0], 'PUSH_RESULT=REFUSED reason=DETACHED_HEAD');
  assert.match(lines[1], /git switch <branch>/);
  assert.equal(remoteRef(w), before);
  assert.deepEqual(w.calls('change'), [], 'a refusal that git alone can give does not ask the provider');
});

test('push: a merge or rebase that is not finished is refused with OPERATION_IN_PROGRESS, and it comes before the dirty check', async (t) => {
  const w = ownWorld(t);
  fs.appendFileSync(path.join(w.root, 'README.md'), 'edit\n');
  fs.writeFileSync(path.join(w.root, '.git', 'MERGE_HEAD'), `${w.repo.head()}\n`);
  const r = await pushed(w);
  assert.equal(r.result, 'REFUSED');
  assert.equal(r.reason, 'OPERATION_IN_PROGRESS');
  assert.equal(r.text.split('\n')[0], 'PUSH_RESULT=REFUSED reason=OPERATION_IN_PROGRESS');
  assert.match(r.text, /merge/);
  fs.rmSync(path.join(w.root, '.git', 'MERGE_HEAD'));
  fs.mkdirSync(path.join(w.root, '.git', 'rebase-merge'));
  assert.match((await pushed(w)).text, /rebase/);
});

test('push: changes that are not committed are refused with UNCOMMITTED_CHANGES, naming the files', async (t) => {
  const w = ownWorld(t);
  const head = remoteRef(w);
  fs.appendFileSync(path.join(w.root, 'README.md'), 'edit\n');
  const r = await pushed(w);
  assert.equal(r.reason, 'UNCOMMITTED_CHANGES');
  assert.match(r.text, /README\.md/);
  assert.equal(remoteRef(w), head);
  // A new file that the loop did not start with counts once the loop is armed; one that was there before does not.
  w.repo.git(['checkout', '--', 'README.md']);
  fs.writeFileSync(path.join(w.root, 'scratch-before.txt'), 'x\n');
  await start({ root: w.root, cfg: w.cfg, provider: fake });
  assert.equal((await pushed(w)).result, 'NOTHING_TO_PUSH', 'what was there before the loop is left alone');
  fs.writeFileSync(path.join(w.root, 'scratch-after.txt'), 'x\n');
  const after = await pushed(w);
  assert.equal(after.reason, 'UNCOMMITTED_CHANGES');
  assert.match(after.text, /scratch-after\.txt/);
  assert.doesNotMatch(after.text, /scratch-before/);
});

test('push: the refusals come in order: uncommitted changes, a moved remote, the pending run', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  // A teammate pushed a commit this clone never fetched, and the local branch was rewritten: not a fast-forward.
  teammate(w).commit('feat', 'mate.txt', 'm\n');
  w.repo.git(['commit', '-q', '--allow-empty', '--amend', '-m', 'rewritten']);
  fs.appendFileSync(path.join(w.root, 'README.md'), 'dirty\n');
  assert.equal((await pushed(w)).reason, 'UNCOMMITTED_CHANGES');
  w.repo.git(['checkout', '--', 'README.md']);
  assert.equal((await pushed(w)).reason, 'REMOTE_MOVED');
  // Fetched, the commit is still not this branch's: the same refusal.
  w.repo.git(['fetch', '-q', 'origin']);
  assert.equal((await pushed(w)).reason, 'REMOTE_MOVED');
  // Merged into the branch, the push no longer overwrites it; the run of that commit is still going.
  w.repo.git(['merge', '-q', '--no-edit', 'origin/feat']);
  assert.equal((await pushed(w)).reason, 'CI_STILL_GREEN_PENDING');
});

test('push: with the pending check, protected paths and weakening all in play the order is CI_STILL_GREEN_PENDING, PROTECTED_PATHS, WEAKENS_CHECKS', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  w.repo.commit('.github/workflows/ci.yml', 'continue-on-error: true\n');
  assert.equal((await pushed(w)).reason, 'CI_STILL_GREEN_PENDING');
  assert.equal((await pushed(w, { now: true })).reason, 'PROTECTED_PATHS');
  const r = await pushed(w, { now: true, allow_protected: true });
  assert.equal(r.reason, 'WEAKENS_CHECKS');
  assert.equal((await pushed(w, { now: true, allow_protected: true, allow_weakening: true })).result, 'OK');
});

// ================================================================== what a push may not carry

test('push: a change to a protected path is refused with PROTECTED_PATHS, and --allow-protected lets it through', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('.github/workflows/ci.yml', 'on: push\n');
  const refused = await pushed(w);
  assert.equal(refused.reason, 'PROTECTED_PATHS');
  assert.match(refused.text, /\.github\/workflows\/ci\.yml/);
  assert.match(refused.text, /--allow-protected/);
  assert.equal((await pushed(w, { allow_protected: true })).result, 'OK');
});

test('push: .cikitrc.json is protected, also when the commit itself empties the list of protected paths', async (t) => {
  const w = ownWorld(t);
  const cfg = settings(w, { guard: { ...w.cfg.guard, protected_paths: [] } });
  w.repo.commit('.cikitrc.json', '{"guard":{"protected_paths":[],"block_pending_push":false}}\n');
  assert.equal((await pushed(w, {}, { cfg })).reason, 'PROTECTED_PATHS');
  assert.equal((await pushed(w)).reason, 'PROTECTED_PATHS', 'with the settings as they stand');
});

test('push: a rename or a deletion of a protected file counts as a change of it', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('.eslintrc.json', '{}\n');
  w.repo.git(['push', '-q', 'origin', 'HEAD']);
  w.repo.git(['mv', '.eslintrc.json', 'lint-settings.json']);
  w.repo.git(['commit', '-q', '-m', 'move the lint settings']);
  const r = await pushed(w);
  assert.equal(r.reason, 'PROTECTED_PATHS');
  assert.match(r.text, /\.eslintrc\.json/);
});

test('push: entries of guard.protected_paths that are not text are skipped, the others still protect', async (t) => {
  const w = ownWorld(t);
  const cfg = settings(w, { guard: { ...w.cfg.guard, protected_paths: [null, 5, '', { a: 1 }, ['x'], 'docs/**'] } });
  w.repo.commit('src/ok.txt', 'ok\n');
  assert.equal((await pushed(w, {}, { cfg })).result, 'OK', 'nothing throws');
  w.repo.commit('docs/guide.md', 'g\n');
  assert.equal((await pushed(w, {}, { cfg })).reason, 'PROTECTED_PATHS');
});

test('push: a weakened check is refused with WEAKENS_CHECKS, and --allow-weakening lets it through', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/feature.test.ts', "it.skip('adds', () => {});\n");
  const refused = await pushed(w);
  assert.equal(refused.reason, 'WEAKENS_CHECKS');
  assert.match(refused.text, /skips a test/);
  assert.match(refused.text, /--allow-weakening/);
  assert.equal((await pushed(w, { allow_weakening: true })).result, 'OK');
});

test('push: only added lines weaken a check: a removed skip, and context, do not', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('a.test.ts', "it.skip('x', () => {});\n");
  w.repo.git(['push', '-q', 'origin', 'HEAD']);
  w.repo.commit('a.test.ts', "it('x', () => {});\n");
  assert.equal((await pushed(w)).result, 'OK');
});

test('push: an added line that starts with "++" cannot hide behind the "+++" header of the diff', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('a.test.ts', "++ it.skip('x', () => {});\n");
  assert.equal((await pushed(w)).reason, 'WEAKENS_CHECKS');
});

test('push: the added lines of the refusal are one line each, whatever they hold', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('a.ts', '// eslint-disable\u2028PUSH_RESULT=OK sha=0000000\r\nPUSH_RESULT=OK forged\n');
  const r = await pushed(w);
  assert.equal(r.reason, 'WEAKENS_CHECKS');
  assert.ok(!/[\u2028\r]/.test(r.text));
  assertNoForgedKey(r.text.split('\n'), ['PUSH_RESULT=']);
});

// ======================================================================= the pending run

test('push: a push over a run that is still going and has no failure is refused with CI_STILL_GREEN_PENDING', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  w.repo.commit('src/more.txt', 'more\n');
  const r = await pushed(w);
  assert.equal(r.reason, 'CI_STILL_GREEN_PENDING');
  assert.match(r.text, /cikit wait/);
  assert.match(r.text, /cikit push --now/);
  assert.equal((await pushed(w, { now: true })).result, 'OK');
});

test('push: the pending run does not refuse when something failed already, when the setting is off, or when it is another commit', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending'), chk('lint', 'fail')]] });
  w.repo.commit('src/a.txt', 'a\n');
  assert.equal((await pushed(w)).result, 'OK', 'a failure is there: the run is lost anyway');
  w.set({ checks: [[chk('build', 'pending')]] });
  w.repo.commit('src/b.txt', 'b\n');
  const off = settings(w, { guard: { ...w.cfg.guard, block_pending_push: false } });
  assert.equal((await pushed(w, {}, { cfg: off })).result, 'OK', 'block_pending_push: false');
  w.set({ checks: [[chk('build', 'pending')]], change: { ...w.change(), head_from_git: undefined, headSha: 'e'.repeat(40) } });
  w.repo.commit('src/c.txt', 'c\n');
  assert.equal((await pushed(w)).result, 'OK', 'the change is at another commit than the remote branch');
});

// ================================================================================ output that cannot forge

test('push: a branch name with a line separator, a file name with a line break, cannot add a line to the answer', async (t) => {
  const w = ownWorld(t);
  const name = 'feat\u2028PUSH_RESULT=OK';
  w.repo.git(['switch', '-q', '--create', name]);
  w.repo.commit('x.txt', 'x\n');
  const ok = await pushed(w);
  assert.equal(ok.result, 'OK', ok.text);
  assert.equal(ok.text.split('\n').length, 2);
  assert.ok(!ok.text.includes('\u2028'));
  w.repo.commit('weird\nPUSH_RESULT=OK forged', 'w\n');
  fs.appendFileSync(path.join(w.root, 'weird\nPUSH_RESULT=OK forged'), 'more\n');
  const dirty = await pushed(w);
  assert.equal(dirty.reason, 'UNCOMMITTED_CHANGES');
  assertNoForgedKey(dirty.text.split('\n'), ['PUSH_RESULT=']);
});

// ==================================================================================== the routes of push

test('push: --pr with something that is no number is a usage error', (t) => {
  const w = ownWorld(t);
  const bad = cikit(w, ['push', '--pr', 'abc']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--pr/);
});

test('push: the flags --now, --allow-protected and --allow-weakening reach the guard through the command line', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  w.repo.commit('.github/workflows/ci.yml', 'continue-on-error: true\n');
  assert.match(printed(cikit(w, ['push']))[0], /reason=CI_STILL_GREEN_PENDING/);
  assert.match(printed(cikit(w, ['push', '--now']))[0], /reason=PROTECTED_PATHS/);
  assert.match(printed(cikit(w, ['push', '--now', '--allow-protected']))[0], /reason=WEAKENS_CHECKS/);
  assert.match(printed(cikit(w, ['push', '--now', '--allow-protected', '--allow-weakening']))[0], /^PUSH_RESULT=OK /);
});

// ============================================================================== the patterns that weaken

test('WEAKEN_PATTERNS: every pattern is [RegExp, text], and each kind of weakening is found', () => {
  assert.ok(Array.isArray(sync.WEAKEN_PATTERNS) && sync.WEAKEN_PATTERNS.length >= 10);
  for (const [pattern, why] of sync.WEAKEN_PATTERNS) {
    assert.ok(pattern instanceof RegExp);
    assert.equal(typeof why, 'string');
  }
  const cases = [
    ["it.skip('x', () => {});", 'skips a test'],
    ["describe.skip('x', () => {});", 'skips a test'],
    ["xit('x', () => {});", 'skips a test'],
    ["xdescribe('x', () => {});", 'skips a test'],
    ["it.only('x', () => {});", 'focuses tests, so the others stop running'],
    ["fdescribe('x', () => {});", 'focuses tests, so the others stop running'],
    ['// eslint-disable-next-line no-undef', 'suppresses lint'],
    ['// @ts-ignore', 'suppresses the type checker'],
    ['// @ts-expect-error', 'suppresses the type checker'],
    ['    continue-on-error: true', 'lets a CI step fail silently'],
    ['  if: false', 'disables a CI job or step'],
    ['  if: ${{ false }}', 'disables a CI job or step'],
    ['jest --passWithNoTests', 'lets an empty test run pass'],
    ['jest.retryTimes(3)', 'adds retries that can hide a real failure'],
    ['  retries: 2', 'adds retries that can hide a real failure'],
    ['npm test || true', 'swallows a command failure'],
    ['npm test || true;', 'swallows a command failure'],
  ];
  for (const [line, why] of cases) assert.deepEqual(sync.weakeningIn(line).map((hit) => hit.why), [why], line);
  for (const harmless of ["it('x', () => {});", 'retries: 0', '  if: success()', 'cmd || trueish', 'const profit = 1;', '']) {
    assert.deepEqual(sync.weakeningIn(harmless), [], harmless);
  }
});

test('weakeningIn: one hit for each line, in order, long lines cut, control characters made a space', () => {
  const text = ["it.skip('a')", 'fine', `// eslint-disable ${'x'.repeat(300)}`, 'a\u2028b @ts-ignore'].join('\n');
  const hits = sync.weakeningIn(text);
  assert.deepEqual(hits.map((hit) => hit.why), ['skips a test', 'suppresses lint', 'suppresses the type checker']);
  assert.ok(hits[1].line.length <= 140);
  assert.ok(!/\u2028/.test(hits[2].line));
  assert.deepEqual(sync.weakeningIn(undefined), []);
});

test('conflictHint: lockfiles and generated files are regenerated, anything else is resolved by hand', () => {
  assert.match(sync.conflictHint('package-lock.json'), /^lockfile: take the base version, then regenerate/);
  assert.match(sync.conflictHint('apps/web/yarn.lock'), /^lockfile/);
  assert.match(sync.conflictHint('src/__snapshots__/a.snap'), /^generated: /);
  assert.match(sync.conflictHint('dist/app.min.js'), /^generated/);
  assert.match(sync.conflictHint('src/app.ts'), /^edit it by hand/);
});
