// The GitHub provider, against the fake `gh` of tests/support/fake-gh: it answers from a scenario file, so
// no test touches the network. Each test puts its own fake first on PATH and removes it again when it ends.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestFile } from '../../lib/digest.mjs';
import { OPTIONAL_MEMBERS, REQUIRED_MEMBERS } from '../../lib/model.mjs';
import github from '../../lib/providers/github.mjs';
import { isolatedGitEnv, makeRepo } from '../support/repo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_GH = path.join(HERE, '..', 'support', 'fake-gh');
const CWD = os.tmpdir();

// ---------------------------------------------------------------------------------- the fake gh

/** A temporary folder that goes away when the test ends. */
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-github-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const untouched = new WeakMap(); // test context -> {variable: value it had before the test, or undefined}

/**
 * Set an environment variable for the length of one test (undefined removes it). A test may set the same
 * variable again; what it had before the test is what comes back, whatever order the hooks run in.
 */
function setEnv(t, name, value) {
  if (!untouched.has(t)) untouched.set(t, {});
  const originals = untouched.get(t);
  if (!(name in originals)) {
    originals[name] = process.env[name];
    t.after(() => {
      if (originals[name] === undefined) delete process.env[name];
      else process.env[name] = originals[name];
    });
  }
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * Put the fake `gh` first on PATH, answering by `rules` (see the header of tests/support/fake-gh).
 * Returns `calls()`: the command lines gh was called with so far, each as a list of words.
 */
function useGh(t, rules) {
  const dir = tmp(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(FAKE_GH, path.join(bin, 'gh'));
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ rules }));
  setEnv(t, 'PATH', `${bin}${path.delimiter}${process.env.PATH}`);
  setEnv(t, 'GH_FAKE_SCENARIO', scenario);
  return {
    dir,
    calls() {
      if (!fs.existsSync(`${scenario}.calls`)) return [];
      return fs.readFileSync(`${scenario}.calls`, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

/** PATH with no `gh` on it at all, and no `git` either. */
function withoutGh(t) {
  setEnv(t, 'PATH', tmp(t));
}

const VERSION = { args: ['--version'], reply: { out: 'gh version 2.99.0 (fake)\n' } };
const answer = (args, out, more = {}) => ({ args, reply: { out, ...more } });
const refusal = (args, err, code = 1) => ({ args, reply: { err, code } });

/** The values of one kind of flag in a command line: flagValues(['api', '-f', 'a=1', '-f', 'b=2'], '-f') is ['a=1', 'b=2']. */
const flagValues = (call, flag) => call.flatMap((word, i) => (word === flag ? [call[i + 1]] : []));

// ------------------------------------------------------------------------------------ fixtures

const PR_FIELDS = 'number,url,state,isDraft,headRefOid,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision';
const CHECK_FIELDS = 'name,state,bucket,link,description,completedAt';
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OLD = '2026-12-01T00:00:00Z';

const PR_VIEW = {
  number: 12,
  url: 'https://github.com/acme/web/pull/12',
  state: 'OPEN',
  isDraft: false,
  headRefOid: SHA,
  headRefName: 'feat',
  baseRefName: 'main',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'BLOCKED',
  reviewDecision: 'REVIEW_REQUIRED',
};

const CHANGE = {
  number: 12,
  url: 'https://github.com/acme/web/pull/12',
  state: 'OPEN',
  draft: false,
  headSha: SHA,
  headBranch: 'feat',
  baseBranch: 'main',
  mergeable: 'MERGEABLE',
  mergeState: 'BLOCKED',
  reviewDecision: 'REVIEW_REQUIRED',
};
const ENTERPRISE_CHANGE = { ...CHANGE, url: 'https://github.example.com/acme/web/pull/12' };
const HOST_FLAG = ['--hostname', 'github.example.com'];

/** One check as `gh pr checks --json` prints it, with every field it knows. */
const ghCheck = (name, state, bucket, extra = {}) => ({
  name,
  state,
  bucket,
  link: 'https://github.com/acme/web/actions/runs/500/job/901',
  description: '',
  event: 'pull_request',
  workflow: 'CI',
  startedAt: '2026-12-10T07:20:00Z',
  completedAt: '2026-12-10T07:30:00Z',
  ...extra,
});

const FAILED_BUILD = { name: 'build', bucket: 'fail', link: 'https://github.com/acme/web/actions/runs/500/job/901', description: '' };

const JOB_LOG = [
  '2026-12-11T08:14:02.1000000Z ##[group]Run npx nx run-many -t test build',
  '2026-12-11T08:14:03.2000000Z > nx run cart-ui:test',
  '2026-12-11T08:14:21.3000000Z   ● CartTotal › adds the shipping fee once',
  '2026-12-11T08:14:21.4000000Z     expect(received).toBe(expected) // Object.is equality',
  '2026-12-11T08:14:21.5000000Z     Expected: 14.5',
  '2026-12-11T08:14:21.6000000Z     Received: 19.0',
  '2026-12-11T08:14:25.0000000Z Failed tasks:',
  '2026-12-11T08:14:25.0000001Z ',
  '2026-12-11T08:14:25.0000002Z - cart-ui:test',
  '2026-12-11T08:14:25.0000003Z - checkout-api:build',
  '2026-12-11T08:14:26.0000000Z ##[error]Process completed with exit code 1.',
].join('\n');

const annotation = (path_, line, message, level = 'failure') => ({ annotation_level: level, path: path_, start_line: line, message });

// =============================================================================== the interface

test('github: it is the built-in named github and implements every member of the interface', () => {
  assert.equal(github.id, 'github');
  for (const member of [...REQUIRED_MEMBERS, ...OPTIONAL_MEMBERS]) {
    assert.equal(typeof github[member], 'function', `${member} is missing`);
  }
});

// ===================================================================================== change

test('change: gh pr view is asked for the pull request fields and its answer becomes a Change', async (t) => {
  const gh = useGh(t, [answer(['pr', 'view'], PR_VIEW)]);
  assert.deepEqual(await github.change({ cwd: CWD, number: 12 }), CHANGE);
  assert.deepEqual(gh.calls(), [['pr', 'view', '12', '--json', PR_FIELDS]]);
});

test('change: with no number gh picks the pull request of the current branch', async (t) => {
  const gh = useGh(t, [answer(['pr', 'view'], PR_VIEW)]);
  await github.change({ cwd: CWD });
  assert.deepEqual(gh.calls(), [['pr', 'view', '--json', PR_FIELDS]]);
});

test('change: no review decision (the empty text), a draft, a merged state and an unknown mergeable are normalised', async (t) => {
  useGh(t, [answer(['pr', 'view'], { ...PR_VIEW, reviewDecision: '', isDraft: true, state: 'MERGED', mergeable: 'SOMETHING_NEW', mergeStateStatus: 'CLEAN' })]);
  const change = await github.change({ cwd: CWD, number: 12 });
  assert.equal(change.reviewDecision, null);
  assert.equal(change.draft, true);
  assert.equal(change.state, 'MERGED');
  assert.equal(change.mergeable, 'UNKNOWN');
  assert.equal(change.mergeState, 'CLEAN');
});

test('change: the kind of error follows what gh says', async (t) => {
  const cases = [
    ['no pull requests found for branch "feat"', 1, 'no_change'],
    ['could not determine current branch: not on any branch', 1, 'no_change'],
    ['To get started with GitHub CLI, please run:  gh auth login', 4, 'auth'],
    ['HTTP 401: Bad credentials (https://api.github.com/graphql)', 1, 'auth'],
    ['GraphQL: Could not resolve to a PullRequest with the number of 99. (repository.pullRequest)', 1, 'error'],
    ['error connecting to api.github.com\ncheck your internet connection', 1, 'error'],
  ];
  for (const [err, code, kind] of cases) {
    useGh(t, [refusal(['pr', 'view'], err, code)]);
    const result = await github.change({ cwd: CWD, number: 12 });
    assert.deepEqual(result, { error: { kind, message: err.split('\n')[0] } }, err);
  }
});

test('change: a gh that says nothing still gives a message', async (t) => {
  useGh(t, [{ args: ['pr', 'view'], reply: { code: 3 } }]);
  assert.deepEqual(await github.change({ cwd: CWD }), { error: { kind: 'error', message: 'gh exited with code 3' } });
});

test('change: no gh on PATH is the kind missing', async (t) => {
  withoutGh(t);
  const result = await github.change({ cwd: CWD, number: 12 });
  assert.equal(result.error.kind, 'missing');
  assert.match(result.error.message, /gh/);
});

test('change: an answer that is not JSON is an error, not a crash', async (t) => {
  useGh(t, [answer(['pr', 'view'], 'this is not json')]);
  const result = await github.change({ cwd: CWD, number: 12 });
  assert.equal(result.error.kind, 'error');
  assert.match(result.error.message, /unparsable|not.*JSON/i);
});

// ===================================================================================== checks

test('checks: all checks, then the required ones; exit codes 1 and 8 still carry the list', async (t) => {
  const gh = useGh(t, [
    { args: ['pr', 'checks'], has: ['--required'], reply: { out: [ghCheck('build', 'FAILURE', 'fail')], code: 1 } },
    { args: ['pr', 'checks'], lacks: ['--required'], reply: { out: [ghCheck('build', 'FAILURE', 'fail'), ghCheck('lint', 'IN_PROGRESS', 'pending')], code: 1 } },
  ]);

  const result = await github.checks({ cwd: CWD, change: CHANGE });
  assert.deepEqual(result, {
    ok: true,
    all: [
      { name: 'build', bucket: 'fail', link: 'https://github.com/acme/web/actions/runs/500/job/901', completedAt: '2026-12-10T07:30:00Z' },
      { name: 'lint', bucket: 'pending', link: 'https://github.com/acme/web/actions/runs/500/job/901', completedAt: '2026-12-10T07:30:00Z' },
    ],
    required: [{ name: 'build', bucket: 'fail', link: 'https://github.com/acme/web/actions/runs/500/job/901', completedAt: '2026-12-10T07:30:00Z' }],
  });
  assert.deepEqual(gh.calls(), [
    ['pr', 'checks', '12', '--json', CHECK_FIELDS],
    ['pr', 'checks', '12', '--json', CHECK_FIELDS, '--required'],
  ]);
});

test('checks: exit code 8 (pending) with a list is a snapshot too', async (t) => {
  useGh(t, [answer(['pr', 'checks'], [ghCheck('build', 'IN_PROGRESS', 'pending')], { code: 8 })]);
  const result = await github.checks({ cwd: CWD, change: CHANGE });
  assert.equal(result.ok, true);
  assert.deepEqual(result.all.map((c) => c.bucket), ['pending']);
});

test('checks: a description is kept, and the zero time of an unfinished check is dropped', async (t) => {
  useGh(t, [
    answer(['pr', 'checks'], [ghCheck('deploy-preview', 'PENDING', 'pending', { description: 'Waiting for the preview to build', link: 'https://ci.example.org/preview/7', completedAt: '0001-01-01T00:00:00Z' })]),
  ]);
  const { all } = await github.checks({ cwd: CWD, change: CHANGE });
  assert.deepEqual(all, [{ name: 'deploy-preview', bucket: 'pending', link: 'https://ci.example.org/preview/7', description: 'Waiting for the preview to build' }]);
});

test('checks: a check with no bucket gets one from its state (the table of Review Focus 2)', async (t) => {
  const table = [
    ['SUCCESS', 'pass'],
    ['NEUTRAL', 'pass'],
    ['SKIPPED', 'skipping'],
    ['CANCELLED', 'cancel'],
    ['FAILURE', 'fail'],
    ['ERROR', 'fail'],
    ['TIMED_OUT', 'fail'],
    ['ACTION_REQUIRED', 'fail'],
    ['STARTUP_FAILURE', 'fail'],
    ['QUEUED', 'pending'],
    ['IN_PROGRESS', 'pending'],
    ['PENDING', 'pending'],
    ['WAITING', 'pending'],
    ['STALE', 'pending'],
    ['success', 'pass'], // case does not matter
    ['', 'pending'],
    [undefined, 'pending'],
  ];
  const checks = table.map(([state], i) => {
    const check = { name: `check-${i}`, link: '', description: '', completedAt: OLD };
    if (state !== undefined) check.state = state;
    return check;
  });
  useGh(t, [answer(['pr', 'checks'], checks)]);
  const { all } = await github.checks({ cwd: CWD, change: CHANGE });
  assert.deepEqual(
    all.map((c) => [table[Number(c.name.slice(6))][0], c.bucket]),
    table.map(([state, bucket]) => [state, bucket]),
  );
});

test('checks: a bucket that gh gives wins over the state; a bucket that is no bucket does not', async (t) => {
  useGh(t, [
    answer(['pr', 'checks'], [
      { name: 'a', state: 'SUCCESS', bucket: 'fail' },
      { name: 'b', state: 'FAILURE', bucket: 'pass' },
      { name: 'c', state: 'FAILURE', bucket: 'cancel' },
      { name: 'd', state: 'FAILURE', bucket: 'whatever' },
      { name: 'e', state: 'SKIPPED', bucket: '' },
    ]),
  ]);
  const { all } = await github.checks({ cwd: CWD, change: CHANGE });
  assert.deepEqual(all.map((c) => c.bucket), ['fail', 'pass', 'cancel', 'fail', 'skipping']);
});

test('checks: "no checks reported" is a snapshot of nothing, and takes one call, not two', async (t) => {
  const gh = useGh(t, [refusal(['pr', 'checks'], "no checks reported on the 'feat' branch")]);
  assert.deepEqual(await github.checks({ cwd: CWD, change: CHANGE }), { ok: true, all: [], required: [] });
  assert.equal(gh.calls().length, 1);
});

test('checks: "no required checks reported" leaves the required list empty', async (t) => {
  useGh(t, [
    { args: ['pr', 'checks'], has: ['--required'], reply: { err: "no required checks reported on the 'feat' branch", code: 1 } },
    { args: ['pr', 'checks'], reply: { out: [ghCheck('build', 'SUCCESS', 'pass')] } },
  ]);
  const result = await github.checks({ cwd: CWD, change: CHANGE });
  assert.equal(result.ok, true);
  assert.equal(result.all.length, 1);
  assert.deepEqual(result.required, []);
});

test('checks: any other failure of gh is {ok: false, error} with the first line of its message', async (t) => {
  useGh(t, [refusal(['pr', 'checks'], 'HTTP 502: Bad Gateway (https://api.github.com/graphql)\nplease try again')]);
  assert.deepEqual(await github.checks({ cwd: CWD, change: CHANGE }), { ok: false, error: 'HTTP 502: Bad Gateway (https://api.github.com/graphql)' });
});

test('checks: output that is not a list is {ok: false, error}', async (t) => {
  useGh(t, [answer(['pr', 'checks'], 'unexpected words')]);
  const result = await github.checks({ cwd: CWD, change: CHANGE });
  assert.equal(result.ok, false);
  assert.match(result.error, /not a list/);
});

test('checks: a required lookup that fails for another reason than "no required checks" is {ok: false, error}: no required checks would gate on all', async (t) => {
  useGh(t, [
    { args: ['pr', 'checks'], has: ['--required'], reply: { err: 'HTTP 502: Bad Gateway\nplease try again', code: 1 } },
    { args: ['pr', 'checks'], reply: { out: [ghCheck('build', 'SUCCESS', 'pass'), ghCheck('coverage', 'FAILURE', 'fail')] } },
  ]);
  assert.deepEqual(await github.checks({ cwd: CWD, change: CHANGE }), { ok: false, error: 'the required checks could not be read: HTTP 502: Bad Gateway' });
});

test('checks: a required lookup that does not answer in time is {ok: false, error} too', async (t) => {
  useGh(t, [
    { args: ['pr', 'checks'], has: ['--required'], reply: { err: 'spawnSync gh ETIMEDOUT', code: 1 } },
    { args: ['pr', 'checks'], reply: { out: [ghCheck('build', 'SUCCESS', 'pass')] } },
  ]);
  assert.deepEqual(await github.checks({ cwd: CWD, change: CHANGE }), { ok: false, error: 'the required checks could not be read: gh did not answer in time' });
});

test('checks: gh is told which pull request by number, and takes no hostname flag', async (t) => {
  const gh = useGh(t, [answer(['pr', 'checks'], [ghCheck('build', 'SUCCESS', 'pass')])]);
  await github.checks({ cwd: CWD, change: ENTERPRISE_CHANGE });
  assert.equal(gh.calls().length, 2, 'one call for all checks, one for the required ones');
  for (const call of gh.calls()) assert.deepEqual(call.slice(0, 3), ['pr', 'checks', '12']);
  assert.ok(gh.calls().every((call) => !call.includes('--hostname')), 'gh pr checks has no --hostname flag; it reads the host from the repository');
});

// ==================================================================================== failure

const makeDigest = (seen) => (file, opts) => {
  seen.push([file, opts]);
  return digestFile(file, opts);
};

test('failure: the job log comes through the API into dir and is digested with the digest of the core', async (t) => {
  const gh = useGh(t, [
    { args: ['api'], contains: 'actions/jobs/901/logs', reply: { out: JOB_LOG } },
    { args: ['api'], contains: 'check-runs/901/annotations', reply: { out: [annotation('apps/cart/src/total.ts', 42, 'Expected 14.5 but got 19.0\nmore text'), annotation('.github', 1, 'Process completed with exit code 1.'), annotation('apps/cart/src/total.ts', 50, 'a notice', 'notice')] } },
  ]);
  const dir = path.join(tmp(t), 'logs', 'a1b2c3d');
  const seen = [];

  const failure = await github.failure(FAILED_BUILD, { cwd: CWD, change: CHANGE, dir, digest: makeDigest(seen) });

  assert.equal(seen.length, 1);
  const [file, opts] = seen[0];
  assert.equal(path.dirname(file), dir);
  assert.equal(fs.readFileSync(file, 'utf8'), JOB_LOG);
  assert.deepEqual(opts, { name: 'build' });
  const digested = digestFile(file, { name: 'build' });
  assert.deepEqual(failure, {
    name: 'build',
    link: 'https://github.com/acme/web/actions/runs/500/job/901',
    kind: 'GitHub Actions',
    signature: digested.signature,
    logFile: file,
    failedTasks: ['cart-ui:test', 'checkout-api:build'],
    annotations: ['apps/cart/src/total.ts:42 Expected 14.5 but got 19.0'],
    excerpt: digested.excerpt,
    notes: [],
  });
  assert.ok(failure.excerpt.some((line) => line.includes('CartTotal')), 'the failing test is in the excerpt');
  assert.deepEqual(gh.calls(), [
    ['api', 'repos/acme/web/actions/jobs/901/logs'],
    ['api', 'repos/acme/web/check-runs/901/annotations?per_page=50'],
  ]);
});

test('deadline: every gh call of a member ends at the deadline the core gave it (args.deadline), the log downloads too', async (t) => {
  setEnv(t, 'CIKIT_GH_TIMEOUT_SECONDS', undefined);
  const stall = { delay: 8000 };
  useGh(t, [
    { args: ['pr', 'view'], reply: { out: PR_VIEW, ...stall } },
    { args: ['pr', 'checks'], reply: { out: [], ...stall } },
    { args: ['api'], reply: { out: JOB_LOG, ...stall } },
    { args: ['run', 'view'], reply: { out: JOB_LOG, ...stall } },
  ]);
  const soon = () => Date.now() + 300;
  const started = Date.now();
  assert.deepEqual(await github.change({ cwd: CWD, number: 12, deadline: soon() }), { error: { kind: 'error', message: 'gh did not answer in time' } });
  assert.deepEqual(await github.checks({ cwd: CWD, change: CHANGE, deadline: soon() }), { ok: false, error: 'gh did not answer in time' });
  const failure = await github.failure(FAILED_BUILD, { cwd: CWD, change: CHANGE, dir: tmp(t), digest: digestFile, deadline: soon() });
  assert.equal(failure.logFile, null, 'no log came in time');
  const took = Date.now() - started;
  assert.ok(took < 6000, `the calls ended at their deadlines, not after a stall of 8 s each: ${took} ms`);
});

test('deadline: CIKIT_GH_TIMEOUT_SECONDS limits the log downloads as it limits every other gh call', async (t) => {
  setEnv(t, 'CIKIT_GH_TIMEOUT_SECONDS', '0.3');
  useGh(t, [{ args: ['api'], reply: { out: JOB_LOG, delay: 8000 } }, { args: ['run', 'view'], reply: { out: JOB_LOG, delay: 8000 } }]);
  const started = Date.now();
  const failure = await github.failure(FAILED_BUILD, { cwd: CWD, change: CHANGE, dir: tmp(t), digest: digestFile });
  assert.equal(failure.logFile, null);
  assert.ok(Date.now() - started < 6000, `${Date.now() - started} ms`);
});

test('failure: without a digest function the provider digests the file with the core digest itself', async (t) => {
  useGh(t, [answer(['api'], JOB_LOG)]);
  const dir = tmp(t);
  const failure = await github.failure(FAILED_BUILD, { cwd: CWD, change: CHANGE, dir });
  assert.match(failure.signature, /^[0-9a-f]{10}$/);
  assert.deepEqual(failure.failedTasks, ['cart-ui:test', 'checkout-api:build']);
  assert.ok(failure.excerpt.length > 0);
});

test('failure: at most six annotations, each cut to one line of 180 characters', async (t) => {
  const many = Array.from({ length: 8 }, (_, i) => annotation(`src/f${i}.ts`, i + 1, `problem ${i}`));
  many[0].message = `${'x'.repeat(300)}\nsecond line`;
  useGh(t, [
    { args: ['api'], contains: 'annotations', reply: { out: many } },
    answer(['api'], JOB_LOG),
  ]); // the annotations rule is first: the fake gives the first rule that fits
  const failure = await github.failure(FAILED_BUILD, { cwd: CWD, change: CHANGE, dir: tmp(t) });
  assert.equal(failure.annotations.length, 6);
  assert.equal(failure.annotations[0], `src/f0.ts:1 ${'x'.repeat(179)}…`);
  assert.equal(failure.annotations[5], 'src/f5.ts:6 problem 5');
});

test('failure: a job log that is gone falls back to gh run view --log-failed for that job', async (t) => {
  const gh = useGh(t, [
    refusal(['api'], 'gh: Not Found (HTTP 404)'),
    answer(['run', 'view'], JOB_LOG),
  ]);
  const dir = tmp(t);
  const failure = await github.failure(FAILED_BUILD, { cwd: CWD, change: CHANGE, dir });
  assert.deepEqual(failure.failedTasks, ['cart-ui:test', 'checkout-api:build']);
  assert.equal(fs.readFileSync(failure.logFile, 'utf8'), JOB_LOG);
  assert.deepEqual(gh.calls().filter((call) => call[0] === 'run'), [['run', 'view', '500', '--log-failed', '--job', '901']]);
});

test('failure: a link to a run, not to a job, asks for the failed logs of the run and no annotations', async (t) => {
  const gh = useGh(t, [answer(['run', 'view'], JOB_LOG), { args: ['api'], reply: { err: 'must not be called', code: 1 } }]);
  const check = { ...FAILED_BUILD, link: 'https://github.com/acme/web/actions/runs/500' };
  const failure = await github.failure(check, { cwd: CWD, change: CHANGE, dir: tmp(t) });
  assert.equal(failure.kind, 'GitHub Actions');
  assert.deepEqual(failure.failedTasks, ['cart-ui:test', 'checkout-api:build']);
  assert.deepEqual(gh.calls(), [['run', 'view', '500', '--log-failed']]);
});

test('failure: no log anywhere gives a note, a signature of the name and description, and no file', async (t) => {
  useGh(t, [refusal(['api'], 'gh: Not Found (HTTP 404)'), answer(['run', 'view'], '')]);
  const dir = tmp(t);
  const check = { ...FAILED_BUILD, description: 'Build failed in 3m' };
  const failure = await github.failure(check, { cwd: CWD, change: CHANGE, dir });
  assert.equal(failure.logFile, null);
  assert.deepEqual(failure.notes, ['log not available yet; open the link']);
  assert.deepEqual(failure.excerpt, []);
  assert.equal(failure.signature, crypto.createHash('sha1').update('build\nBuild failed in 3m').digest('hex').slice(0, 10));
  assert.deepEqual(fs.readdirSync(dir), [], 'no half-written log is left behind');
});

test('failure: a log that comes back empty is not a log', async (t) => {
  useGh(t, [answer(['api'], '')]);
  const failure = await github.failure(FAILED_BUILD, { cwd: CWD, change: CHANGE, dir: tmp(t) });
  assert.equal(failure.logFile, null);
});

test('failure: a check that does not link to GitHub Actions is left to the core, and gh is not asked', async (t) => {
  const gh = useGh(t, []);
  for (const link of ['https://ci.example.org/job/build/7/', '', undefined]) {
    const result = await github.failure({ name: 'build', bucket: 'fail', link }, { cwd: CWD, change: CHANGE, dir: tmp(t) });
    assert.equal(result, null, String(link));
  }
  assert.deepEqual(gh.calls(), []);
});

test('failure: a host other than github.com is named in every API call', async (t) => {
  const gh = useGh(t, [answer(['api'], JOB_LOG)]);
  const check = { ...FAILED_BUILD, link: 'https://github.example.com/acme/web/actions/runs/500/job/901' };
  await github.failure(check, { cwd: CWD, change: ENTERPRISE_CHANGE, dir: tmp(t) });
  assert.deepEqual(gh.calls(), [
    ['api', ...HOST_FLAG, 'repos/acme/web/actions/jobs/901/logs'],
    ['api', ...HOST_FLAG, 'repos/acme/web/check-runs/901/annotations?per_page=50'],
  ]);
});

// ======================================================================================= rerun

test('rerun: each run is asked once for its failed jobs, however many checks share it', async (t) => {
  const gh = useGh(t, [answer(['run', 'rerun'], 'requested\n')]);
  const link = (run, job) => `https://github.com/acme/web/actions/runs/${run}/job/${job}`;
  const result = await github.rerun({
    cwd: CWD,
    change: CHANGE,
    checks: [
      { name: 'build', bucket: 'fail', link: link(500, 901) },
      { name: 'test', bucket: 'fail', link: link(500, 902) },
      { name: 'e2e', bucket: 'cancel', link: link(501, 903) },
      { name: 'preview', bucket: 'fail', link: 'https://ci.example.org/preview/7' },
    ],
  });
  assert.deepEqual(gh.calls(), [
    ['run', 'rerun', '500', '--failed'],
    ['run', 'rerun', '501', '--failed'],
  ]);
  assert.deepEqual(result, {
    ok: true,
    lines: ['  run 500: rerun requested', '  run 501: rerun requested', '  preview: not rerun, its link is not a GitHub Actions run'],
  });
});

test('rerun: a run that refuses is reported, the others still go, and one success makes it ok', async (t) => {
  useGh(t, [
    { args: ['run', 'rerun'], has: ['500'], reply: { err: 'run 500 cannot be rerun; its workflow is still running\nmore text', code: 1 } },
    answer(['run', 'rerun'], 'requested\n'),
  ]);
  const checks = [500, 501].map((run) => ({ name: `job-${run}`, bucket: 'fail', link: `https://github.com/acme/web/actions/runs/${run}/job/9` }));
  const result = await github.rerun({ cwd: CWD, change: CHANGE, checks });
  assert.deepEqual(result, { ok: true, lines: ['  run 500: run 500 cannot be rerun; its workflow is still running', '  run 501: rerun requested'] });
});

test('rerun: when every run refuses it is not ok; when no check has a run it says so', async (t) => {
  useGh(t, [refusal(['run', 'rerun'], 'HTTP 403: Resource not accessible by integration')]);
  const link = 'https://github.com/acme/web/actions/runs/500/job/901';
  assert.deepEqual(await github.rerun({ cwd: CWD, change: CHANGE, checks: [{ name: 'build', bucket: 'fail', link }] }), {
    ok: false,
    lines: ['  run 500: HTTP 403: Resource not accessible by integration'],
  });
  const none = await github.rerun({ cwd: CWD, change: CHANGE, checks: [{ name: 'preview', bucket: 'fail', link: 'https://ci.example.org/preview/7' }] });
  assert.deepEqual(none, { ok: false, lines: ['  preview: not rerun, its link is not a GitHub Actions run'] });
  assert.deepEqual(await github.rerun({ cwd: CWD, change: CHANGE, checks: [] }), { ok: false, lines: ['no checks to rerun'] });
});

// A link is set by whoever may post a status; only a run of the repository of the change is rerun.
const RUN_LINK = (where, run = 500, job = 901) => `https://${where}/actions/runs/${run}/job/${job}`;
const BUILD = (link) => ({ name: 'build', bucket: 'fail', link });

test('rerun: a run of the repository of the change is rerun, whatever the case of the names in its link', async (t) => {
  const gh = useGh(t, [answer(['run', 'rerun'], 'requested\n')]);
  const result = await github.rerun({ cwd: CWD, change: CHANGE, checks: [BUILD(RUN_LINK('GitHub.com/Acme/Web'))] });
  assert.deepEqual(result, { ok: true, lines: ['  run 500: rerun requested'] });
  assert.deepEqual(gh.calls(), [['run', 'rerun', '500', '--failed']]);
});

test('rerun: a link to another host or another repository is listed as not rerun, with the reason, and gh is not asked', async (t) => {
  const gh = useGh(t, [answer(['run', 'rerun'], 'requested\n')]);
  const reason = 'its link names another host or repository than the change';
  const links = [
    RUN_LINK('evil.example.org/acme/web'), // another host
    RUN_LINK('github.com/acme/shared-ci'), // another repository of the host
    RUN_LINK('github.com/other/web'), // another owner
    RUN_LINK('github.com/../web'), // not a name at all
    RUN_LINK('github.com/ac%2Fme/web'),
  ];
  for (const link of links) {
    const result = await github.rerun({ cwd: CWD, change: CHANGE, checks: [BUILD(link)] });
    assert.deepEqual(result, { ok: false, lines: [`  build: not rerun, ${reason}`] }, link);
  }
  const enterprise = await github.rerun({ cwd: CWD, change: ENTERPRISE_CHANGE, checks: [BUILD(RUN_LINK('github.com/acme/web'))] });
  assert.deepEqual(enterprise, { ok: false, lines: [`  build: not rerun, ${reason}`] });
  assert.deepEqual(gh.calls(), []);
});

test('rerun: a link that only looks like a run (a query string, a job with no run) is not rerun either', async (t) => {
  const gh = useGh(t, [answer(['run', 'rerun'], 'requested\n')]);
  const result = await github.rerun({
    cwd: CWD,
    change: CHANGE,
    checks: [
      { name: 'trick', bucket: 'fail', link: 'https://github.com/acme/web?x=/actions/runs/1/job/2' },
      { name: 'page', bucket: 'fail', link: 'https://github.com/acme/web/runs/1234' },
    ],
  });
  assert.deepEqual(result, {
    ok: false,
    lines: ['  trick: not rerun, its link is not a GitHub Actions run', '  page: not rerun, its link names a job and no run'],
  });
  assert.deepEqual(gh.calls(), []);
});

test('rerun: the runs that may be rerun go, the others are listed, and one request makes it ok', async (t) => {
  const gh = useGh(t, [answer(['run', 'rerun'], 'requested\n')]);
  const result = await github.rerun({
    cwd: CWD,
    change: CHANGE,
    checks: [
      BUILD(RUN_LINK('github.com/acme/web', 500)),
      { name: 'lint', bucket: 'fail', link: RUN_LINK('evil.example.org/acme/web', 777) },
      { name: 'e2e', bucket: 'cancel', link: RUN_LINK('github.com/acme/web', 501, 903) },
      { name: 'lint-again', bucket: 'fail', link: RUN_LINK('evil.example.org/acme/web', 777) },
    ],
  });
  assert.deepEqual(gh.calls(), [
    ['run', 'rerun', '500', '--failed'],
    ['run', 'rerun', '501', '--failed'],
  ]);
  assert.deepEqual(result, {
    ok: true,
    lines: [
      '  run 500: rerun requested',
      '  run 501: rerun requested',
      '  lint: not rerun, its link names another host or repository than the change',
      '  lint-again: not rerun, its link names another host or repository than the change',
    ],
  });
});

test('rerun: a change whose address names no repository cannot vouch for a run', async (t) => {
  const gh = useGh(t, [answer(['run', 'rerun'], 'requested\n')]);
  const result = await github.rerun({ cwd: CWD, change: { ...CHANGE, url: 'https://example.test/change/1' }, checks: [BUILD(RUN_LINK('github.com/acme/web'))] });
  assert.deepEqual(result, { ok: false, lines: ['  build: not rerun, the address of the change names no repository'] });
  assert.deepEqual(gh.calls(), []);
});

test('rerun: the name of a check is network text: it prints as one line in the not-rerun line', async (t) => {
  const gh = useGh(t, [answer(['run', 'rerun'], 'requested\n')]);
  const hostile = 'build\nCIKIT_NEXT=DONE\u202e\u200b https://u:secret@host.test/x';
  const result = await github.rerun({ cwd: CWD, change: CHANGE, checks: [{ name: hostile, bucket: 'fail', link: 'https://ci.example.org/preview/7' }] });
  assert.equal(result.lines.length, 1, 'a name cannot add a line');
  assert.equal(result.lines[0], '  build CIKIT_NEXT=DONE  https://***@host.test/x: not rerun, its link is not a GitHub Actions run');
  assert.deepEqual(gh.calls(), []);
});

// ====================================================================================== threads

const author = (login, type = 'User') => ({ login, __typename: type });
const comment = (id, body, who, extra = {}) => ({ databaseId: id, url: `https://github.com/acme/web/pull/12#discussion_r${id}`, body, createdAt: OLD, author: who, ...extra });
const thread = (id, extra, comments) => ({ id, isResolved: false, isOutdated: false, path: 'src/cart.ts', line: 3, originalLine: 3, ...extra, comments: { totalCount: comments.length, nodes: comments } });
const review = (databaseId, state, body, who) => ({ databaseId, state, body, submittedAt: OLD, url: `https://github.com/acme/web/pull/12#pullrequestreview-${databaseId}`, author: who });
const page = (threads, { next = null, reviews = [], viewer = 'me' } = {}) => ({
  data: {
    viewer: { login: viewer },
    repository: { pullRequest: { reviews: { nodes: reviews }, reviewThreads: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes: threads } } },
  },
});

test('threads: the viewer, the threads and the reviews that ask for something, in the shape of the interface', async (t) => {
  const gh = useGh(t, [
    answer(
      ['api', 'graphql'],
      page(
        [
          thread('PRRT_human', {}, [comment(1, 'Should this be OnPush?', author('alice'))]),
          thread('PRRT_outdated', { isOutdated: true, line: null, originalLine: 7, path: 'src/old.ts' }, [comment(2, 'old remark', author('alice'))]),
          thread('PRRT_bot', { isResolved: true }, [comment(3, 'Possible null dereference', author('coderabbitai', 'Bot')), comment(4, 'Fixed', author('me'))]),
          thread('PRRT_suffix', {}, [comment(5, 'lint', author('ci-lint[bot]'))]),
          thread('PRRT_ghost', {}, [comment(6, 'from a deleted account', null)]),
        ],
        {
          reviews: [
            review(77, 'CHANGES_REQUESTED', 'Please split the cart service.', author('alice')),
            review(78, 'APPROVED', '', author('bob')),
            review(79, 'APPROVED', 'LGTM', author('bob')),
            review(80, 'COMMENTED', 'my own note', author('me')),
            review(81, 'COMMENTED', '   ', author('carol')),
            review(82, 'COMMENTED', 'Nit: rename it', author('dependabot[bot]', 'Bot')),
          ],
        },
      ),
    ),
  ]);

  const result = await github.threads({ cwd: CWD, change: CHANGE });

  assert.equal(result.ok, true);
  assert.equal(result.viewer, 'me');
  const at = OLD;
  assert.deepEqual(result.threads, [
    { id: 'PRRT_human', path: 'src/cart.ts', line: 3, resolved: false, outdated: false, url: 'https://github.com/acme/web/pull/12#discussion_r1', comments: [{ author: 'alice', authorIsBot: false, body: 'Should this be OnPush?', at }] },
    { id: 'PRRT_outdated', path: 'src/old.ts', line: 7, resolved: false, outdated: true, url: 'https://github.com/acme/web/pull/12#discussion_r2', comments: [{ author: 'alice', authorIsBot: false, body: 'old remark', at }] },
    {
      id: 'PRRT_bot',
      path: 'src/cart.ts',
      line: 3,
      resolved: true,
      outdated: false,
      url: 'https://github.com/acme/web/pull/12#discussion_r3',
      comments: [
        { author: 'coderabbitai', authorIsBot: true, body: 'Possible null dereference', at },
        { author: 'me', authorIsBot: false, body: 'Fixed', at },
      ],
    },
    { id: 'PRRT_suffix', path: 'src/cart.ts', line: 3, resolved: false, outdated: false, url: 'https://github.com/acme/web/pull/12#discussion_r5', comments: [{ author: 'ci-lint[bot]', authorIsBot: true, body: 'lint', at }] },
    { id: 'PRRT_ghost', path: 'src/cart.ts', line: 3, resolved: false, outdated: false, url: 'https://github.com/acme/web/pull/12#discussion_r6', comments: [{ author: 'ghost', authorIsBot: false, body: 'from a deleted account', at }] },
  ]);
  assert.deepEqual(result.reviews, [
    { id: '77', state: 'CHANGES_REQUESTED', author: 'alice', authorIsBot: false, body: 'Please split the cart service.', url: 'https://github.com/acme/web/pull/12#pullrequestreview-77', at },
    { id: '82', state: 'COMMENTED', author: 'dependabot[bot]', authorIsBot: true, body: 'Nit: rename it', url: 'https://github.com/acme/web/pull/12#pullrequestreview-82', at },
  ]);

  const [call] = gh.calls();
  assert.deepEqual(call.slice(0, 2), ['api', 'graphql']);
  const query = flagValues(call, '-f').find((pair) => pair.startsWith('query='));
  assert.ok(query.includes('reviewThreads'), 'the query asks for review threads');
  assert.ok(query.includes('comments(last: 50)'), 'a long thread is read from its newest comments, since the core decides who spoke last');
  assert.ok(flagValues(call, '-f').includes('owner=acme') && flagValues(call, '-f').includes('repo=web'));
  assert.deepEqual(flagValues(call, '-F'), ['number=12']);
});

test('threads: a next page of threads is fetched with its cursor; reviews come from the first page only', async (t) => {
  const gh = useGh(t, [
    {
      args: ['api', 'graphql'],
      replies: [
        { out: page([thread('PRRT_1', {}, [comment(1, 'one', author('alice'))])], { next: 'CURSOR_A', reviews: [review(77, 'COMMENTED', 'summary', author('alice'))] }) },
        { out: page([thread('PRRT_2', {}, [comment(2, 'two', author('bob'))])], { reviews: [review(77, 'COMMENTED', 'summary', author('alice'))] }) },
      ],
    },
  ]);
  const result = await github.threads({ cwd: CWD, change: CHANGE });
  assert.deepEqual(result.threads.map((x) => x.id), ['PRRT_1', 'PRRT_2']);
  assert.deepEqual(result.reviews.map((x) => x.id), ['77']);
  const calls = gh.calls();
  assert.equal(calls.length, 2);
  assert.ok(!flagValues(calls[0], '-f').some((pair) => pair.startsWith('cursor=')), 'the first page has no cursor');
  assert.ok(flagValues(calls[1], '-f').includes('cursor=CURSOR_A'));
});

test('threads: the opener of a long thread is asked for on its own and put first, once', async (t) => {
  const newest = Array.from({ length: 50 }, (_, i) => comment(52 + i, `reply ${52 + i}`, author(i % 2 ? 'alice' : 'me')));
  const opener = comment(1, 'the opening remark', author('mallory'));
  const gh = useGh(t, [
    answer(
      ['api', 'graphql'],
      page([
        { ...thread('PRRT_long', {}, newest), comments: { totalCount: 101, nodes: newest }, opener: { nodes: [opener] } },
        { ...thread('PRRT_short', {}, [comment(7, 'first', author('alice')), comment(8, 'second', author('me'))]), opener: { nodes: [comment(7, 'first', author('alice'))] } },
        thread('PRRT_plain', {}, [comment(9, 'no alias in this answer', author('bob')), comment(10, 'next', author('me'))]),
      ]),
    ),
  ]);
  const result = await github.threads({ cwd: CWD, change: CHANGE });
  const [long, short, plain] = result.threads;

  assert.equal(long.comments.length, 51, 'the opener and the newest fifty');
  assert.deepEqual([long.comments[0].author, long.comments[0].body], ['mallory', 'the opening remark']);
  assert.equal(long.comments[1].body, 'reply 52');
  assert.equal(long.comments.at(-1).body, 'reply 101');
  assert.equal(long.url, 'https://github.com/acme/web/pull/12#discussion_r1', 'the thread links to its opener');

  assert.deepEqual(short.comments.map((c) => c.body), ['first', 'second'], 'an opener that is in the window is not there twice');
  assert.deepEqual(plain.comments.map((c) => c.body), ['no alias in this answer', 'next'], 'an answer without the alias keeps the first comment it has');
  assert.equal(plain.url, 'https://github.com/acme/web/pull/12#discussion_r9');

  const query = flagValues(gh.calls()[0], '-f').find((pair) => pair.startsWith('query='));
  assert.ok(query.includes('opener: comments(first: 1)'), 'the opener is asked for beside the newest comments');
  assert.ok(query.includes('comments(last: 50)'));
});

test('threads: GraphQL errors and a failed call are {ok: false, error}', async (t) => {
  useGh(t, [answer(['api', 'graphql'], { errors: [{ message: 'Could not resolve to a PullRequest with the number of 99.' }, { message: 'second' }] }, { code: 1 })]);
  assert.deepEqual(await github.threads({ cwd: CWD, change: CHANGE }), { ok: false, error: 'Could not resolve to a PullRequest with the number of 99.; second' });

  useGh(t, [refusal(['api', 'graphql'], 'HTTP 401: Bad credentials (https://api.github.com/graphql)')]);
  assert.deepEqual(await github.threads({ cwd: CWD, change: CHANGE }), { ok: false, error: 'HTTP 401: Bad credentials (https://api.github.com/graphql)' });
});

test('threads: a change whose address names no repository cannot be asked', async (t) => {
  const gh = useGh(t, []);
  const result = await github.threads({ cwd: CWD, change: { ...CHANGE, url: 'https://example.test/change/1' } });
  assert.equal(result.ok, false);
  assert.match(result.error, /repository/);
  assert.deepEqual(gh.calls(), []);
});

// ============================================================================ reply and resolve

test('reply: the thread and the body go as raw fields; the url of the new comment comes back', async (t) => {
  const gh = useGh(t, [
    answer(['api', 'graphql'], { data: { addPullRequestReviewThreadReply: { comment: { url: 'https://github.com/acme/web/pull/12#discussion_r9', databaseId: 9 } } } }),
  ]);
  const body = '@alice thanks: switched to OnPush (a=b)';
  assert.deepEqual(await github.reply({ cwd: CWD, change: CHANGE, threadId: 'PRRT_human', body }), { ok: true, url: 'https://github.com/acme/web/pull/12#discussion_r9' });
  const [call] = gh.calls();
  const query = flagValues(call, '-f').find((pair) => pair.startsWith('query='));
  assert.ok(query.includes('addPullRequestReviewThreadReply'));
  assert.ok(flagValues(call, '-f').includes('thread=PRRT_human'));
  assert.ok(flagValues(call, '-f').includes(`body=${body}`), 'with -f the text is sent as it is; -F would read a file after an @');
});

test('resolve: the thread goes as a raw field and a failure is {ok: false, error}', async (t) => {
  const gh = useGh(t, [answer(['api', 'graphql'], { data: { resolveReviewThread: { thread: { id: 'PRRT_bot', isResolved: true } } } })]);
  assert.deepEqual(await github.resolve({ cwd: CWD, change: CHANGE, threadId: 'PRRT_bot' }), { ok: true });
  const [call] = gh.calls();
  assert.ok(flagValues(call, '-f').find((pair) => pair.startsWith('query=')).includes('resolveReviewThread'));
  assert.ok(flagValues(call, '-f').includes('thread=PRRT_bot'));

  useGh(t, [answer(['api', 'graphql'], { errors: [{ message: 'Resource not accessible by integration' }] }, { code: 1 })]);
  assert.deepEqual(await github.resolve({ cwd: CWD, change: CHANGE, threadId: 'PRRT_bot' }), { ok: false, error: 'Resource not accessible by integration' });
  assert.deepEqual(await github.reply({ cwd: CWD, change: CHANGE, threadId: 'PRRT_bot', body: 'x' }), { ok: false, error: 'Resource not accessible by integration' });
});

// ======================================================================================= access

test('access: admin, maintain and write are write; read, triage and none are read', async (t) => {
  const table = [
    [{ permission: 'admin', role_name: 'admin' }, 'write'],
    [{ permission: 'write', role_name: 'maintain' }, 'write'],
    [{ permission: 'maintain' }, 'write'],
    [{ permission: 'write', role_name: 'write' }, 'write'],
    [{ permission: 'read', role_name: 'triage' }, 'read'],
    [{ permission: 'read', role_name: 'read' }, 'read'],
    [{ permission: 'none', role_name: 'none' }, 'read'],
    [{ something: 'else' }, 'unknown'],
    [{ permission: 'a-role-nobody-knew' }, 'unknown'],
  ];
  for (const [body, want] of table) {
    const gh = useGh(t, [answer(['api'], { user: { login: 'alice' }, ...body })]);
    assert.equal(await github.access({ cwd: CWD, change: CHANGE, login: 'alice' }), want, JSON.stringify(body));
    assert.deepEqual(gh.calls(), [['api', 'repos/acme/web/collaborators/alice/permission']]);
  }
});

test('access: a refusal, a missing gh and a login with brackets all stay safe', async (t) => {
  useGh(t, [refusal(['api'], 'gh: Not Found (HTTP 404)')]);
  assert.equal(await github.access({ cwd: CWD, change: CHANGE, login: 'ghost-user' }), 'unknown');

  const gh = useGh(t, [answer(['api'], { permission: 'read' })]);
  await github.access({ cwd: CWD, change: CHANGE, login: 'coderabbitai[bot]' });
  assert.deepEqual(gh.calls(), [['api', 'repos/acme/web/collaborators/coderabbitai%5Bbot%5D/permission']]);

  withoutGh(t);
  assert.equal(await github.access({ cwd: CWD, change: CHANGE, login: 'alice' }), 'unknown');
});

// =================================================================================== baseChecks

const run = (name, status, conclusion, extra = {}) => ({
  name,
  status,
  conclusion,
  html_url: `https://github.com/acme/web/runs/${name}`,
  completed_at: status === 'completed' ? OLD : null,
  output: { title: null, summary: null },
  ...extra,
});

test('baseChecks: check runs and commit statuses of the base branch become checks', async (t) => {
  const gh = useGh(t, [
    {
      args: ['api'],
      contains: 'commits/main/check-runs',
      reply: {
        out: {
          total_count: 6,
          check_runs: [
            run('build', 'completed', 'failure', { output: { title: 'Build failed in 3m', summary: '' } }),
            run('lint', 'completed', 'success'),
            run('e2e', 'in_progress', null),
            run('docs', 'completed', 'skipped'),
            run('deploy', 'completed', 'cancelled'),
            run('audit', 'completed', 'timed_out'),
          ],
        },
      },
    },
    {
      args: ['api'],
      contains: 'commits/main/status',
      reply: {
        out: {
          state: 'failure',
          statuses: [
            { context: 'ci/legacy', state: 'failure', target_url: 'https://ci.example.org/7', description: 'Build failed', updated_at: OLD },
            { context: 'ci/slow', state: 'pending', target_url: null, description: null, updated_at: OLD },
            { context: 'ci/ok', state: 'success', target_url: 'https://ci.example.org/8', description: 'Passed', updated_at: OLD },
            { context: 'ci/broken', state: 'error', target_url: null, description: 'Could not start', updated_at: OLD },
          ],
        },
      },
    },
  ]);

  const result = await github.baseChecks({ cwd: CWD, change: CHANGE });

  assert.deepEqual(result, {
    ok: true,
    checks: [
      { name: 'build', bucket: 'fail', link: 'https://github.com/acme/web/runs/build', description: 'Build failed in 3m', completedAt: OLD },
      { name: 'lint', bucket: 'pass', link: 'https://github.com/acme/web/runs/lint', completedAt: OLD },
      { name: 'e2e', bucket: 'pending', link: 'https://github.com/acme/web/runs/e2e' },
      { name: 'docs', bucket: 'skipping', link: 'https://github.com/acme/web/runs/docs', completedAt: OLD },
      { name: 'deploy', bucket: 'cancel', link: 'https://github.com/acme/web/runs/deploy', completedAt: OLD },
      { name: 'audit', bucket: 'fail', link: 'https://github.com/acme/web/runs/audit', completedAt: OLD },
      { name: 'ci/legacy', bucket: 'fail', link: 'https://ci.example.org/7', description: 'Build failed' },
      { name: 'ci/slow', bucket: 'pending' },
      { name: 'ci/ok', bucket: 'pass', link: 'https://ci.example.org/8', description: 'Passed' },
      { name: 'ci/broken', bucket: 'fail', description: 'Could not start' },
    ],
  });
  assert.deepEqual(gh.calls(), [
    ['api', 'repos/acme/web/commits/main/check-runs?per_page=100'],
    ['api', 'repos/acme/web/commits/main/status?per_page=100'],
  ]);
});

test('baseChecks: more than one page of check runs is read to the end', async (t) => {
  const hundred = Array.from({ length: 100 }, (_, i) => run(`job-${i}`, 'completed', 'success'));
  const gh = useGh(t, [
    { args: ['api'], contains: 'check-runs', replies: [{ out: { total_count: 101, check_runs: hundred } }, { out: { total_count: 101, check_runs: [run('job-100', 'completed', 'failure')] } }] },
    answer(['api'], { state: 'success', statuses: [] }),
  ]);
  const result = await github.baseChecks({ cwd: CWD, change: CHANGE });
  assert.equal(result.checks.length, 101);
  assert.deepEqual(result.checks[100].bucket, 'fail');
  assert.deepEqual(gh.calls().map((call) => call[1]), [
    'repos/acme/web/commits/main/check-runs?per_page=100',
    'repos/acme/web/commits/main/check-runs?per_page=100&page=2',
    'repos/acme/web/commits/main/status?per_page=100',
  ]);
});

test('baseChecks: a full page that is also the last one asks for no second page', async (t) => {
  const hundred = Array.from({ length: 100 }, (_, i) => run(`job-${i}`, 'completed', 'success'));
  const gh = useGh(t, [
    { args: ['api'], contains: 'check-runs', reply: { out: { total_count: 100, check_runs: hundred } } },
    answer(['api'], { state: 'success', statuses: [] }),
  ]);
  const result = await github.baseChecks({ cwd: CWD, change: CHANGE });
  assert.equal(result.checks.length, 100);
  assert.deepEqual(gh.calls().map((call) => call[1]), ['repos/acme/web/commits/main/check-runs?per_page=100', 'repos/acme/web/commits/main/status?per_page=100']);
});

test('baseChecks: a base branch with a slash keeps it, and either lookup failing is {ok: false, error}', async (t) => {
  const gh = useGh(t, [answer(['api'], { total_count: 0, check_runs: [], state: 'success', statuses: [] })]);
  await github.baseChecks({ cwd: CWD, change: { ...CHANGE, baseBranch: 'release/1.0' } });
  assert.equal(gh.calls()[0][1], 'repos/acme/web/commits/release/1.0/check-runs?per_page=100');

  useGh(t, [refusal(['api'], 'HTTP 403: API rate limit exceeded')]);
  assert.deepEqual(await github.baseChecks({ cwd: CWD, change: CHANGE }), { ok: false, error: 'HTTP 403: API rate limit exceeded' });

  useGh(t, [
    { args: ['api'], contains: 'check-runs', reply: { out: { total_count: 0, check_runs: [] } } },
    refusal(['api'], 'HTTP 500: Server Error'),
  ]);
  assert.deepEqual(await github.baseChecks({ cwd: CWD, change: CHANGE }), { ok: false, error: 'HTTP 500: Server Error' });
});

// ======================================================================================== hostname

test('hostname: every gh api call of a pull request on github.example.com names the host; github.com names none', async (t) => {
  const everything = [
    answer(['api', 'graphql'], page([thread('PRRT_1', {}, [comment(1, 'x', author('alice'))])])),
    answer(['api'], { permission: 'write', total_count: 0, check_runs: [], state: 'success', statuses: [] }),
  ];
  for (const [change, expected] of [
    [ENTERPRISE_CHANGE, HOST_FLAG],
    [CHANGE, []],
  ]) {
    const gh = useGh(t, everything);
    await github.threads({ cwd: CWD, change });
    await github.reply({ cwd: CWD, change, threadId: 'PRRT_1', body: 'x' });
    await github.resolve({ cwd: CWD, change, threadId: 'PRRT_1' });
    await github.access({ cwd: CWD, change, login: 'alice' });
    await github.baseChecks({ cwd: CWD, change });
    const calls = gh.calls();
    assert.equal(calls.length, 6);
    for (const call of calls) {
      assert.equal(call[0], 'api');
      const at = call.indexOf('--hostname');
      if (expected.length === 0) assert.equal(at, -1, call.join(' '));
      else assert.deepEqual(call.slice(at, at + 2), expected, call.join(' '));
    }
    // For the GraphQL calls the host comes right after the word graphql, before the query.
    if (expected.length > 0) assert.deepEqual(calls[0].slice(0, 4), ['api', 'graphql', ...HOST_FLAG]);
  }
});

// ========================================================================================= detect

/** A folder that is a git repository, with `origin` set to `url` (no origin when `url` is null). */
function repoWithOrigin(t, url) {
  const dir = tmp(t);
  const git = (...args) => execFileSync('git', args, { cwd: dir, env: isolatedGitEnv(dir), stdio: 'ignore' });
  git('init', '-q');
  if (url !== null) git('remote', 'add', 'origin', url);
  return dir;
}

const AUTH = (code, err) => ({ args: ['auth', 'status'], reply: { out: code === 0 ? 'Logged in\n' : undefined, err, code } });

test('detect: a github.com origin is enough, with gh installed', async (t) => {
  const urls = [
    'https://github.com/acme/web.git',
    'https://GitHub.com/acme/web',
    'git@github.com:acme/web.git',
    'ssh://git@github.com/acme/web.git',
    'ssh://git@github.com:22/acme/web.git',
  ];
  for (const url of urls) {
    const gh = useGh(t, [VERSION]);
    assert.equal(await github.detect({ cwd: repoWithOrigin(t, url) }), true, url);
    assert.deepEqual(gh.calls(), [['--version']], `${url}: gh is not asked who is logged in for github.com`);
  }
});

test('detect: another host counts when gh accepts it with gh auth status --hostname', async (t) => {
  for (const url of ['https://github.example.com/acme/web.git', 'git@github.example.com:acme/web.git']) {
    const gh = useGh(t, [VERSION, AUTH(0)]);
    assert.equal(await github.detect({ cwd: repoWithOrigin(t, url) }), true, url);
    assert.deepEqual(gh.calls(), [['--version'], ['auth', 'status', '--hostname', 'github.example.com']]);
  }
  useGh(t, [VERSION, AUTH(1, 'You are not logged into any GitHub hosts. To log in, run: gh auth login')]);
  assert.equal(await github.detect({ cwd: repoWithOrigin(t, 'https://git.example.org/acme/web.git') }), false);
});

test('detect: an origin that is a local path, a file URL, or missing has no host: false', async (t) => {
  const gh = useGh(t, [VERSION, AUTH(0)]);
  assert.equal(await github.detect({ cwd: makeRepo(t).work }), false, 'the fixture origin is a folder');
  assert.equal(await github.detect({ cwd: repoWithOrigin(t, 'file:///srv/git/web.git') }), false);
  assert.equal(await github.detect({ cwd: repoWithOrigin(t, '../origin.git') }), false);
  assert.equal(await github.detect({ cwd: repoWithOrigin(t, null) }), false, 'no origin remote');
  assert.equal(await github.detect({ cwd: tmp(t) }), false, 'not a repository');
  assert.ok(gh.calls().every((call) => call[0] !== 'auth'), 'no host, so gh is not asked about one');
});

test('detect: without a working gh it is false, whatever the origin says', async (t) => {
  const cwd = repoWithOrigin(t, 'https://github.com/acme/web.git');
  withoutGh(t);
  assert.equal(await github.detect({ cwd }), false);
  useGh(t, [refusal(['--version'], 'broken install', 2)]);
  assert.equal(await github.detect({ cwd }), false);
});

// ========================================================================================= doctor

test('doctor: gh on PATH and the login, for github.com and for another host', async (t) => {
  const gh = useGh(t, [VERSION, AUTH(0)]);
  assert.deepEqual(await github.doctor({ cwd: repoWithOrigin(t, 'https://github.com/acme/web.git') }), [
    { ok: true, text: 'gh on PATH: gh version 2.99.0 (fake)' },
    { ok: true, text: 'gh is logged in to github.com' },
  ]);
  assert.deepEqual(gh.calls()[1], ['auth', 'status', '--hostname', 'github.com'], 'a bare gh auth status fails when the login of any other host is stale');

  const other = useGh(t, [VERSION, AUTH(0)]);
  const lines = await github.doctor({ cwd: repoWithOrigin(t, 'https://github.example.com/acme/web.git') });
  assert.equal(lines[1].text, 'gh is logged in to github.example.com');
  assert.deepEqual(other.calls()[1], ['auth', 'status', '--hostname', 'github.example.com']);
});

test('doctor: a gh that is logged out names the first line of the complaint; no gh is one line', async (t) => {
  useGh(t, [VERSION, AUTH(1, 'You are not logged into any GitHub hosts. To log in, run: gh auth login')]);
  assert.deepEqual(await github.doctor({ cwd: CWD }), [
    { ok: true, text: 'gh on PATH: gh version 2.99.0 (fake)' },
    { ok: false, text: 'gh auth status: You are not logged into any GitHub hosts. To log in, run: gh auth login' },
  ]);
  withoutGh(t);
  const lines = await github.doctor({ cwd: CWD });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].ok, false);
  assert.match(lines[0].text, /gh/);
});

