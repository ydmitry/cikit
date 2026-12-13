// What cikit remembers about a branch, and the lock a wait takes before it starts (acquireLock gives it
// mutual exclusion; writeLock does not).
//
// Everything lives in <repo>/.cikit/, which git is told to ignore:
//   state/<slug>-<hash>.json   one file per branch (see statePath)
//   logs/<sha7>/               the logs of one commit
//   ESCALATE.md                the hand-off written when the loop gives up
//   wait.lock                  who is waiting right now
import fs from 'node:fs';
import path from 'node:path';
import { git, isPlainObject, nowIso, pidAlive, readJson, sha1, short, sleepSync, writeFileAtomic } from './util.mjs';

/** How long an armed loop counts as armed after its state was last written. */
const ARMED_FOR_MS = 72 * 3600 * 1000;
/** How many verdicts the state keeps; the oldest go first. */
const HISTORY_LIMIT = 40;
/** A lock file that cannot be read is taken to be one that is still being written, until it is this old. */
const UNREADABLE_GRACE_MS = 5000;
/** A takeover guard file this old was left behind by a process that died inside the takeover. */
const ABANDONED_GUARD_MS = 10000;
/** How often acquireLock looks again, and how long it waits between looks, before it gives up. */
const LOCK_ROUNDS = 12;
const LOCK_PAUSE_MS = 5;
/** How much of a branch name is spelled out in its file name; the hash after it covers the whole name. */
const SLUG_LIMIT = 120;

export const kitDir = (root) => path.join(root, '.cikit');
export const escalatePath = (root) => path.join(kitDir(root), 'ESCALATE.md');
const lockPath = (root) => path.join(kitDir(root), 'wait.lock');

const isDirectory = (file) => {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
};

// ============================================================ one state file per branch

/** The branch that is checked out in `root`, or 'HEAD' when none is (detached, or not a repository). */
export function currentBranch(root) {
  const head = git(['symbolic-ref', '--quiet', 'HEAD'], { cwd: root });
  const ref = head.stdout.trim();
  return head.code === 0 && ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : 'HEAD';
}

/** A branch name made safe as a file name: each run of other characters becomes one underscore. */
function slugOf(branch) {
  return branch.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, SLUG_LIMIT) || 'HEAD';
}

/**
 * The state file of a branch. Names like `feat/x` and `feat_x` have the same slug, so the file name also
 * carries the first six hex digits of the SHA-1 of the branch name itself: `feat_x-1a2b3c.json`.
 */
export function statePath(root, branch) {
  return path.join(kitDir(root), 'state', `${slugOf(branch)}-${sha1(branch).slice(0, 6)}.json`);
}

