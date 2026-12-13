// What the tests of the decision (lib/next.mjs), the work-tree helpers (lib/sync.mjs) and the commands share: a real git
// repository, the fake provider with a scenario file, the settings, and a way to run `bin/cikit`.
//
// Call `useWorld()` once at the top of a test file: it registers the hooks that make git hermetic for the file and
// remove the repositories it made.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../lib/config.mjs';
import { decide, renderDecision } from '../../lib/next.mjs';
import { loadState, saveState } from '../../lib/state.mjs';
import fake from './fake-provider.mjs';
import { isolatedGitEnv, makeRepo } from './repo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
export const BIN = path.join(ROOT, 'bin', 'cikit');
export const FAKE_FILE = path.join(HERE, 'fake-provider.mjs');


let pristine = null;
let sharedRepo = null;

/**
 * Register, for the test file that calls it, the hooks that keep git out of the person's own settings and clean up.
 * The library runs git with the environment of this process. Inside a git hook that environment names the repository
 * being hooked, and a global git ignore or a global identity could hide files or change commits, so the variables of git
 * are dropped, the home folder and the settings folder point at an empty temporary folder, and the global and
 * system settings of git are switched off. Everything is put back after the file, and the repositories made go.
 */
export function useWorld() {
  const saved = Object.entries(process.env).filter(([name]) => name.startsWith('GIT_') || name === 'HOME' || name === 'XDG_CONFIG_HOME');
  let home = null;
  before(() => {
    for (const [name] of saved) delete process.env[name];
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-home-'));
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, '.config');
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_NOSYSTEM = '1';
  });
  after(() => {
    for (const name of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) delete process.env[name];
    for (const [name, value] of saved) process.env[name] = value;
    for (const folder of [home, pristine?.dir, sharedRepo?.dir]) if (folder) fs.rmSync(folder, { recursive: true, force: true });
  });
}

// ---------------------------------------------------------------------------------------- helpers

export const chk = (name, bucket, extra = {}) => ({ name, bucket, ...extra });
export const FAR = 'f'.repeat(40);
export const sha7 = (sha) => sha.slice(0, 7);

// Making a repository with makeRepo costs a few hundred milliseconds, and this file needs a hundred of them. So one
// pristine repository is made, once, and the tests get a copy of it: the shared one (`world`, for a test that only reads
// git: it gets a clean slate and is checked, when it ends, to have left the repository as it was), or one of its own
// (`ownWorld` and `copyRepo`, for a test that commits, edits files, switches branches or pushes). A copy is a folder
// copy plus one `git remote set-url`.

/** The handle of makeRepo for a repository that already sits in `dir` with its `origin.git` and `work`. */
function handleOn(dir) {
  const env = isolatedGitEnv(dir);
  const work = path.join(dir, 'work');
  const git = (args, { cwd = work } = {}) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const head = () => git(['rev-parse', 'HEAD']);
  const commit = (file, text, message = 'change') => {
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), text);
    git(['add', '--all']);
    git(['commit', '-q', '-m', message]);
    return head();
  };
  return { dir, origin: path.join(dir, 'origin.git'), work, env, git, head, commit, push: () => git(['push', '-q', 'origin', 'HEAD']) };
}