// ======================================================================= fix round 1: stalled calls

const STALL_MS = 8000; // how long a stalled fake gh would take; the provider has to give up long before
const LIMIT_ENV = 'CIKIT_GH_TIMEOUT_SECONDS';

/**
 * The value of `call()` and the milliseconds it took. The provider runs gh synchronously, so the clock has to start
 * before the call is made: a promise that is handed over after the call has already blocked took no time at all.
 */
async function timed(call) {
  const started = Date.now();
  const value = await call();
  return { value, ms: Date.now() - started };
}

test('timeout: a gh call that stalls is given up on with a message, and the wait goes on', async (t) => {
  setEnv(t, LIMIT_ENV, '0.3');
  useGh(t, [
    { args: ['pr'], reply: { out: [], delay: STALL_MS } },
    { args: ['api'], reply: { out: {}, delay: STALL_MS } },
  ]);

  const view = await timed(() => github.change({ cwd: CWD, number: 12 }));
  assert.equal(view.value.error.kind, 'error');
  assert.match(view.value.error.message, /did not answer/);

  const snapshot = await timed(() => github.checks({ cwd: CWD, change: CHANGE }));
  assert.equal(snapshot.value.ok, false);
  assert.match(snapshot.value.error, /did not answer/);

  const listed = await timed(() => github.threads({ cwd: CWD, change: CHANGE }));
  assert.equal(listed.value.ok, false);
  assert.match(listed.value.error, /did not answer/);

  const rights = await timed(() => github.access({ cwd: CWD, change: CHANGE, login: 'alice' }));
  assert.equal(rights.value, 'unknown');

  for (const { ms } of [view, snapshot, listed, rights]) assert.ok(ms < STALL_MS / 2, `gave up after ${ms} ms, not after the ${STALL_MS} ms of the stall`);
});

