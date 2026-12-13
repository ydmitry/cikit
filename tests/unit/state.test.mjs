// Loop state and the wait lock: one state file per branch under .cikit/, the exclusion from git, and the lock.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  acquireLock,
  activeWaiter,
  clearLock,
  currentBranch,
  ensureExcluded,
  escalatePath,
  findKitRoot,
  isActive,
  kitDir,
  loadState,
  logsDir,
  readLock,
  recordVerdict,
  redAttempts,
  redEntries,
  repeatFailure,
  saveState,
  statePath,
  writeLock,
} from '../../lib/state.mjs';
import { pidAlive } from '../../lib/util.mjs';
import { isolatedGitEnv, makeRepo } from '../support/repo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE_MODULE = path.join(HERE, '..', '..', 'lib', 'state.mjs');
const UTIL_MODULE = path.join(HERE, '..', '..', 'lib', 'util.mjs');

// The library runs git with the environment of this process. Inside a git hook that environment names the
// repository being hooked (GIT_DIR and friends), so the tests set those aside for the whole file.
const savedGitVariables = Object.entries(process.env).filter(([name]) => name.startsWith('GIT_'));
before(() => {
  for (const [name] of savedGitVariables) delete process.env[name];
});
after(() => {
  for (const [name, value] of savedGitVariables) process.env[name] = value;
});

/** A temporary folder (not a repository) that goes away when the test ends. */
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The first six hex digits of the SHA-1 of a branch name, worked out here without the library. */
const hex6 = (branch) => crypto.createHash('sha1').update(branch).digest('hex').slice(0, 6);

const stateFiles = (root) => fs.readdirSync(path.join(root, '.cikit', 'state')).sort();
const excludeFile = (repo) => path.join(repo.work, '.git', 'info', 'exclude');
const linesOf = (file) => fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
const hoursAgo = (hours) => new Date(Date.now() - hours * 3600 * 1000).toISOString();

/** A process id that has existed and is gone. */
function deadPid() {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  return new Promise((resolve) => child.once('exit', () => resolve(child.pid)));
}

// ============================================================ the state file: name and place

test('the layout: .cikit/ holds state/, logs/, ESCALATE.md and wait.lock', (t) => {
  const root = tmp(t);
  assert.equal(kitDir(root), path.join(root, '.cikit'));
  assert.equal(escalatePath(root), path.join(root, '.cikit', 'ESCALATE.md'));
  assert.equal(path.dirname(statePath(root, 'feat')), path.join(root, '.cikit', 'state'));
});

test('statePath: the file is the slug, a dash and the first six hex digits of the SHA-1 of the branch name', (t) => {
  const root = tmp(t);
  assert.equal(statePath(root, 'feat/x'), path.join(root, '.cikit', 'state', `feat_x-${hex6('feat/x')}.json`));
  assert.equal(statePath(root, 'main'), path.join(root, '.cikit', 'state', `main-${hex6('main')}.json`));
  assert.equal(statePath(root, 'rel-1.2_ok'), path.join(root, '.cikit', 'state', `rel-1.2_ok-${hex6('rel-1.2_ok')}.json`));
});

test('statePath: a run of characters outside letters, digits, dot, dash and underscore becomes one underscore', (t) => {
  const root = tmp(t);
  const name = (branch) => path.basename(statePath(root, branch));
  assert.match(name('a b//c'), /^a_b_c-[0-9a-f]{6}\.json$/);
  assert.match(name('fix/größe'), /^fix_gr_e-[0-9a-f]{6}\.json$/);
  assert.match(name('..'), /^\.\.-[0-9a-f]{6}\.json$/); // dots are kept, and the suffix means the name is never "." or ".."
});

test('statePath: only the first 120 characters of the slug are kept, and the hash still covers the whole name', (t) => {
  const root = tmp(t);
  const long = 'x'.repeat(200);
  assert.equal(path.basename(statePath(root, long)), `${'x'.repeat(120)}-${hex6(long)}.json`);
  assert.notEqual(statePath(root, `${long}a`), statePath(root, `${long}b`));
});

test('statePath: an empty name still gives a file name', (t) => {
  const root = tmp(t);
  assert.equal(path.basename(statePath(root, '')), `HEAD-${hex6('')}.json`);
});

// Review Focus 5: branch names that turn into the same slug must not share a state file.
test('Review Focus 5: feat/x and feat_x get two state files', (t) => {
  const root = tmp(t);
  assert.notEqual(statePath(root, 'feat/x'), statePath(root, 'feat_x'));

  const slash = loadState(root, 'feat/x');
  slash.pr = 11;
  saveState(root, slash);
  const underscore = loadState(root, 'feat_x');
  assert.equal(underscore.pr, null, 'feat_x does not see the state of feat/x');
  underscore.pr = 22;
  saveState(root, underscore);

  assert.equal(stateFiles(root).length, 2);
  assert.equal(loadState(root, 'feat/x').pr, 11);
  assert.equal(loadState(root, 'feat_x').pr, 22);
});

test('branch names with the same slug each keep a file of their own', (t) => {
  const root = tmp(t);
  const branches = ['feat/x', 'feat_x', 'feat x', 'feat?x', 'feat:x'];
  for (const branch of branches) saveState(root, { ...loadState(root, branch), pr: branches.indexOf(branch) });
  assert.equal(stateFiles(root).length, branches.length);
  for (const branch of branches) assert.equal(loadState(root, branch).pr, branches.indexOf(branch), branch);
});

// ============================================================ loadState, saveState