/** A new repository in a new folder, copied from the pristine one. */
function copyOfPristine() {
  pristine ??= makeRepo(null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-fixture-'));
  fs.cpSync(pristine.dir, dir, { recursive: true });
  const repo = handleOn(dir);
  repo.git(['remote', 'set-url', 'origin', repo.origin]);
  return repo;
}

/** A repository of its own for a test, gone when the test ends. */
export function copyRepo(t) {
  const repo = copyOfPristine();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  return repo;
}

/**
 * A repository, a scenario file for the fake provider, and the settings, together. The scenario starts with
 * a change whose head is the head of `feat` on the remote (the commit the clone is on) and one passing check;
 * what `scenario` gives (an object, or a function of the world) is laid over that. `world.change(fields)` is
 * such a change with fields changed. `world.pauses` collects the pauses decide asked for; none of them waits.
 */
function worldOn(t, scenario, repo) {
  const file = path.join(repo.dir, 'scenario.json');
  const baseChange = { head_from_git: { git_dir: repo.origin, ref: 'refs/heads/feat' }, headBranch: 'feat' };
  // A whole new file in one rename: a command that runs beside the test never reads one half written.
  const write = (extra) => {
    fs.writeFileSync(`${file}.next`, JSON.stringify({ change: baseChange, checks: [[chk('build', 'pass')]], ...extra }));
    fs.renameSync(`${file}.next`, file);
  };
  process.env.CIKIT_FAKE_SCENARIO = file;
  t.after(() => {
    delete process.env.CIKIT_FAKE_SCENARIO;
  });
  const cfg = loadConfig(repo.work, repo.env);
  const pauses = [];
  const pause = async (ms) => {
    pauses.push(ms);
  };
  const w = {
    repo,
    root: repo.work,
    cfg,
    file,
    pauses,
    change: (fields = {}) => ({ ...baseChange, ...fields }),
    set: write,
    calls: (method) =>
      (fs.existsSync(`${file}.calls`) ? fs.readFileSync(`${file}.calls`, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []).filter(
        (call) => method === undefined || call.method === method,
      ),
    state: () => loadState(repo.work),
    /** Change the saved state of the branch. */
    patchState(patch) {
      const st = loadState(repo.work);
      Object.assign(st, typeof patch === 'function' ? patch(st) ?? st : patch);
      saveState(repo.work, st);
      return st;
    },
    decide: (extra = {}) => decide({ root: repo.work, cfg, provider: fake, pause, ...extra }),
  };
  write(typeof scenario === 'function' ? scenario(w) : scenario);
  return w;
}

/** What a test must leave as it found it in the shared repository: HEAD and its branch, the work tree, every ref, the stash. */
function standing(repo) {
  return {
    head: repo.head(),
    branch: repo.git(['symbolic-ref', '--short', 'HEAD']),
    status: repo.git(['status', '--porcelain']),
    refs: repo.git(['for-each-ref', '--format=%(refname) %(objectname)']),
    originRefs: repo.git(['for-each-ref', '--format=%(refname) %(objectname)'], { cwd: repo.origin }),
    stash: repo.git(['stash', 'list']),
  };
}

/** A world on the shared repository, for a test that reads git and leaves it as it was. */
export function world(t, scenario = {}) {
  sharedRepo ??= copyOfPristine();
  const repo = sharedRepo;
  const before = standing(repo);
  fs.rmSync(path.join(repo.work, '.cikit'), { recursive: true, force: true });
  fs.rmSync(path.join(repo.dir, 'scenario.json.calls'), { force: true });
  t.after(() => {
    const after = standing(repo);
    for (const [what, hint] of [
      ['head', 'moved HEAD'],
      ['branch', 'left the repository on another branch'],
      ['status', 'changed the work tree'],
      ['refs', 'changed a branch, tag or remote-tracking ref'],
      ['originRefs', 'changed a ref of the remote'],
      ['stash', 'stashed something'],
    ]) {
      assert.equal(after[what], before[what], `the test ${hint} of the shared repository: use ownWorld`);
    }
  });
  return worldOn(t, scenario, repo);
}

/** A world on a repository of its own, for a test that commits, edits files, switches branches or pushes. */
export const ownWorld = (t, scenario = {}) => worldOn(t, scenario, copyRepo(t));

/** The lines of the rendered block. */
export function lines(d) {
  return renderDecision(d).split('\n');
}

export const cikit = (w, args, { env = {}, cwd = w.root, input } = {}) =>
  spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...w.repo.env, CIKIT_PROVIDER: FAKE_FILE, CIKIT_FAKE_SCENARIO: w.file, ...env },
  });

export const BLOCK_KEYS = ['CIKIT_NEXT=', 'reason: ', 'PR=', 'CI: ', 'MERGE: ', 'THREADS: ', 'LOCAL: ', 'LOOP: ', 'DO: '];

/** Every line starts with a key of the block, the keys come in the order of the contract, and none comes twice (THREADS may). */
export function assertWellFormed(block) {
  let last = -1;
  for (const line of block) {
    const at = BLOCK_KEYS.findIndex((key) => line.startsWith(key));
    assert.ok(at >= 0, `a line with no key: ${line}`);
    assert.ok(at > last || (at === last && BLOCK_KEYS[at] === 'THREADS: '), `a key out of order or twice: ${line} (block: ${block.join(' | ')})`);
    last = at;
  }
}