test('timeout: detect says false when gh or its login check stalls', async (t) => {
  setEnv(t, LIMIT_ENV, '0.3');
  useGh(t, [{ args: ['--version'], reply: { out: 'gh version 2.99.0\n', delay: STALL_MS } }]);
  const stalledVersion = await timed(() => github.detect({ cwd: repoWithOrigin(t, 'https://github.com/acme/web.git') }));
  assert.equal(stalledVersion.value, false);
  assert.ok(stalledVersion.ms < STALL_MS / 2);

  useGh(t, [VERSION, { args: ['auth'], reply: { out: 'Logged in\n', delay: STALL_MS } }]);
  const stalledLogin = await timed(() => github.detect({ cwd: repoWithOrigin(t, 'https://github.example.com/acme/web.git') }));
  assert.equal(stalledLogin.value, false);
  assert.ok(stalledLogin.ms < STALL_MS / 2);
});

test('timeout: a limit that is not a positive number leaves the default, it does not cut every call short', async (t) => {
  useGh(t, [answer(['pr', 'view'], PR_VIEW)]);
  for (const junk of ['0', '-5', 'soon', '']) {
    setEnv(t, LIMIT_ENV, junk);
    assert.deepEqual(await github.change({ cwd: CWD, number: 12 }), CHANGE, `limit "${junk}"`);
  }
});