test('loadState: a branch without a file starts from the blank state of version 1', (t) => {
  const root = tmp(t);
  assert.deepEqual(loadState(root, 'feat'), {
    version: 1,
    branch: 'feat',
    pr: null,
    active: false,
    started_at: null,
    updated_at: null,
    max_iterations: null,
    baseline: null,
    last_pushed_sha: null,
    pushes: [],
    history: [],
    reruns: {},
    reviews_seen: [],
    timeouts: 0,
    escalated: null,
    done: null,
    provider: null,
  });
  assert.equal(fs.existsSync(path.join(root, '.cikit')), false, 'reading writes nothing');
});

test('loadState: two loads of a blank state share no list or object', (t) => {
  const root = tmp(t);
  const first = loadState(root, 'feat');
  first.history.push({ sha: 'a' });
  first.reruns.x = 1;
  const second = loadState(root, 'feat');
  assert.deepEqual(second.history, []);
  assert.deepEqual(second.reruns, {});
});

test('saveState: writes the state file as indented JSON with a final newline, stamps updated_at and returns the state', (t) => {
  const root = tmp(t);
  const st = loadState(root, 'feat/x');
  st.pr = 7;
  const returned = saveState(root, st);
  assert.equal(returned, st);
  assert.ok(Date.now() - Date.parse(st.updated_at) < 10000, 'updated_at is now');

  const file = statePath(root, 'feat/x');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.endsWith('}\n'));
  assert.ok(text.includes('\n  "version": 1,'), 'two-space indentation');
  assert.deepEqual(JSON.parse(text), st);
  assert.deepEqual(stateFiles(root), [path.basename(file)], 'no staging file is left behind');
});

test('saveState then loadState gives back what was saved, and saving again moves updated_at forward', async (t) => {
  const root = tmp(t);
  const st = loadState(root, 'feat');
  Object.assign(st, { pr: 5, active: true, started_at: hoursAgo(1), baseline: { head: 'abc' }, reviews_seen: ['r1'] });
  recordVerdict(st, { sha: 'a'.repeat(40), verdict: 'RED', signatures: ['s1'], failed: ['build'] });
  saveState(root, st);
  const back = loadState(root, 'feat');
  assert.deepEqual(back, st);

  const first = st.updated_at;
  await new Promise((resolve) => setTimeout(resolve, 20));
  saveState(root, back);
  assert.ok(Date.parse(back.updated_at) > Date.parse(first));
});

test('saveState: a state without a branch name is refused', (t) => {
  const root = tmp(t);
  assert.throws(() => saveState(root, { version: 1 }), /branch/);
  assert.equal(fs.existsSync(path.join(root, '.cikit')), false);
});

test('loadState: a missing, broken, non-object or other-version file gives the blank state', (t) => {
  const root = tmp(t);
  const file = statePath(root, 'feat');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const content of ['', '{not json', '[]', 'null', '7', '{"version":2,"branch":"feat","pr":9}', '{"branch":"feat","pr":9}']) {
    fs.writeFileSync(file, content);
    assert.deepEqual(loadState(root, 'feat'), loadState(tmp(t), 'feat'), JSON.stringify(content));
  }
});

test('loadState: a file that records another branch is not this branch\'s state', (t) => {
  const root = tmp(t);
  const file = statePath(root, 'feat/x');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, branch: 'other', pr: 99 }));
  const st = loadState(root, 'feat/x');
  assert.equal(st.branch, 'feat/x');
  assert.equal(st.pr, null);
});

test('loadState: fields of the file win, missing ones are filled in, and fields it does not know are kept', (t) => {
  const root = tmp(t);
  const file = statePath(root, 'feat');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, branch: 'feat', pr: 3, note: 'kept', history: [{ sha: 'a', verdict: 'GREEN' }] }));
  const st = loadState(root, 'feat');
  assert.equal(st.pr, 3);
  assert.equal(st.note, 'kept');
  assert.deepEqual(st.history, [{ sha: 'a', verdict: 'GREEN' }]);
  assert.deepEqual(st.pushes, []);
  assert.equal(st.timeouts, 0);
});

test('loadState: a list or table of the wrong type is replaced by an empty one, and history entries that are not entries are dropped', (t) => {
  const root = tmp(t);
  const file = statePath(root, 'feat');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      branch: 'feat',
      history: [null, 'x', { verdict: 'RED' }, { sha: 'a', verdict: 'RED', signatures: ['s'] }],
      pushes: 'none',
      reruns: [],
      reviews_seen: { a: 1 },
    }),
  );
  const st = loadState(root, 'feat');
  assert.deepEqual(st.history, [{ sha: 'a', verdict: 'RED', signatures: ['s'] }]);
  assert.deepEqual(st.pushes, []);
  assert.deepEqual(st.reruns, {});
  assert.deepEqual(st.reviews_seen, []);
  assert.equal(redAttempts(st), 1, 'the commands that read the history work on what is left');
});

// ============================================================ the current branch

test('loadState without a branch uses the branch that is checked out', (t) => {
  const repo = makeRepo(t);
  const st = loadState(repo.work);
  assert.equal(st.branch, 'feat');
  assert.equal(statePath(repo.work, st.branch), statePath(repo.work, 'feat'));
});

test('currentBranch: a branch with a slash, a linked worktree, a branch with no commit yet', (t) => {
  const repo = makeRepo(t, { branch: 'team/feat' });
  assert.equal(currentBranch(repo.work), 'team/feat');

  const linked = path.join(repo.dir, 'linked');
  repo.git(['worktree', 'add', '-q', '-b', 'other', linked]);
  assert.equal(currentBranch(linked), 'other');

  const empty = path.join(repo.dir, 'empty');
  fs.mkdirSync(empty);
  execFileSync('git', ['init', '-q', '--initial-branch=fresh'], { cwd: empty, env: isolatedGitEnv(repo.dir) });
  assert.equal(currentBranch(empty), 'fresh');
});