/** The logs folder of one commit, made when missing. */
export function logsDir(root, sha) {
  ensureExcluded(root);
  const dir = path.join(kitDir(root), 'logs', short(sha).replace(/[^A-Za-z0-9]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The state of a branch that has none yet. */
function blankState(branch) {
  return {
    version: 1,
    branch,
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
    provider: null, // the provider `cikit start` worked with (see providerRecord in provider.mjs)
  };
}

/**
 * The saved state of a branch, with every field present. A file that is missing, corrupt, of another
 * version (a newer one included) or about another branch loads as the blank state, and the next saveState
 * overwrites it. Fields the file has but this version does not know stay
 * in the state, so a newer file loses nothing when it is saved again. A list or table of the wrong type is
 * replaced by an empty one, and history entries that are no objects with a commit id are dropped, so the
 * code that reads them does not have to check.
 */
export function loadState(root, branch = currentBranch(root)) {
  const stored = readJson(statePath(root, branch), null);
  if (!isPlainObject(stored) || stored.version !== 1 || stored.branch !== branch) return blankState(branch);

  const state = { ...blankState(branch), ...stored };
  for (const key of ['pushes', 'history', 'reviews_seen']) {
    if (!Array.isArray(state[key])) state[key] = [];
  }
  if (!isPlainObject(state.reruns)) state.reruns = {};
  state.pushes = state.pushes.filter(isPlainObject);
  state.history = state.history.filter((entry) => isPlainObject(entry) && typeof entry.sha === 'string');
  return state;
}

/** Write the state of `st.branch`, stamp `updated_at`, and return `st`. */
export function saveState(root, st) {
  if (typeof st?.branch !== 'string') throw new TypeError('saveState: the state has no branch name');
  ensureExcluded(root);
  st.updated_at = nowIso();
  writeFileAtomic(statePath(root, st.branch), `${JSON.stringify(st, null, 2)}\n`);
  return st;
}

// ============================================================ keeping .cikit/ out of git

// Every way a line of an exclude file can name the folder as it is, besides the one we write. Git drops
// trailing spaces and a carriage return from a line; leading spaces, tabs and anything else stay.
const NAMES_THE_KIT_DIR = new Set(['.cikit', '.cikit/', '/.cikit', '/.cikit/']);

/**
 * Make git ignore `.cikit/` for this clone, without touching any file that is committed: add `/.cikit/` to
 * info/exclude unless a line there already names the folder. All worktrees of a clone share one exclude
 * file, in the common git folder, so a linked worktree is covered by the same line. Does nothing, and does
 * not fail, outside a repository or when the file cannot be written; the person can ignore the folder by hand.
 */
export function ensureExcluded(root) {
  const common = git(['rev-parse', '--git-common-dir'], { cwd: root });
  if (common.code !== 0) return;
  const file = path.join(path.resolve(root, common.stdout.trim()), 'info', 'exclude');

  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // No file yet.
  }
  if (text.split(/\r?\n/).some((line) => NAMES_THE_KIT_DIR.has(line.replace(/[ \r]+$/, '')))) return;

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}/.cikit/\n`);
  } catch {
    // A git folder we may not write to.
  }
}

/**
 * The folder that holds `.cikit/state`, looking from `cwd` (default: the current folder) up to the top of
 * the file system; null when there is none. It reads the file system only, never git, so hooks can call it often.
 */
export function findKitRoot(cwd) {
  let dir = path.resolve(cwd || process.cwd());
  for (;;) {
    if (isDirectory(path.join(dir, '.cikit', 'state'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// ============================================================ is the loop on, what happened so far

/** True when the loop is armed, not escalated or done, and its state was written within the last 72 hours. */
export function isActive(st) {
  const running = Boolean(st && st.active) && !(st.escalated || st.done);
  if (!running) return false;
  const idleMs = Date.now() - Date.parse(st.updated_at || st.started_at || '');
  return idleMs < ARMED_FOR_MS; // no usable time makes idleMs NaN, which is never below the limit
}

/**
 * Put `entry`, the verdict on one head commit, into the history with the time it was reached. The history
 * has at most one entry per commit: an older entry for the same commit is dropped first, so the list runs
 * in the order the verdicts were reached. Beyond 40 entries the oldest are cut.
 */
export function recordVerdict(st, entry) {
  const others = (st.history ?? []).filter((recorded) => recorded.sha !== entry.sha);
  st.history = [...others, { ...entry, at: nowIso() }].slice(-HISTORY_LIMIT);
}

/** The history entries whose commit ended red, oldest first. */
export const redEntries = (st) => (st.history ?? []).filter((entry) => entry.verdict === 'RED');

/** How many attempts the loop has spent: one for each commit that ended red. */
export const redAttempts = (st) => redEntries(st).length;

/** The two newest red entries, older first, or null while there are fewer than two. */
function lastTwoReds(st) {
  const reds = redEntries(st);
  return reds.length < 2 ? null : [reds[reds.length - 2], reds[reds.length - 1]];
}

/**
 * Did the last fix change nothing? True when the red commit after an earlier red one reports no signature
 * the earlier one did not already report. Both entries need a list of signatures, and the later list must
 * not be empty; with fewer than two red commits the answer is false.
 */
export function repeatFailure(st) {
  const pair = lastTwoReds(st);
  if (!pair) return false;
  const [earlier, later] = pair;
  if (!Array.isArray(earlier.signatures) || !Array.isArray(later.signatures) || later.signatures.length === 0) return false;
  const known = new Set(earlier.signatures);
  const added = later.signatures.filter((signature) => !known.has(signature));
  return added.length === 0;
}

// ============================================================ the wait lock

// The lock is the file .cikit/wait.lock, a JSON record {pid, at, ...what the caller adds}. acquireLock
// takes it so that exactly one of any number of processes succeeds; writeLock only overwrites it.

const takeoverPath = (root) => `${lockPath(root)}.takeover`;
const lockRecord = (data) => Object.assign({ pid: process.pid, at: nowIso() }, data);

/** Remove a file, and say nothing when that is not possible. */
function tryRemove(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Left for whoever can.
  }
}

/** Create `file` with `text` unless it exists already; true when this call is the one that created it. */
function createExclusive(file, text) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeSync(fd, text);
  } catch (e) {
    tryRemove(file); // no half-written lock to confuse the next process
    throw e;
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/**
 * What is at the lock path right now: {kind: 'gone'}; {kind: 'record', holder, mtimeMs}; or
 * {kind: 'unreadable', mtimeMs} for a file that is empty, damaged or not a record (usually one whose writer has
 * created it and not yet filled it). A file that cannot even be opened counts as just changed.
 */
function lookAtLock(root) {
  let fd;
  try {
    fd = fs.openSync(lockPath(root), 'r');
  } catch (e) {
    return e.code === 'ENOENT' ? { kind: 'gone' } : { kind: 'unreadable', mtimeMs: Date.now() };
  }
  try {
    const { mtimeMs } = fs.fstatSync(fd); // from the same file as the text, even if the path is replaced meanwhile
    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch {
      // Not JSON (yet).
    }
    return isPlainObject(parsed) ? { kind: 'record', holder: parsed, mtimeMs } : { kind: 'unreadable', mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

/** Something that tells one lock file from the next one at the same path. */
const identityOf = (seen) => (seen.kind === 'record' ? `record ${seen.holder.pid} ${seen.holder.at}` : `${seen.kind} ${seen.mtimeMs}`);

/** Whether the lock that was seen may be removed: nobody is holding it any more, or the caller does not honour the hold. */
function mayBeTaken(seen, { maxAgeMs, accept }) {
  if (seen.kind === 'unreadable') return Date.now() - seen.mtimeMs > UNREADABLE_GRACE_MS;
  const { holder } = seen;
  if (holder.pid === process.pid || !pidAlive(holder.pid)) return true;
  if (Number.isFinite(maxAgeMs) && !(Date.now() - Date.parse(holder.at) < maxAgeMs)) return true;
  return typeof accept === 'function' && accept(holder) === true;
}

/**
 * Run `action` while this process holds the takeover guard, the second exclusive file next to the lock.
 * Everything that removes the lock does it inside the guard and looks at the lock again first, so a removal
 * decided on what was seen a moment ago cannot hit a lock that has changed hands since. Waits up to about
 * 60 ms for a busy guard, and breaks one that is older than 10 s (its owner died inside it). Returns
 * `{ran: true, value}`, or `{ran: false}` when the guard stayed busy and `action` did not run. A file-system
 * error other than "the guard exists" is thrown.
 */
function underGuard(root, action) {
  const guard = takeoverPath(root);
  for (let round = 0; round < LOCK_ROUNDS; round++) {
    if (createExclusive(guard, String(process.pid))) {
      try {
        return { ran: true, value: action() };
      } finally {
        tryRemove(guard);
      }
    }
    try {
      if (Date.now() - fs.statSync(guard).mtimeMs > ABANDONED_GUARD_MS) tryRemove(guard);
    } catch {
      // It went away by itself.
    }
    sleepSync(LOCK_PAUSE_MS);
  }
  return { ran: false };
}

/**
 * Remove the stale lock `seen`, inside the guard and only if it is still that lock: two processes that saw
 * the same stale lock must not both remove it, or the slower one would delete the lock the faster one has
 * just made. False when the guard stayed busy.
 */
function removeStale(root, seen) {
  return underGuard(root, () => {
    const now = lookAtLock(root);
    if (now.kind !== 'gone' && identityOf(now) === identityOf(seen)) tryRemove(lockPath(root));
  }).ran;
}

/**
 * Take the wait lock for this process, so that only one process waits at a time. Of any number of processes
 * that call this together, exactly one gets `{ok: true}`. The others get `{ok: false, holder, reason}`:
 *  - `reason: 'held'`: a live process holds the lock; `holder` is its record ({pid, at, ...}, as written).
 *  - `reason: 'busy'`: no decision could be reached in about 60 ms, for example because the lock file is
 *    still being filled in or another process is in the middle of a takeover. `holder` is the last record
 *    seen, or null, and may belong to a process that is gone: do not report it as a waiter.
 *
 * A lock that is already there is respected unless it is stale: its process is gone, it is this process's
 * own, it is older than `maxAgeMs` (when given), it has been unreadable for a few seconds, or
 * `accept(holder)` returns true (asked only about holders that are alive and not too old). A stale lock is
 * replaced. Fields in `data` win over pid and at in the record.
 *
 * A file-system error other than "the lock is already there" (a folder that cannot be written, `.cikit`
 * being a file) is thrown, not reported as a result; the caller reports it as an error.
 */
export function acquireLock(root, data, { maxAgeMs = Infinity, accept } = {}) {
  ensureExcluded(root);
  fs.mkdirSync(kitDir(root), { recursive: true });
  const text = JSON.stringify(lockRecord(data));

  let holder = null;
  for (let round = 0; round < LOCK_ROUNDS; round++) {
    if (createExclusive(lockPath(root), text)) return { ok: true };
    const seen = lookAtLock(root);
    if (seen.kind === 'gone') continue; // released since our try
    holder = seen.kind === 'record' ? seen.holder : null;
    if (mayBeTaken(seen, { maxAgeMs, accept })) {
      if (!removeStale(root, seen)) break;
    } else if (seen.kind === 'unreadable') {
      sleepSync(LOCK_PAUSE_MS); // a writer is between creating the file and filling it: look again in a moment
    } else {
      return { ok: false, holder, reason: 'held' };
    }
  }
  return { ok: false, holder, reason: 'busy' };
}

/** The lock as written ({pid, at, ...}), also when its process is gone; null when there is none. */
export function readLock(root) {
  const lock = readJson(lockPath(root), null);
  return isPlainObject(lock) ? lock : null;
}

/**
 * Write the lock for this process whatever is there: no check, no mutual exclusion. Use acquireLock to
 * take the lock; this is for a caller that has already decided to replace it. Fields in `data` win over
 * pid and at, so a caller can describe another process.
 */
export function writeLock(root, data) {
  ensureExcluded(root);
  writeFileAtomic(lockPath(root), JSON.stringify(lockRecord(data)));
}

/**
 * Remove the lock when it is this process's own; a lock another process wrote stays. The removal runs inside
 * the takeover guard and looks at the lock again there, so a takeover that happened while this process was
 * on its way out cannot lose the new holder its lock. A release never hangs or fails: if the guard stays
 * busy or cannot be made, the lock is released without it.
 */
export function clearLock(root) {
  if (readLock(root)?.pid !== process.pid) return;
  const release = () => {
    if (readLock(root)?.pid === process.pid) tryRemove(lockPath(root));
  };
  try {
    if (underGuard(root, release).ran) return;
  } catch {
    // No guard file can be made here.
  }
  release();
}

/**
 * A look at the lock, without taking it: the record of another process that is still running, or null. A
 * lock whose process has ended, and this process's own lock, give null. Use acquireLock to take the lock.
 */
export function activeWaiter(root) {
  const lock = readLock(root);
  return lock && lock.pid !== process.pid && pidAlive(lock.pid) ? lock : null;
}