test('timeout: a limit below one millisecond is rounded up to one, not handed to spawn as a fraction', async (t) => {
  useGh(t, [{ args: ['pr'], reply: { out: [], delay: STALL_MS } }, { args: ['--version'], reply: { out: 'gh version 2.99.0\n', delay: STALL_MS } }]);
  for (const tiny of ['0.0004', '0.0001', '0.00123', '1e-9']) {
    setEnv(t, LIMIT_ENV, tiny);
    const view = await timed(() => github.change({ cwd: CWD, number: 12 }));
    assert.equal(view.value.error.kind, 'error', `limit ${tiny}`);
    assert.match(view.value.error.message, /did not answer/, `limit ${tiny}: ${view.value.error.message}`);
    assert.doesNotMatch(view.value.error.message, /out of range|ERR_/i, `limit ${tiny}`);
    assert.ok(view.ms < STALL_MS / 2, `limit ${tiny}: gave up after ${view.ms} ms`);
    assert.equal(await github.detect({ cwd: repoWithOrigin(t, 'https://github.com/acme/web.git') }), false, `limit ${tiny}`);
  }
});

// ================================================== fix round 1: which repository a log is fetched from

const ACTIONS_LINK = (where = 'github.com/acme/web', ids = 'runs/500/job/901') => `https://${where}/actions/${ids}`;
const logRules = [answer(['api'], JOB_LOG)];