test('currentBranch: a detached HEAD and a folder that is not a repository give HEAD', (t) => {
  const repo = makeRepo(t);
  repo.git(['checkout', '-q', '--detach']);
  assert.equal(currentBranch(repo.work), 'HEAD');
  assert.equal(loadState(repo.work).branch, 'HEAD');
  assert.equal(currentBranch(tmp(t)), 'HEAD');
});

// ============================================================ excluding .cikit/ from git

test('ensureExcluded: adds /.cikit/ to .git/info/exclude, once', (t) => {
  const repo = makeRepo(t);
  ensureExcluded(repo.work);
  ensureExcluded(repo.work);
  ensureExcluded(repo.work);
  assert.equal(linesOf(excludeFile(repo)).filter((line) => line === '/.cikit/').length, 1);
});

test('ensureExcluded: git then ignores the folder', (t) => {
  const repo = makeRepo(t);
  fs.mkdirSync(path.join(repo.work, '.cikit', 'logs', 'abc1234'), { recursive: true });
  fs.writeFileSync(path.join(repo.work, '.cikit', 'logs', 'abc1234', 'summary.txt'), 'x');
  assert.match(repo.git(['status', '--porcelain']), /\.cikit/, 'untracked before');
  ensureExcluded(repo.work);
  assert.equal(repo.git(['status', '--porcelain']), '');
});

test('ensureExcluded: lines already in the file stay, and a missing final newline is added first', (t) => {
  const repo = makeRepo(t);
  fs.mkdirSync(path.dirname(excludeFile(repo)), { recursive: true });
  fs.writeFileSync(excludeFile(repo), '# mine\n*.scratch');
  ensureExcluded(repo.work);
  assert.deepEqual(linesOf(excludeFile(repo)), ['# mine', '*.scratch', '/.cikit/']);
});

test('ensureExcluded: any spelling of the entry that is already there counts', (t) => {
  for (const spelling of ['.cikit', '.cikit/', '/.cikit', '/.cikit/', '/.cikit/  ']) { // git drops trailing spaces
    const repo = makeRepo(t);
    fs.mkdirSync(path.dirname(excludeFile(repo)), { recursive: true });
    fs.writeFileSync(excludeFile(repo), `*.log\r\n${spelling}\r\n`);
    ensureExcluded(repo.work);
    assert.equal(fs.readFileSync(excludeFile(repo), 'utf8'), `*.log\r\n${spelling}\r\n`, JSON.stringify(spelling));
  }
});

test('ensureExcluded: a line with leading spaces is another pattern to git, so a proper line is added', (t) => {
  const repo = makeRepo(t);
  fs.mkdirSync(path.dirname(excludeFile(repo)), { recursive: true });
  fs.writeFileSync(excludeFile(repo), '*.log\n  /.cikit/  \n');
  ensureExcluded(repo.work);
  assert.deepEqual(linesOf(excludeFile(repo)), ['*.log', '  /.cikit/  ', '/.cikit/']);
  fs.mkdirSync(path.join(repo.work, '.cikit', 'state'), { recursive: true });
  fs.writeFileSync(path.join(repo.work, '.cikit', 'state', 'x.json'), '{}');
  assert.equal(repo.git(['status', '--porcelain']), '', 'git now ignores the folder');
});

test('ensureExcluded: git strips only trailing spaces, so a line that ends in a tab is another pattern and a proper line is added', (t) => {
  const repo = makeRepo(t);
  fs.mkdirSync(path.dirname(excludeFile(repo)), { recursive: true });
  fs.writeFileSync(excludeFile(repo), '*.log\n/.cikit/\t\n');
  ensureExcluded(repo.work);
  assert.deepEqual(linesOf(excludeFile(repo)), ['*.log', '/.cikit/\t', '/.cikit/']);
});

test('ensureExcluded: a similar line is not the entry', (t) => {
  const repo = makeRepo(t);
  fs.mkdirSync(path.dirname(excludeFile(repo)), { recursive: true });
  fs.writeFileSync(excludeFile(repo), '.cikit-old/\n# .cikit/\nsub/.cikit/\n');
  ensureExcluded(repo.work);
  assert.equal(linesOf(excludeFile(repo)).at(-1), '/.cikit/');
});

test('ensureExcluded: creates info/exclude when git has no such folder', (t) => {
  const repo = makeRepo(t);
  fs.rmSync(path.join(repo.work, '.git', 'info'), { recursive: true, force: true });
  ensureExcluded(repo.work);
  assert.deepEqual(linesOf(excludeFile(repo)), ['/.cikit/']);
});