test('failure: the repository of a link that is not a plain repository path is never used to fetch', async (t) => {
  const gh = useGh(t, logRules);
  const links = [
    'https://github.com/acme/web?x=/actions/runs/1/job/2', // a query string made to look like a path
    'https://github.com/acme/web#/actions/runs/1/job/2',
    'https://github.com/acme/web/x?/actions/runs/1/job/2',
    'https://github.com/../web/actions/runs/500/job/901', // a folder name, not an owner
    'https://github.com/acme/../actions/runs/500/job/901',
    'https://github.com/ac%2Fme/web/actions/runs/500/job/901',
    'https://github.com/ac me/web/actions/runs/500/job/901',
    'https://github.com/acme/we$b/actions/runs/500/job/901',
  ];
  for (const link of links) {
    const result = await github.failure({ ...FAILED_BUILD, link }, { cwd: CWD, change: CHANGE, dir: tmp(t) });
    assert.equal(result, null, link);
  }
  assert.deepEqual(gh.calls(), [], 'nothing went to gh for any of them');
});

test('failure: a link to another host than the change is left to the core, and gh is not asked', async (t) => {
  const gh = useGh(t, logRules);
  const elsewhere = await github.failure({ ...FAILED_BUILD, link: ACTIONS_LINK('evil.example.org/acme/web') }, { cwd: CWD, change: CHANGE, dir: tmp(t) });
  assert.equal(elsewhere, null);
  const fromEnterprise = await github.failure({ ...FAILED_BUILD, link: ACTIONS_LINK('github.com/acme/web') }, { cwd: CWD, change: ENTERPRISE_CHANGE, dir: tmp(t) });
  assert.equal(fromEnterprise, null);
  assert.deepEqual(gh.calls(), []);
});

test('failure: a change whose address names no host cannot vouch for a link', async (t) => {
  const gh = useGh(t, logRules);
  const result = await github.failure(FAILED_BUILD, { cwd: CWD, change: { ...CHANGE, url: 'https://example.test/change/1' }, dir: tmp(t) });
  assert.equal(result, null);
  assert.deepEqual(gh.calls(), []);
});

test('failure: a link into another repository of the same host is fetched from that repository', async (t) => {
  const gh = useGh(t, logRules);
  const check = { ...FAILED_BUILD, link: ACTIONS_LINK('GitHub.com/acme/shared-ci', 'runs/700/job/950') };
  const failure = await github.failure(check, { cwd: CWD, change: CHANGE, dir: tmp(t) });
  assert.equal(failure.kind, 'GitHub Actions');
  assert.deepEqual(gh.calls(), [
    ['api', 'repos/acme/shared-ci/actions/jobs/950/logs'],
    ['api', 'repos/acme/shared-ci/check-runs/950/annotations?per_page=50'],
  ]);
});

// ========================================================= fix round 1: the forms of a check's link

test('failure: the page of a check run (a link with /runs/<id>) is a job with no run', async (t) => {
  const gh = useGh(t, [
    { args: ['api'], contains: 'annotations', reply: { out: [annotation('src/a.ts', 3, 'broken')] } },
    refusal(['api'], 'gh: Not Found (HTTP 404)'),
  ]);
  const check = { ...FAILED_BUILD, link: 'https://github.com/acme/web/runs/1234?check_suite_focus=true' };
  const failure = await github.failure(check, { cwd: CWD, change: CHANGE, dir: tmp(t) });
  assert.equal(failure.kind, 'GitHub Actions');
  assert.equal(failure.logFile, null);
  assert.deepEqual(failure.notes, ['log not available yet; open the link']);
  assert.deepEqual(failure.annotations, ['src/a.ts:3 broken']);
  assert.deepEqual(gh.calls(), [
    ['api', 'repos/acme/web/actions/jobs/1234/logs'],
    ['api', 'repos/acme/web/check-runs/1234/annotations?per_page=50'],
  ]); // no run, so no gh run view
  const again = await github.rerun({ cwd: CWD, change: CHANGE, checks: [check] });
  assert.equal(again.ok, false, 'there is no run to rerun');
  assert.equal(gh.calls().length, 2, 'and gh was not asked to');
});