test('ensureExcluded: a linked worktree writes into the common git folder, once for all worktrees', (t) => {
  const repo = makeRepo(t);
  const linked = path.join(repo.dir, 'linked');
  repo.git(['worktree', 'add', '-q', '-b', 'other', linked]);
  assert.ok(fs.statSync(path.join(linked, '.git')).isFile(), 'a linked worktree has a .git file, not a folder');

  const entries = () => linesOf(excludeFile(repo)).filter((line) => line === '/.cikit/').length;

  ensureExcluded(linked);
  assert.equal(entries(), 1, 'the line went into the common folder');
  for (const dir of [linked, repo.work]) {
    fs.mkdirSync(path.join(dir, '.cikit', 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.cikit', 'state', 'x.json'), '{}');
    assert.equal(repo.git(['status', '--porcelain'], { cwd: dir }), '', dir);
  }

  ensureExcluded(repo.work);
  ensureExcluded(linked);
  assert.equal(entries(), 1, 'asking again from either worktree adds nothing');
});

test('ensureExcluded: called from a folder inside the repository it still finds the git folder', (t) => {
  const repo = makeRepo(t);
  ensureExcluded(path.join(repo.work, 'src'));
  assert.equal(linesOf(excludeFile(repo)).filter((line) => line === '/.cikit/').length, 1);
});

test('ensureExcluded: outside a repository it does nothing and does not throw', (t) => {
  const root = tmp(t);
  ensureExcluded(root);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('ensureExcluded: a git folder it cannot write to is left alone without an error', (t) => {
  const repo = makeRepo(t);
  fs.rmSync(excludeFile(repo), { force: true });
  fs.mkdirSync(excludeFile(repo)); // a folder where the file should be: reading and appending both fail
  assert.doesNotThrow(() => ensureExcluded(repo.work));
});

test('saveState, writeLock and logsDir each exclude .cikit/ first, so git never sees it', (t) => {
  const first = makeRepo(t);
  saveState(first.work, loadState(first.work));
  assert.equal(first.git(['status', '--porcelain']), '', 'saveState');

  const second = makeRepo(t);
  writeLock(second.work, { sha: 'abc' });
  assert.equal(second.git(['status', '--porcelain']), '', 'writeLock');

  const third = makeRepo(t);
  logsDir(third.work, 'abc1234def');
  assert.equal(third.git(['status', '--porcelain']), '', 'logsDir');

  saveState(first.work, loadState(first.work));
  saveState(first.work, loadState(first.work));
  assert.equal(linesOf(excludeFile(first)).filter((line) => line === '/.cikit/').length, 1);
});

// ============================================================ logs and where the kit lives

test('logsDir: .cikit/logs/<first seven characters of the commit>, created and returned', (t) => {
  const root = tmp(t);
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const dir = logsDir(root, sha);
  assert.equal(dir, path.join(root, '.cikit', 'logs', '0123456'));
  assert.ok(fs.statSync(dir).isDirectory());
  assert.equal(logsDir(root, sha), dir, 'a second call is fine');
});

test('logsDir: no commit gives "unknown", and a value that is no commit id cannot lead out of the folder', (t) => {
  const root = tmp(t);
  assert.equal(logsDir(root, undefined), path.join(root, '.cikit', 'logs', 'unknown'));
  const odd = logsDir(root, '../../x');
  assert.equal(path.dirname(odd), path.join(root, '.cikit', 'logs'));
  assert.equal(fs.existsSync(path.join(root, '.cikit', 'x')), false);
});

test('findKitRoot: finds the folder that holds .cikit/state from any folder below it, and needs no git', (t) => {
  const root = tmp(t);
  saveState(root, loadState(root, 'feat'));
  const deep = path.join(root, 'a', 'b', 'c');
  fs.mkdirSync(deep, { recursive: true });
  assert.equal(findKitRoot(root), root);
  assert.equal(findKitRoot(deep), root);
  assert.equal(findKitRoot(path.join(root, '.cikit', 'logs')), root);
});

test('findKitRoot: the nearest kit wins', (t) => {
  const outer = tmp(t);
  saveState(outer, loadState(outer, 'feat'));
  const inner = path.join(outer, 'nested');
  saveState(inner, loadState(inner, 'feat'));
  assert.equal(findKitRoot(path.join(inner, 'src')), inner);
});

test('findKitRoot: null when no folder above holds .cikit/state, a .cikit without state included', (t) => {
  const root = tmp(t);
  assert.equal(findKitRoot(root), null);
  fs.mkdirSync(path.join(root, '.cikit', 'logs'), { recursive: true });
  assert.equal(findKitRoot(root), null);
  fs.writeFileSync(path.join(root, '.cikit', 'state'), 'a file, not a folder');
  assert.equal(findKitRoot(root), null);
});

// ============================================================ is the loop on

test('isActive: on only for an armed, unfinished state that was touched within 72 hours', () => {
  const armed = (extra = {}) => ({ active: true, updated_at: hoursAgo(1), escalated: null, done: null, ...extra });
  assert.equal(isActive(armed()), true);
  assert.equal(isActive(armed({ updated_at: hoursAgo(71) })), true);
  assert.equal(isActive(armed({ updated_at: hoursAgo(73) })), false, 'stale after 72 hours');
  assert.equal(isActive(armed({ active: false })), false);
  assert.equal(isActive(armed({ escalated: { reason: 'x' } })), false);
  assert.equal(isActive(armed({ done: { reason: 'x' } })), false);
});

test('isActive: the start time stands in for a missing update time; no usable time, no state and no object are off', () => {
  assert.equal(isActive({ active: true, updated_at: null, started_at: hoursAgo(2) }), true);
  assert.equal(isActive({ active: true, updated_at: null, started_at: hoursAgo(100) }), false);
  assert.equal(isActive({ active: true, updated_at: null, started_at: null }), false);
  assert.equal(isActive({ active: true, updated_at: 'yesterday-ish' }), false);
  assert.equal(isActive(null), false);
  assert.equal(isActive(undefined), false);
});

// ============================================================ verdicts and failures

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const sha = (n) => `${String(n).padStart(2, '0')}${'c'.repeat(38)}`;

test('recordVerdict: adds an entry with the time it was recorded; the argument is not changed', () => {
  const st = { history: [] };
  const entry = { sha: SHA_A, verdict: 'RED', signatures: ['s1'], failed: ['build'] };
  recordVerdict(st, entry);
  assert.equal(st.history.length, 1);
  assert.deepEqual({ ...st.history[0], at: undefined }, { ...entry, at: undefined });
  assert.ok(Date.now() - Date.parse(st.history[0].at) < 10000);
  assert.equal('at' in entry, false);
});

test('recordVerdict: one entry per commit, the latest verdict replaces the earlier one whole and goes last', () => {
  const st = { history: [] };
  recordVerdict(st, { sha: SHA_A, verdict: 'RED', signatures: ['s1'], failed: ['build'] });
  recordVerdict(st, { sha: SHA_B, verdict: 'RED', signatures: ['s2'], failed: ['lint'] });
  recordVerdict(st, { sha: SHA_A, verdict: 'GREEN' });
  assert.deepEqual(st.history.map((h) => [h.sha, h.verdict]), [[SHA_B, 'RED'], [SHA_A, 'GREEN']]);
  assert.equal('signatures' in st.history[1], false, 'nothing is left over from the red entry');
  assert.equal(redAttempts(st), 1);
});

test('recordVerdict: keeps the newest 40 entries', () => {
  const st = { history: [] };
  for (let n = 0; n < 45; n++) recordVerdict(st, { sha: sha(n), verdict: 'RED', signatures: [] });
  assert.equal(st.history.length, 40);
  assert.equal(st.history[0].sha, sha(5));
  assert.equal(st.history.at(-1).sha, sha(44));
});

test('redEntries and redAttempts count the red commits only', () => {
  const st = { history: [] };
  recordVerdict(st, { sha: sha(1), verdict: 'RED', signatures: ['a'] });
  recordVerdict(st, { sha: sha(2), verdict: 'GREEN' });
  recordVerdict(st, { sha: sha(3), verdict: 'CANCELLED' });
  recordVerdict(st, { sha: sha(4), verdict: 'RED', signatures: ['b'] });
  assert.deepEqual(redEntries(st).map((h) => h.sha), [sha(1), sha(4)]);
  assert.equal(redAttempts(st), 2);
  assert.equal(redAttempts({ history: [] }), 0);
});

/** A state whose red commits carry these signature lists, oldest first. */
function redsWith(...lists) {
  const st = { history: [] };
  lists.forEach((signatures, n) => recordVerdict(st, { sha: sha(n), verdict: 'RED', signatures }));
  return st;
}

test('repeatFailure: true when the newest red commit fails only with signatures the one before had', () => {
  assert.equal(repeatFailure(redsWith(['a', 'b'], ['a'])), true);
  assert.equal(repeatFailure(redsWith(['a'], ['a'])), true);
  assert.equal(repeatFailure(redsWith(['a', 'b'], ['b', 'a'])), true);
});

test('repeatFailure: false when the newest red commit brings a signature that is new', () => {
  assert.equal(repeatFailure(redsWith(['a'], ['a', 'c'])), false);
  assert.equal(repeatFailure(redsWith(['a'], ['c'])), false);
});

test('repeatFailure: false with fewer than two red commits, and with no signatures to compare', () => {
  assert.equal(repeatFailure({ history: [] }), false);
  assert.equal(repeatFailure(redsWith(['a'])), false);
  assert.equal(repeatFailure(redsWith(['a'], [])), false, 'the newest one has none');
  assert.equal(repeatFailure(redsWith([], ['a'])), false, 'the earlier one has none');
  const st = { history: [{ sha: sha(1), verdict: 'RED' }, { sha: sha(2), verdict: 'RED', signatures: ['a'] }] };
  assert.equal(repeatFailure(st), false, 'the earlier one has no list at all');
});

test('repeatFailure: compares the two newest red commits; commits that were not red do not count or separate them', () => {
  assert.equal(repeatFailure(redsWith(['x'], ['a'], ['a'])), true, 'only the last two reds');
  assert.equal(repeatFailure(redsWith(['a'], ['b'], ['a'])), false);

  const st = redsWith(['a']);
  recordVerdict(st, { sha: sha(8), verdict: 'GREEN' });
  recordVerdict(st, { sha: sha(9), verdict: 'RED', signatures: ['a'] });
  assert.equal(repeatFailure(st), true);
});

// ============================================================ the wait lock

test('writeLock: records this process and the time, plus what the caller adds; readLock gives it back', (t) => {
  const root = tmp(t);
  writeLock(root, { sha: SHA_A, pr: 12, kind: 'wait' });
  const lock = readLock(root);
  assert.equal(lock.pid, process.pid);
  assert.ok(Date.now() - Date.parse(lock.at) < 10000);
  assert.deepEqual({ ...lock, at: undefined }, { pid: process.pid, at: undefined, sha: SHA_A, pr: 12, kind: 'wait' });
  assert.ok(fs.existsSync(path.join(root, '.cikit', 'wait.lock')));
  assert.deepEqual(fs.readdirSync(path.join(root, '.cikit')), ['wait.lock'], 'no staging file is left behind');
});

test('writeLock: fields the caller passes win, so a lock of another process can be written', (t) => {
  const root = tmp(t);
  writeLock(root, { pid: 4242, at: '2020-01-01T00:00:00.000Z' });
  assert.deepEqual(readLock(root), { pid: 4242, at: '2020-01-01T00:00:00.000Z' });
});

test('readLock: null when there is no lock, or the file is broken or holds no object', (t) => {
  const root = tmp(t);
  assert.equal(readLock(root), null);
  fs.mkdirSync(path.join(root, '.cikit'), { recursive: true });
  for (const content of ['', '{oops', '[]', '5', 'null']) {
    fs.writeFileSync(path.join(root, '.cikit', 'wait.lock'), content);
    assert.equal(readLock(root), null, JSON.stringify(content));
  }
});

test('clearLock: removes this process\'s lock, and nothing else', (t) => {
  const root = tmp(t);
  assert.doesNotThrow(() => clearLock(root), 'no lock, no error');

  writeLock(root, { sha: SHA_A });
  clearLock(root);
  assert.equal(readLock(root), null);
  assert.equal(fs.existsSync(path.join(root, '.cikit', 'wait.lock')), false);

  writeLock(root, { pid: process.ppid, sha: SHA_A });
  clearLock(root);
  assert.equal(readLock(root).pid, process.ppid, 'the lock of another process stays');
});

test('activeWaiter: another process that is alive holds the lock; this process, a dead one or no lock do not', async (t) => {
  const root = tmp(t);
  assert.equal(activeWaiter(root), null, 'no lock');

  writeLock(root, { sha: SHA_A });
  assert.equal(activeWaiter(root), null, 'this process is not "another"');

  writeLock(root, { pid: process.ppid, sha: SHA_A, kind: 'loop' });
  assert.equal(activeWaiter(root).kind, 'loop', 'the parent process is alive');

  writeLock(root, { pid: await deadPid(), sha: SHA_A });
  assert.equal(activeWaiter(root), null, 'a lock whose process is gone is stale');

  writeLock(root, { pid: 'x', sha: SHA_A });
  assert.equal(activeWaiter(root), null, 'a pid that is no number holds nothing');
});

test('a lock left by a killed process is stale: it may be taken, and clearing it from here changes nothing', async (t) => {
  const root = tmp(t);
  const script = `
    const { writeLock } = await import(${JSON.stringify(pathToFileURL(STATE_MODULE).href)});
    writeLock(process.env.CIKIT_TEST_ROOT, { sha: 'abc1234', kind: 'wait' });
    process.stdout.write('locked\\n');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, CIKIT_TEST_ROOT: root },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('the lock holder exited early')));
    child.stdout.once('data', resolve);
  });

  const held = activeWaiter(root);
  assert.equal(held.pid, child.pid);
  assert.equal(held.sha, 'abc1234');
  clearLock(root);
  assert.equal(readLock(root).pid, child.pid, 'only the owner clears its lock');

  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
  assert.equal(readLock(root).pid, child.pid, 'the file is still there');
  assert.equal(activeWaiter(root), null, 'but its process is not');

  writeLock(root, { sha: 'def5678' });
  assert.equal(readLock(root).pid, process.pid, 'the stale lock is taken');
  clearLock(root);
  assert.equal(readLock(root), null);
});

// ============================================================ taking the lock: exactly one process wins

const lockFile = (root) => path.join(root, '.cikit', 'wait.lock');
const guardFile = (root) => `${lockFile(root)}.takeover`;
const makeOld = (file, ms) => {
  const when = new Date(Date.now() - ms);
  fs.utimesSync(file, when, when);
};

test('acquireLock: an empty slot is taken; .cikit/ is made, kept out of git, and holds nothing but the lock', (t) => {
  const repo = makeRepo(t);
  assert.deepEqual(acquireLock(repo.work, { sha: SHA_A, pr: 3, kind: 'wait' }), { ok: true });
  const lock = readLock(repo.work);
  assert.deepEqual({ ...lock, at: undefined }, { pid: process.pid, at: undefined, sha: SHA_A, pr: 3, kind: 'wait' });
  assert.ok(Date.now() - Date.parse(lock.at) < 10000);
  assert.equal(repo.git(['status', '--porcelain']), '');
  assert.deepEqual(fs.readdirSync(path.join(repo.work, '.cikit')), ['wait.lock']);
});

test('acquireLock: a lock held by another live process stays, and the holder is reported', (t) => {
  const root = tmp(t);
  writeLock(root, { pid: process.ppid, sha: SHA_A, kind: 'loop' });
  const before = fs.readFileSync(lockFile(root), 'utf8');
  const got = acquireLock(root, { sha: SHA_B });
  assert.equal(got.ok, false);
  assert.equal(got.reason, 'held', 'a live process\'s readable record');
  assert.equal(got.holder.pid, process.ppid);
  assert.equal(got.holder.sha, SHA_A);
  assert.equal(got.holder.kind, 'loop');
  assert.equal(fs.readFileSync(lockFile(root), 'utf8'), before, 'the file is untouched');
});

test('acquireLock: a lock whose process has ended is taken over, and no guard file is left', async (t) => {
  const root = tmp(t);
  writeLock(root, { pid: await deadPid(), sha: SHA_A });
  assert.deepEqual(acquireLock(root, { sha: SHA_B }), { ok: true });
  assert.equal(readLock(root).pid, process.pid);
  assert.equal(readLock(root).sha, SHA_B);
  assert.deepEqual(fs.readdirSync(path.join(root, '.cikit')), ['wait.lock']);
});

test('acquireLock: this process\'s own earlier lock does not hold it back', (t) => {
  const root = tmp(t);
  writeLock(root, { sha: SHA_A });
  assert.deepEqual(acquireLock(root, { sha: SHA_B }), { ok: true });
  assert.equal(readLock(root).sha, SHA_B);
});

test('acquireLock: with maxAgeMs a live holder whose lock is older than that is taken over, a younger one is not', (t) => {
  const root = tmp(t);
  writeLock(root, { pid: process.ppid, sha: SHA_A, at: hoursAgo(2) });
  assert.equal(acquireLock(root, { sha: SHA_B }).ok, false, 'without a limit age does not matter');
  assert.equal(acquireLock(root, { sha: SHA_B }, { maxAgeMs: 3 * 3600 * 1000 }).ok, false, 'younger than the limit');
  assert.equal(readLock(root).sha, SHA_A);
  assert.deepEqual(acquireLock(root, { sha: SHA_B }, { maxAgeMs: 3600 * 1000 }), { ok: true }, 'older than the limit');
  assert.equal(readLock(root).sha, SHA_B);
});

test('acquireLock: with an age limit, a lock that has no usable time cannot be shown to be fresh', (t) => {
  const root = tmp(t);
  writeLock(root, { pid: process.ppid, at: 'long ago', sha: SHA_A });
  assert.equal(acquireLock(root, { sha: SHA_B }).ok, false, 'no limit, no judgement by age');
  assert.equal(acquireLock(root, { sha: SHA_B }, { maxAgeMs: 3600 * 1000 }).ok, true);
});

test('acquireLock: accept(holder) can let a live holder be replaced, and is asked only about live, fresh ones', async (t) => {
  const root = tmp(t);
  const asked = [];
  const accept = (holder) => {
    asked.push(holder.sha);
    return holder.sha !== SHA_A;
  };

  assert.equal(acquireLock(root, { sha: 'x' }, { accept }).ok, true, 'an empty slot');
  fs.rmSync(lockFile(root));
  writeLock(root, { pid: await deadPid(), sha: SHA_B });
  assert.equal(acquireLock(root, { sha: 'x' }, { accept }).ok, true, 'a dead holder');
  assert.deepEqual(asked, [], 'neither case asks');

  writeLock(root, { pid: process.ppid, sha: SHA_A });
  const refused = acquireLock(root, { sha: 'x' }, { accept });
  assert.equal(refused.ok, false, 'accept says no');
  assert.equal(refused.reason, 'held');
  assert.deepEqual(asked, [SHA_A]);
  assert.equal(readLock(root).sha, SHA_A);

  writeLock(root, { pid: process.ppid, sha: SHA_B });
  assert.deepEqual(acquireLock(root, { sha: 'x' }, { accept }), { ok: true }, 'accept says yes');
  assert.deepEqual(asked, [SHA_A, SHA_B]);
  assert.equal(readLock(root).sha, 'x');
});

test('acquireLock: an empty or damaged lock file is a lock being written, held until it has sat there for a few seconds', (t) => {
  for (const content of ['', '{"pid": 12', '[]', 'null', 'text']) {
    const root = tmp(t);
    fs.mkdirSync(path.join(root, '.cikit'), { recursive: true });
    fs.writeFileSync(lockFile(root), content);
    assert.deepEqual(acquireLock(root, { sha: SHA_A }), { ok: false, holder: null, reason: 'busy' }, JSON.stringify(content));
    assert.equal(fs.readFileSync(lockFile(root), 'utf8'), content, 'left alone');

    makeOld(lockFile(root), 60 * 1000);
    assert.deepEqual(acquireLock(root, { sha: SHA_A }), { ok: true }, `${JSON.stringify(content)} after a minute`);
    assert.equal(readLock(root).sha, SHA_A);
  }
});

test('acquireLock: someone else\'s takeover in progress holds a stale lock back, until its guard file is abandoned', async (t) => {
  const root = tmp(t);
  writeLock(root, { pid: await deadPid(), sha: SHA_A });
  fs.writeFileSync(guardFile(root), '1');

  const blocked = acquireLock(root, { sha: SHA_B });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'busy', 'contention, not a live waiter');
  assert.equal(blocked.holder.sha, SHA_A, 'the record is what was seen; its process is gone');
  assert.equal(pidAlive(blocked.holder.pid), false);
  assert.equal(readLock(root).sha, SHA_A, 'the stale lock is still there');
  assert.ok(fs.existsSync(guardFile(root)), 'a fresh guard is not touched');

  makeOld(guardFile(root), 60 * 1000);
  assert.deepEqual(acquireLock(root, { sha: SHA_B }), { ok: true }, 'a guard left by a dead process is broken');
  assert.equal(readLock(root).sha, SHA_B);
  assert.deepEqual(fs.readdirSync(path.join(root, '.cikit')), ['wait.lock']);
});

test('clearLock: takes the guard to release, and leaves no guard file', (t) => {
  const root = tmp(t);
  writeLock(root, { sha: SHA_A });
  clearLock(root);
  assert.equal(readLock(root), null);
  assert.deepEqual(fs.readdirSync(path.join(root, '.cikit')), [], 'neither the lock nor the guard remains');
});

test('clearLock: a takeover that holds the guard for good does not make a release hang or fail', (t) => {
  const root = tmp(t);
  writeLock(root, { sha: SHA_A });
  fs.writeFileSync(guardFile(root), '1');
  const started = Date.now();
  clearLock(root);
  assert.ok(Date.now() - started < 2000, 'it gave up waiting');
  assert.equal(readLock(root), null, 'and released anyway');
  assert.ok(fs.existsSync(guardFile(root)), 'the guard is not ours and stays');
});

test('clearLock: a guard abandoned by a dead process is broken, then the release goes through under a guard of its own', (t) => {
  const root = tmp(t);
  writeLock(root, { sha: SHA_A });
  fs.writeFileSync(guardFile(root), '1');
  makeOld(guardFile(root), 60 * 1000);
  clearLock(root);
  assert.equal(readLock(root), null);
  assert.equal(fs.existsSync(guardFile(root)), false);
});

test('clearLock: with no .cikit folder it neither throws nor creates one', (t) => {
  const root = tmp(t);
  assert.doesNotThrow(() => clearLock(root));
  assert.equal(fs.existsSync(path.join(root, '.cikit')), false);
});

test('clearLock: in a folder where no guard file can be made it still does not throw', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const root = tmp(t);
  writeLock(root, { sha: SHA_A });
  const kit = path.join(root, '.cikit');
  fs.chmodSync(kit, 0o555); // nothing can be created or removed in it
  try {
    assert.doesNotThrow(() => clearLock(root));
  } finally {
    fs.chmodSync(kit, 0o755);
  }
});

// The lock is this process's own when clearLock starts, and a takeover replaces it while clearLock waits for
// the guard: the release must then leave the new holder's lock alone.
test('clearLock: when the lock changes hands while it waits for the guard, the new holder\'s lock stays', async (t) => {
  const root = tmp(t);
  const start = Date.now() + 700;
  const script = `
    const { writeLock, clearLock } = await import(${JSON.stringify(pathToFileURL(STATE_MODULE).href)});
    const { sleepSync } = await import(${JSON.stringify(pathToFileURL(UTIL_MODULE).href)});
    const root = process.env.CIKIT_TEST_ROOT;
    const start = Number(process.env.CIKIT_TEST_START);
    writeLock(root, { sha: 'old' });
    process.stdout.write('locked\\n');
    sleepSync(Math.max(0, start - Date.now() - 5));
    while (Date.now() < start) { /* go together with the takeover */ }
    clearLock(root);
    process.stdout.write('cleared\\n');
  `;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, CIKIT_TEST_ROOT: root, CIKIT_TEST_START: String(start) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => holder.kill('SIGKILL'));
  let said = '';
  const heard = (word) =>
    new Promise((resolve, reject) => {
      const check = () => said.includes(word) && resolve();
      holder.stdout.on('data', (chunk) => {
        said += chunk;
        check();
      });
      holder.once('exit', () => (said.includes(word) ? resolve() : reject(new Error(`the holder exited before it said ${word}`))));
      check();
    });

  await heard('locked');
  fs.writeFileSync(guardFile(root), '1'); // another process is in the middle of a takeover
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, start + 15 - Date.now())));
  fs.rmSync(lockFile(root), { force: true }); // the takeover: the holder's lock goes, a new one comes
  writeLock(root, { pid: process.ppid, sha: 'new' });
  fs.rmSync(guardFile(root));
  await heard('cleared');

  assert.equal(readLock(root)?.sha, 'new', 'the new holder\'s lock is still there');
  assert.equal(fs.existsSync(guardFile(root)), false);
});

test('acquireLock: a file-system error other than "the lock is already there" is thrown, not reported as a busy lock', (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, '.cikit'), 'a file where the folder should be');
  assert.throws(() => acquireLock(root, { sha: SHA_A }), (e) => typeof e.code === 'string');
});

test('acquireLock: a folder it may not write to is such an error too', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const root = tmp(t);
  const kit = path.join(root, '.cikit');
  fs.mkdirSync(kit);
  fs.chmodSync(kit, 0o555);
  try {
    assert.throws(() => acquireLock(root, { sha: SHA_A }), { code: 'EACCES' });
  } finally {
    fs.chmodSync(kit, 0o755);
  }
});

// The race tests start RACERS processes that call acquireLock at one shared moment, and keep them all alive
// until every answer is in, so a winner is never mistaken for a dead holder. CIKIT_RACE_ROUNDS raises the
// number of rounds per scenario for a longer run.
const RACE_ROUNDS = Number(process.env.CIKIT_RACE_ROUNDS) || 3;
const RACERS = 6;

/** What each of the racers got from acquireLock(root, {sha: 'new'}, options): [{pid, ok}]. */
async function race(root, options = {}) {
  const script = `
    const { acquireLock } = await import(${JSON.stringify(pathToFileURL(STATE_MODULE).href)});
    const { sleepSync } = await import(${JSON.stringify(pathToFileURL(UTIL_MODULE).href)});
    const start = Number(process.env.CIKIT_TEST_START);
    sleepSync(Math.max(0, start - Date.now() - 10));
    while (Date.now() < start) { /* spin the last milliseconds so that everyone goes together */ }
    const got = acquireLock(process.env.CIKIT_TEST_ROOT, { sha: 'new' }, JSON.parse(process.env.CIKIT_TEST_OPTIONS));
    process.stdout.write(JSON.stringify({ pid: process.pid, ok: got.ok }) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const env = { ...process.env, CIKIT_TEST_START: String(Date.now() + 600), CIKIT_TEST_ROOT: root, CIKIT_TEST_OPTIONS: JSON.stringify(options) };
  const racers = Array.from({ length: RACERS }, () => spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'inherit'] }));
  try {
    return await Promise.all(
      racers.map(
        (racer) =>
          new Promise((resolve, reject) => {
            let seen = '';
            racer.once('error', reject);
            racer.once('exit', (code) => reject(new Error(`a racer exited (${code}) before it answered`)));
            racer.stdout.on('data', (chunk) => {
              seen += chunk;
              if (seen.includes('\n')) resolve(JSON.parse(seen.split('\n')[0]));
            });
          }),
      ),
    );
  } finally {
    for (const racer of racers) racer.kill('SIGKILL');
  }
}

/** Run `rounds` races, each on a fresh folder prepared by `prepare(root)`, and check that exactly one racer won. */
async function assertOneWinner(t, prepare, options) {
  for (let round = 0; round < RACE_ROUNDS; round++) {
    const root = tmp(t);
    await prepare(root);
    const answers = await race(root, options);
    const winners = answers.filter((answer) => answer.ok);
    assert.equal(winners.length, 1, `round ${round}: ${JSON.stringify(answers)}`);
    assert.equal(readLock(root).pid, winners[0].pid, `round ${round}: the lock belongs to the winner`);
    assert.equal(fs.existsSync(guardFile(root)), false, `round ${round}: no guard file is left`);
  }
}

test('race: of several processes that take the lock at the same moment on an empty slot, exactly one wins', async (t) => {
  await assertOneWinner(t, () => {});
});

test('race: the same when a stale lock of a dead process is there to be taken over', async (t) => {
  await assertOneWinner(t, async (root) => writeLock(root, { pid: await deadPid(), sha: 'old' }));
});

test('race: the same when the stale lock belongs to a live process that has held it too long', async (t) => {
  await assertOneWinner(t, (root) => writeLock(root, { pid: process.ppid, at: hoursAgo(5), sha: 'old' }), { maxAgeMs: 3600 * 1000 });
});