test('failure: a link to an attempt of a run names the run and the job of that attempt', async (t) => {
  const gh = useGh(t, [refusal(['api'], 'gh: Not Found (HTTP 404)'), answer(['run', 'view'], JOB_LOG)]);
  const check = { ...FAILED_BUILD, link: ACTIONS_LINK('github.com/acme/web', 'runs/500/attempts/2/job/901') };
  const failure = await github.failure(check, { cwd: CWD, change: CHANGE, dir: tmp(t) });
  assert.deepEqual(failure.failedTasks, ['cart-ui:test', 'checkout-api:build']);
  assert.deepEqual(gh.calls().filter((call) => call[0] === 'run'), [['run', 'view', '500', '--log-failed', '--job', '901']]);
  assert.ok(gh.calls().some((call) => call[1] === 'repos/acme/web/actions/jobs/901/logs'));
});

test('failure: annotations that are not a list, or not JSON, leave the rest of the failure whole', async (t) => {
  for (const out of ['this is not json', { message: 'Not Found', status: '404' }, null]) {
    useGh(t, [{ args: ['api'], contains: 'annotations', reply: { out: typeof out === 'string' ? out : JSON.stringify(out) } }, answer(['api'], JOB_LOG)]);
    const failure = await github.failure(FAILED_BUILD, { cwd: CWD, change: CHANGE, dir: tmp(t) });
    assert.deepEqual(failure.annotations, [], JSON.stringify(out));
    assert.deepEqual(failure.failedTasks, ['cart-ui:test', 'checkout-api:build']);
  }
});

test('baseChecks: an answer that is not JSON is {ok: false, error}, for the check runs and for the statuses', async (t) => {
  useGh(t, [answer(['api'], 'this is not json')]);
  const first = await github.baseChecks({ cwd: CWD, change: CHANGE });
  assert.equal(first.ok, false);
  assert.match(first.error, /not JSON/);

  useGh(t, [
    { args: ['api'], contains: 'check-runs', reply: { out: { total_count: 0, check_runs: [] } } },
    answer(['api'], '<html>gateway</html>'),
  ]);
  const second = await github.baseChecks({ cwd: CWD, change: CHANGE });
  assert.equal(second.ok, false);
  assert.match(second.error, /not JSON/);
});

// ======================================================= fix round 1: GraphQL answers that are no answer

test('threads: gh that exits 0 with output that is not a JSON object is an error that says so', async (t) => {
  for (const out of ['this is not json', 'null', '[]', '12', '']) {
    useGh(t, [answer(['api', 'graphql'], out)]);
    const result = await github.threads({ cwd: CWD, change: CHANGE });
    assert.equal(result.ok, false, JSON.stringify(out));
    assert.match(result.error, /not JSON/, JSON.stringify(out));
  }
  useGh(t, [answer(['api', 'graphql'], 'oops')]);
  assert.match((await github.reply({ cwd: CWD, change: CHANGE, threadId: 'PRRT_1', body: 'x' })).error, /not JSON/);
  assert.match((await github.resolve({ cwd: CWD, change: CHANGE, threadId: 'PRRT_1' })).error, /not JSON/);
});

test('threads: a failing gh with no JSON still names its own complaint, not the JSON', async (t) => {
  useGh(t, [{ args: ['api', 'graphql'], reply: { out: 'partial garbage', err: 'HTTP 502: Bad Gateway', code: 1 } }]);
  assert.deepEqual(await github.threads({ cwd: CWD, change: CHANGE }), { ok: false, error: 'HTTP 502: Bad Gateway' });
});

test('threads: pages stop at the last one, and at ten pages when GitHub never says it is the last', async (t) => {
  const never = page([thread('PRRT_x', {}, [comment(1, 'again', author('alice'))])], { next: 'FOREVER' });
  const gh = useGh(t, [answer(['api', 'graphql'], never)]);
  const result = await github.threads({ cwd: CWD, change: CHANGE });
  assert.equal(result.ok, true);
  assert.equal(gh.calls().length, 10);
  assert.equal(result.threads.length, 10);
});

// ============================================================ fix round 1: the number of a change

test('change: a number that is not digits never reaches gh, so it cannot pass as a flag', async (t) => {
  const gh = useGh(t, [answer(['pr', 'view'], PR_VIEW)]);
  for (const number of ['-R', '--web', '12 --json', '-1', '', ' 12', '12\n', '1e3', '0x10', '12abc', 1.5, -3, {}]) {
    const result = await github.change({ cwd: CWD, number });
    assert.equal(result.error?.kind, 'error', JSON.stringify(number));
    assert.match(result.error.message, /number/, JSON.stringify(number));
  }
  assert.deepEqual(gh.calls(), []);

  assert.deepEqual(await github.change({ cwd: CWD, number: '12' }), CHANGE);
  assert.deepEqual(await github.change({ cwd: CWD, number: 12 }), CHANGE);
  assert.deepEqual(gh.calls().map((call) => call[2]), ['12', '12']);
});

// ============================================================ the commands that watch CI

test('waitCommands: the gh commands that block until CI ends are named, a one-off read is not', () => {
  const { waitCommands } = github;
  assert.ok(Array.isArray(waitCommands) && waitCommands.length > 0);
  assert.ok(waitCommands.every((pattern) => pattern instanceof RegExp && !pattern.global && !pattern.sticky));
  const named = (text) => waitCommands.some((pattern) => pattern.test(text));
  for (const text of ['gh run watch', 'gh run watch 123', 'gh run watch 123 --exit-status', 'gh run watch -R o/r 7', 'gh pr checks --watch', 'gh pr checks 12 --watch', 'gh pr checks 12 --required --watch --interval 5', 'gh pr checks --watch=true']) {
    assert.ok(named(text), text);
  }
  for (const text of ['gh pr checks', 'gh pr checks 12', 'gh pr checks 12 --required', 'gh pr checks --watchful', 'gh run view 123 --log-failed', 'gh run list', 'gh run rerun 12', 'gh pr view 12', 'gh api repos/o/r/commits/abc/check-runs', 'echo gh run watch', 'ghx run watch']) {
    assert.ok(!named(text), text);
  }
});
