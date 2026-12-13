// The work tree and the remote: what the work tree looks like right now, the guarded push, the base branch
// brought in, and the bounded rerun. Git does the pushing and the syncing; the provider is asked only for the
// change request (to know its base and its head), for the checks, and to rerun them.
import fs from 'node:fs';
import path from 'node:path';
import { classify, selectRelevant } from './checks.mjs';
import { DEFAULTS } from './config.mjs';
import { askProvider, reasonOf } from './provider.mjs';
import { currentBranch, loadState, saveState } from './state.mjs';
import { UsageError, git, isPlainObject, matchesAny, nowIso, oneLine, runnerWaits, short } from './util.mjs';

/** Files up to this number are fingerprinted by their content; each one more is fingerprinted by its size. */
const CONTENT_FINGERPRINT_LIMIT = 400;

/** The markers of a merge, rebase or cherry-pick under the git folder, with the git command that continues or abandons it. A name here means that operation is under way. */
const OPERATIONS = {
  'rebase-merge': 'rebase',
  'rebase-apply': 'rebase',
  MERGE_HEAD: 'merge',
  CHERRY_PICK_HEAD: 'cherry-pick',
};
const OPERATION_MARKERS = Object.keys(OPERATIONS);

/**
 * The paths git reports as changed, as [{file, untracked}]. Git's NUL-separated form is read, which prints a
 * name as it is on disk: the quoted form turns accents and odd characters into escapes. A rename or a copy is
 * followed by a second field with its origin, which is skipped. An untracked folder is one path with a
 * trailing slash. Not a repository gives an empty list.
 */
function changedPaths(root) {
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], { cwd: root });
  if (status.code !== 0) return [];
  const fields = status.stdout.split('\0');
  const changed = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field.length < 4) continue; // the empty field after the last NUL
    const code = field.slice(0, 2);
    changed.push({ file: field.slice(3), untracked: code === '??' });
    if (/[RC]/.test(code)) i += 1;
  }
  return changed;
}

/** Content fingerprints, as {file: fingerprint}, for files that exist and are plain files. A failed hashing gives 'unknown'. */
function contentFingerprints(root, files) {
  if (files.length === 0) return {};
  const hashed = git(['hash-object', '--', ...files], { cwd: root });
  const hashes = hashed.stdout.split('\n');
  return Object.fromEntries(files.map((file, i) => [file, hashed.code === 0 && hashes[i] ? hashes[i] : 'unknown']));
}

/**
 * What differs from HEAD in the work tree, as {path: {fp, untracked}}. `fp` tells one state of a file from
 * another: the git hash of its content, 'deleted', 'dir' for a folder, `link:<target>` for a symbolic link, and
 * `size:<bytes>` for the files past the first 400, which are not hashed. Two snapshots with the same fingerprint
 * for a path hold the same change there.
 */
export function worktreeSnapshot(root) {
  const snapshot = {};
  const toHash = [];
  for (const { file, untracked } of changedPaths(root)) {
    let stat = null;
    try {
      stat = fs.lstatSync(path.join(root, file));
    } catch {
      // Gone from the disk.
    }
    if (!stat) snapshot[file] = { fp: 'deleted', untracked };
    else if (stat.isDirectory()) snapshot[file] = { fp: 'dir', untracked };
    else if (stat.isSymbolicLink()) snapshot[file] = { fp: `link:${fs.readlinkSync(path.join(root, file))}`, untracked };
    else if (toHash.length >= CONTENT_FINGERPRINT_LIMIT) snapshot[file] = { fp: `size:${stat.size}`, untracked };
    else {
      snapshot[file] = { fp: null, untracked }; // filled in below; this keeps the order git gave
      toHash.push(file);
    }
  }
  const hashes = contentFingerprints(root, toHash);
  for (const file of toHash) snapshot[file].fp = hashes[file];
  return snapshot;
}

/** The name of the merge or rebase that is under way in the work tree, or null. */
function operationUnderWay(root) {
  const gitDir = git(['rev-parse', '--git-dir'], { cwd: root });
  if (gitDir.code !== 0) return null;
  const folder = path.resolve(root, gitDir.stdout.trim()); // the folder of this work tree, also when it is a linked one
  return OPERATION_MARKERS.find((marker) => fs.existsSync(path.join(folder, marker))) ?? null;
}

/**
 * The state of the work tree against the loop that began in it. `st.baseline`, taken when the loop was
 * armed, tells what was already changed before the loop: with it, `dirtyFiles` holds the files whose state is
 * not the one recorded (new files included) and `preexisting` counts the others; without it, `dirtyFiles`
 * holds the modified tracked files and untracked files are not the loop's concern.
 * Returns {head, branch, detached, dirty, dirtyFiles, trackedDirtyFiles, preexisting, midOp}; `branch` is
 * 'HEAD' while no branch is checked out, and `midOp` names an unfinished merge, rebase or cherry-pick.
 */
export function localStatus(root, st = null) {
  const head = git(['rev-parse', 'HEAD'], { cwd: root }).stdout.trim();
  const branch = currentBranch(root);
  const snapshot = worktreeSnapshot(root);
  const files = Object.keys(snapshot);
  const trackedDirtyFiles = files.filter((file) => !snapshot[file].untracked);

  const baseline = isPlainObject(st?.baseline) ? st.baseline : null;
  const asRecorded = (file) => Object.hasOwn(baseline, file) && baseline[file] === snapshot[file].fp;
  const dirtyFiles = baseline ? files.filter((file) => !asRecorded(file)) : trackedDirtyFiles;
  const preexisting = baseline ? files.length - dirtyFiles.length : 0;
  return { head, branch, detached: branch === 'HEAD', dirty: dirtyFiles.length > 0, dirtyFiles, trackedDirtyFiles, preexisting, midOp: operationUnderWay(root) };
}

// ====================================================================== talking to the provider

/** A commit id as git prints it: what may be handed back to git as an argument. */
const COMMIT_ID = /^[0-9a-f]{40,64}$/i;

/**
 * The change request `number` (the one of the current branch when there is no number) as {change}, or as
 * {error: {kind, message}} when the provider has none, fails or does not answer in time. Never throws; the message is one line.
 * `options` are those of askProvider (the limit of the call).
 */
export async function lookUpChange(provider, root, number, options) {
  if (!provider || typeof provider.change !== 'function') return { error: { kind: 'error', message: 'there is no provider to ask' } };
  const asked = await askProvider(provider, 'change', { cwd: root, number }, options);
  if (asked.thrown) return { error: { kind: 'error', message: asked.thrown } };
  const answer = asked.value;
  if (!answer || typeof answer !== 'object') return { error: { kind: 'error', message: `provider ${oneLine(provider.id)} gave no answer in change()` } };
  if (answer.error) {
    const { kind, message } = typeof answer.error === 'object' ? answer.error : { message: answer.error };
    return { error: { kind: kind ?? 'error', message: oneLine(message ?? 'the provider reported an error') } };
  }
  return { change: answer };
}

/** The last lines of what a git command said, as indented lines that cannot begin with a key of ours. */
function whatGitSaid(result, count = 6) {
  const text = (result.stderr || '').trim() || (result.stdout || '').trim();
  const lines = text.split('\n').map((line) => oneLine(line)).filter(Boolean);
  return lines.slice(-count).map((line) => `  ${line}`);
}

/**
 * Why a git command that talks to a remote failed, as one line: the first `fatal:` line of what it said, else its last
 * two lines, else `fallback`. (The last line alone is often a fragment of advice: "and the repository exists.")
 */
function whyGitFailed(result, fallback) {
  const lines = whatGitSaid(result, Infinity).map((line) => line.trim());
  const fatal = lines.find((line) => line.startsWith('fatal:'));
  return fatal ?? (lines.slice(-2).join('; ') || fallback);
}

/** Up to `limit` names, one line each, joined; the rest are counted. */
function nameList(names, limit) {
  const shown = names.slice(0, limit).map((name) => oneLine(name)).join(', ');
  return names.length > limit ? `${shown} (and ${names.length - limit} more)` : shown;
}

// ===================================================================== what must not be pushed

/**
 * Patterns for lines that quiet a check without fixing what it found, each with what it does. The edit guard reads the same
 * list. It is data, like the protected paths: it holds patterns of several test runners, linters and CI systems (such as
 * one CI system's `continue-on-error: true` and `if: false`), and an entry for one more never changes how the core decides.
 */
export const WEAKEN_PATTERNS = [
  [/\b(?:it|test|describe|context|suite)\.skip\s*\(/, 'skips a test'],
  [/\b(?:xit|xdescribe|xtest|xcontext)\s*\(/, 'skips a test'],
  [/\b(?:it|test|describe|context)\.only\s*\(|\b(?:fit|fdescribe)\s*\(/, 'focuses tests, so the others stop running'],
  [/eslint-disable/, 'suppresses lint'],
  [/@ts-(?:ignore|nocheck|expect-error)\b/, 'suppresses the type checker'],
  [/\bcontinue-on-error:\s*true\b/, 'lets a CI step fail silently'],
  [/^\s*if:\s*(?:false|\$\{\{\s*false\s*\}\})\s*$/, 'disables a CI job or step'],
  [/--passWithNoTests\b/, 'lets an empty test run pass'],
  [/\bjest\.retryTimes\s*\(|\bretries:\s*[1-9]|\.retries\(\s*[1-9]/, 'adds retries that can hide a real failure'],
  [/\|\|\s*true\s*(?:$|[;)#])/, 'swallows a command failure'],
];

/**
 * The lines of `text` that weaken a check, as [{why, line}] in the order they stand: one hit for each line (the
 * first pattern that fits), the line cut to 140 characters and made one line of text.
 */
export function weakeningIn(text) {
  const hits = [];
  for (const line of String(text ?? '').split('\n')) {
    const found = WEAKEN_PATTERNS.find(([pattern]) => pattern.test(line));
    if (found) hits.push({ why: found[1], line: oneLine(line, 140) });
  }
  return hits;
}

/**
 * The added lines of a diff made with no context lines. A line counts only inside a hunk, so a line of the
 * file that starts with "++" (which the diff shows as "+++") is not taken for a header. In the combined diff of a
 * merge (`@@@` hunks, one column of marks for each parent) a line is the merge's own when it is added against every
 * parent, so all the columns hold a "+"; the columns are left off the line.
 */
function addedLines(diff) {
  const added = [];
  let columns = 0; // 0 outside a hunk, else the width of the marks in front of a line: 1 for a plain diff, 2 or more for a combined one
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --')) columns = 0; // diff --git, diff --cc, diff --combined
    else if (line.startsWith('@@')) columns = /^@+/.exec(line)[0].length - 1;
    else if (columns > 0 && line.startsWith('+'.repeat(columns))) added.push(line.slice(columns));
  }
  return added;
}

/** The settings are a file of the repository; so a push that changes it is always one that changes the guard. */
const ALWAYS_PROTECTED = '.cikitrc.json';

/** The globs of the files a push must not change without --allow-protected: the settings' list (entries that are not text are skipped) and the settings file. */
export function protectedGlobs(cfg) {
  const listed = Array.isArray(cfg?.guard?.protected_paths) ? cfg.guard.protected_paths : DEFAULTS.guard.protected_paths;
  return [...listed.filter((glob) => typeof glob === 'string' && glob !== ''), ALWAYS_PROTECTED];
}

// ============================================================================== conflicts, hints

const LOCKFILES = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|go\.sum)$/;
const GENERATED = /(?:^|\/)(?:dist|build|generated|__generated__|__snapshots__)\/|\.snap$|\.min\.(?:js|css)$|\.generated\./;

/** What to do with a file that conflicts, by the kind of file. */
export function conflictHint(file) {
  if (LOCKFILES.test(file)) return 'lockfile: take the base version, then regenerate it with the package manager instead of merging it by hand';
  if (GENERATED.test(file)) return 'generated: build it again from its source instead of merging it';
  return 'edit it by hand; if both sides rewrote the same logic, escalate';
}

/** The line of a conflicting file, with its hint. */
const conflictLine = (file) => `  conflict: ${oneLine(file)}  (${conflictHint(file)})`;

/** The unmerged files of the work tree, as raw names. */
function unmergedFiles(root) {
  return git(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: root }).stdout.split('\0').filter(Boolean);
}

// ===================================================================== the remote and the base

/** The environment of every git command that may talk to a remote: it never asks a person for anything. */
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0' };
const ASK_TIMEOUT_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 120 * 1000;
const WRITE_TIMEOUT_MS = 5 * 60 * 1000;

const setting = (root, key) => {
  const found = git(['config', '--get', key], { cwd: root });
  return found.code === 0 ? found.stdout.trim() : '';
};

/**
 * Where `git push` of `branch` goes: {remote, remoteBranch, elsewhere}. The remote is the push remote of the
 * branch, else `remote.pushDefault`, else the remote the branch tracks, else origin. The branch there is the
 * branch's own name. A branch that tracks a branch of that remote under another name (`git switch -c fix
 * origin/main` tracks main) goes there only when `headBranch`, the branch of its change request, is that name;
 * else `elsewhere` holds the tracked name and `remoteBranch` is still the branch's own name.
 */
export function pushTarget(root, branch, headBranch = null) {
  const tracked = setting(root, `branch.${branch}.remote`);
  const remote = setting(root, `branch.${branch}.pushRemote`) || setting(root, 'remote.pushDefault') || tracked || 'origin';
  const upstream = setting(root, `branch.${branch}.merge`);
  const trackedName = tracked === remote && upstream.startsWith('refs/heads/') ? upstream.slice('refs/heads/'.length) : null;
  const differs = trackedName !== null && trackedName !== branch;
  const accepted = differs && trackedName === headBranch;
  return { remote, remoteBranch: accepted ? trackedName : branch, elsewhere: differs && !accepted ? trackedName : null };
}

/**
 * The commit that the branch of the target has on the remote: {sha, authoritative}. `sha` is null when the
 * remote has no such branch (or, when it cannot be asked, the clone has no tracking ref for it); `authoritative`
 * is false when the sha is the clone's memory of the remote and not what the remote said just now; `said` is then
 * why the remote could not be read.
 */
function remoteTip(root, { remote, remoteBranch }) {
  const ref = `refs/heads/${remoteBranch}`;
  const asked = git(['ls-remote', '--', remote, ref], { cwd: root, timeout: ASK_TIMEOUT_MS, env: NO_PROMPT });
  if (asked.code === 0) {
    const [id] = asked.stdout.split('\n').map((line) => line.split('\t')).find(([, name]) => name === ref) ?? [];
    return { sha: COMMIT_ID.test(id ?? '') ? id.toLowerCase() : null, authoritative: true };
  }
  const remembered = git(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${remoteBranch}`], { cwd: root });
  return { sha: remembered.code === 0 ? remembered.stdout.trim() : null, authoritative: false, said: whyGitFailed(asked, 'git ls-remote failed') };
}

/** True when `older` is `newer` or one of its ancestors. A commit this clone does not have is no ancestor. */
const isAncestor = (root, older, newer) => git(['merge-base', '--is-ancestor', older, newer], { cwd: root }).code === 0;

/** A commit id, also a shortened one, that may be handed to git. */
const SOME_COMMIT_ID = /^[0-9a-f]{4,64}$/i;

/**
 * Whether the local branch `branch` once held the commit `sha`: cikit pushed it from the branch (`st.pushes`), or it is
 * an ancestor of (or is) a commit that the reflog of the branch records. A commit that was only fetched, and never part
 * of the branch, was not held, nor is one this clone does not have. This is what git's --force-if-includes asks; git
 * does not ask it beside a lease with an explicit commit, so cikit asks it itself. A rebase keeps the old tip in the
 * reflog, so a rebased branch still holds it. Without a reflog (core.logAllRefUpdates off) only cikit's own pushes count.
 */
export function branchHeld(root, st, branch, sha) {
  const id = String(sha ?? '').toLowerCase();
  if (!SOME_COMMIT_ID.test(id)) return false;
  if ((st?.pushes ?? []).some((push) => typeof push.sha === 'string' && push.sha.toLowerCase() === id)) return true;
  if (!isBranchName(root, branch) || !hasCommit(root, id)) return false; // the check below would skip a commit the clone lacks
  const reflog = git(['reflog', 'show', '--format=%H', `refs/heads/${branch}`, '--'], { cwd: root });
  const entries = [...new Set(reflog.stdout.split('\n').map((line) => line.trim()).filter((line) => SOME_COMMIT_ID.test(line)))];
  if (reflog.code !== 0 || entries.length === 0) return false;
  // The commits reachable from `id` and from no entry: none when `id` is an ancestor of an entry. One walk for all the entries.
  const outside = git(['rev-list', '--count', '--ignore-missing', '--stdin'], { cwd: root, input: `${[id, ...entries.map((entry) => `^${entry}`)].join('\n')}\n` });
  return outside.code === 0 && outside.stdout.trim() === '0';
}

// ======================================================================================== sync

/** The strategy that brings the base in, 'merge' or 'rebase', from `sync.strategy` (CIKIT_SYNC_STRATEGY overrides it). Anything else is a usage error. */
export function syncStrategy(cfg) {
  const value = cfg?.sync?.strategy ?? DEFAULTS.sync.strategy;
  if (value === 'merge' || value === 'rebase') return value;
  const shown = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  throw new UsageError(`sync.strategy (CIKIT_SYNC_STRATEGY) must be "merge" or "rebase", not "${oneLine(shown, 40)}"`);
}

/** The remote that holds the base branch: `sync.base_remote` when set, else origin, else the first remote. */
function baseRemote(root, cfg) {
  const named = cfg?.sync?.base_remote;
  if (typeof named === 'string' && named.trim() !== '' && !named.trim().startsWith('-')) return named.trim();
  const remotes = git(['remote'], { cwd: root }).stdout.split('\n').filter(Boolean);
  return remotes.includes('origin') ? 'origin' : (remotes[0] ?? 'origin');
}

/** True for a name that can be the name of a branch. Nothing else is put into a ref name or a refspec. */
const isBranchName = (root, name) => typeof name === 'string' && name !== '' && git(['check-ref-format', `refs/heads/${name}`], { cwd: root }).code === 0;

/**
 * How the branch stands against its base: {remote, base, baseRef, tracking, fetched, fetchError, behind, ahead,
 * conflicts, action, mergeable, mergeState}. The base is fetched first (`fetch: false` leaves it); `behind`,
 * `ahead` and `conflicts` are null when they could not be worked out. `action` is RESOLVE_CONFLICTS (git or
 * the host says the branch conflicts), UPDATE_REQUIRED (the host will not merge a branch that is behind),
 * OPTIONAL (behind, nothing requires an update) or NONE. The work tree is not touched.
 */
export function syncStatus({ root, cfg, change, fetch = true }) {
  const remote = baseRemote(root, cfg);
  const base = change?.baseBranch;
  const usable = isBranchName(root, base);
  const baseRef = `${remote}/${usable ? base : '?'}`;
  const tracking = `refs/remotes/${baseRef}`;

  let fetched = false;
  let fetchError = usable ? null : 'the change request names no base branch that git can use';
  if (usable && fetch) {
    // An explicit refspec: a clone that tracks one branch only still gets the base into its own tracking ref.
    const got = git(['fetch', '--quiet', '--', remote, `+refs/heads/${base}:${tracking}`], { cwd: root, timeout: FETCH_TIMEOUT_MS, env: NO_PROMPT });
    fetched = got.code === 0;
    if (!fetched) fetchError = whyGitFailed(got, 'git fetch failed');
  }

  const count = (range) => {
    const counted = usable ? git(['rev-list', '--count', range, '--'], { cwd: root }) : { code: 1 };
    return counted.code === 0 ? Number.parseInt(counted.stdout.trim(), 10) : null;
  };
  const behind = count(`HEAD..${tracking}`);
  const ahead = count(`${tracking}..HEAD`);

  // `merge-tree` writes the merge it would make as a tree and touches neither the index nor the work tree.
  let conflicts = null;
  if (usable) {
    const tried = git(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', tracking], { cwd: root });
    if (tried.code === 0) conflicts = [];
    else if (tried.code === 1) conflicts = tried.stdout.split('\0').slice(1).filter(Boolean); // the first field is the tree
  }

  let action = 'NONE';
  if (conflicts?.length || change?.mergeable === 'CONFLICTING') action = 'RESOLVE_CONFLICTS';
  else if (change?.mergeState === 'BEHIND') action = 'UPDATE_REQUIRED';
  else if (behind > 0) action = 'OPTIONAL';
  return { remote, base, baseRef, tracking, fetched, fetchError, behind, ahead, conflicts, action, mergeable: change?.mergeable, mergeState: change?.mergeState };
}

/** The report of `syncStatus`: SYNC, SYNC_ACTION, then what to do. */
export function renderSync(s, change) {
  const stale = s.fetched ? '' : ' (base not fetched; counts may be stale)';
  const head = `SYNC pr=#${oneLine(change.number)} base=${oneLine(s.base ?? '?')} merge_state=${oneLine(s.mergeState)} mergeable=${oneLine(s.mergeable)} behind=${s.behind ?? '?'} ahead=${s.ahead ?? '?'}${stale}`;
  const lines = [head, `SYNC_ACTION=${s.action}`];
  const baseRef = oneLine(s.baseRef);
  if (s.action === 'RESOLVE_CONFLICTS') {
    lines.push(`The branch cannot be merged with ${baseRef} as it is, and CI for the change may not start until that is sorted out. Run: cikit sync --apply`);
    for (const file of s.conflicts ?? []) lines.push(conflictLine(file));
  } else if (s.action === 'UPDATE_REQUIRED') {
    lines.push(`The host will not merge this branch until it contains ${oneLine(s.base)}. Bring it in with cikit sync --apply and let your next push carry it.`);
  } else if (s.action === 'OPTIONAL') {
    lines.push(`${oneLine(s.base)} has ${s.behind} commit${s.behind === 1 ? '' : 's'} that this branch lacks, but nothing asks for them. Do not update now: a new base restarts CI.`);
  } else if (s.behind === null) {
    lines.push(`Cannot compare with ${baseRef}${s.fetchError ? `: ${s.fetchError}` : ''}.`);
  } else lines.push('Nothing to do.');
  return lines.join('\n');
}

const syncRefused = (reason, lines) => ({ result: 'REFUSED', reason, text: [`SYNC_RESULT=REFUSED reason=${reason}`, ...lines].join('\n') });
const syncFailed = (lines) => ({ result: 'FAILED', text: ['SYNC_RESULT=FAILED', ...lines].join('\n') });

/**
 * Bring the base in with `sync.strategy`: {result, text}, where result is OK, UP_TO_DATE, CONFLICTS (the merge
 * or rebase is left open for the person to finish), REFUSED (a detached HEAD, an operation under way, changed
 * tracked files) or FAILED. A strategy that is neither merge nor rebase is a UsageError.
 */
export function syncApply({ root, cfg, change }) {
  const strategy = syncStrategy(cfg);
  const here = localStatus(root);
  if (here.detached) return syncRefused('DETACHED_HEAD', ['HEAD is not on a branch. Check out the branch first: git switch <branch>']);
  if (here.midOp) return syncRefused('OPERATION_IN_PROGRESS', [`A ${OPERATIONS[here.midOp]} is still in progress. Finish it (git ${OPERATIONS[here.midOp]} --continue) or back out of it (git ${OPERATIONS[here.midOp]} --abort) first.`]);
  if (here.trackedDirtyFiles.length > 0) return syncRefused('DIRTY', [`Commit or stash these files before the base comes in: ${nameList(here.trackedDirtyFiles, 8)}`]);

  const s = syncStatus({ root, cfg, change });
  const baseRef = oneLine(s.baseRef);
  if (!s.fetched) return syncFailed([`Could not fetch ${baseRef}${s.fetchError ? `: ${s.fetchError}` : ''}.`]);
  if (s.behind === null) return syncFailed([`Could not compare the branch with ${baseRef}.`]);
  if (s.behind === 0) return { result: 'UP_TO_DATE', text: `SYNC_RESULT=UP_TO_DATE\nThe branch already has everything in ${baseRef}.` };

  const quiet = { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no', ...NO_PROMPT };
  // The merge message names the branch as `git merge origin/main` would; the ref itself is passed in full, which no branch or tag name can shadow.
  const args = strategy === 'rebase' ? ['rebase', s.tracking] : ['merge', '--no-edit', '-m', `Merge remote-tracking branch '${s.baseRef}' into ${here.branch}`, s.tracking];
  const done = git(args, { cwd: root, env: quiet, timeout: WRITE_TIMEOUT_MS });
  if (done.code === 0) {
    const lease = strategy === 'rebase' ? ' (the history was rewritten, so that push is a --force-with-lease pinned to the commit you last pushed)' : '';
    return { result: 'OK', text: `SYNC_RESULT=OK strategy=${strategy} onto=${baseRef}\nRun your local checks, then run: cikit push${lease}` };
  }

  // A conflict leaves the operation open with files unmerged. Any other stop of git leaves either nothing (no
  // identity, a hook that refused) or an open operation with no conflict to show (a rebase that stopped on its own).
  const unmerged = unmergedFiles(root);
  if (unmerged.length === 0) {
    const open = operationUnderWay(root);
    if (!open) return syncFailed(whatGitSaid(done));
    return syncFailed([...whatGitSaid(done), `  a ${OPERATIONS[open]} is still open: git ${OPERATIONS[open]} --abort`]);
  }
  const lines = [`SYNC_RESULT=CONFLICTS strategy=${strategy} onto=${baseRef}`, ...unmerged.map(conflictLine)];
  lines.push(
    strategy === 'rebase'
      ? 'Fix each file and stage it with `git add`, then run `git rebase --continue`; it may stop again at the next commit. To give up: `git rebase --abort`.'
      : 'Fix each file and stage it with `git add`, then run `git merge --continue`. To give up: `git merge --abort`.',
  );
  lines.push('If choosing a side is not your call, abort and hand it over: cikit escalate "<which files conflict and what you need decided>"');
  return { result: 'CONFLICTS', text: lines.join('\n'), unmerged };
}

// ======================================================================================== push

/** What a push and a rerun tell the agent to do next. With a runner that waits for CI (CIKIT_RUNNER_WAITS=1) the agent only ends its turn. */
const NEXT_IN_RUNNER_MODE = 'Next: end your turn.';
const nextAfterPush = () => (runnerWaits() ? NEXT_IN_RUNNER_MODE : 'Next: start `cikit wait` in the background and end your turn. Do not poll.');
const nextAfterRerun = () => (runnerWaits() ? NEXT_IN_RUNNER_MODE : 'Next: start `cikit wait` in the background and end your turn.');

const pushRefused = (reason, lines) => ({ result: 'REFUSED', reason, text: [`PUSH_RESULT=REFUSED reason=${reason}`, ...lines].join('\n') });
const pushFailed = (lines) => ({ result: 'FAILED', text: ['PUSH_RESULT=FAILED', ...lines].join('\n') });

/** The first of the refusals that the work tree alone gives (the first three, in order), or null. */
function treeRefusal(here) {
  if (here.detached) {
    return pushRefused('DETACHED_HEAD', ['HEAD is not on a branch, so there is nothing to push. Switch to the branch of the pull request first: git switch <branch>']);
  }
  if (here.midOp) {
    const command = OPERATIONS[here.midOp];
    return pushRefused('OPERATION_IN_PROGRESS', [`A ${command} is still in progress. Finish it (git ${command} --continue) or back out of it (git ${command} --abort), then push again.`]);
  }
  if (here.dirty) {
    return pushRefused('UNCOMMITTED_CHANGES', [
      `The push would leave these files out, because they are not committed: ${nameList(here.dirtyFiles, 8)}`,
      'Commit what belongs in the pull request and delete scratch files, then push again.',
    ]);
  }
  return null;
}

/**
 * What the provider says about the run of the commit the remote branch is at, as {waiting, unknown}. `waiting` holds
 * the lines of CI_STILL_GREEN_PENDING when the change request is at that commit, its run is still going and
 * nothing has failed (a push now would cancel the run). `unknown` holds the reason when the provider could not tell
 * (it failed, threw or gave a snapshot that is no answer, or there is no provider to ask: `providerProblem` says
 * why): the push goes on, and says so. No change request for the branch is not a failure: no run can be thrown
 * away. `asked` is the answer of `lookUpChange`.
 */
async function ciOfRemoteHead({ root, cfg, provider, providerProblem, asked, now, tip }) {
  if (now || cfg?.guard?.block_pending_push === false || !tip.sha) return {};
  if (!provider) return providerProblem ? { unknown: providerProblem } : {};
  if (asked.error) return asked.error.kind === 'no_change' ? {} : { unknown: asked.error.message };
  const { change } = asked;
  if (String(change.headSha).toLowerCase() !== tip.sha) return {};
  const read = await askProvider(provider, 'checks', { cwd: root, change });
  if (read.thrown) return { unknown: read.thrown };
  if (!read.value || read.value.ok !== true) return { unknown: reasonOf(read.value?.error ?? 'the provider gave no answer about the checks') };
  const { failed, pending } = classify(selectRelevant(cfg, read.value).list);
  if (pending.length === 0 || failed.length > 0) return {};
  return {
    waiting: [
      `The CI run of ${short(tip.sha)} has ${pending.length} check${pending.length === 1 ? '' : 's'} pending and none failed. Pushing now would cancel it and start another.`,
      `${runnerWaits() ? 'End your turn and let it finish: the runner waits for CI.' : 'Run cikit wait and let it finish.'} Overriding this is for a person: cikit push --now`,
    ],
  };
}

/** True when this clone has the commit. */
const hasCommit = (root, sha) => git(['cat-file', '-e', `${sha}^{commit}`], { cwd: root }).code === 0;

/** True when the git of this machine is `major.minor` or newer. */
function gitAtLeast(root, major, minor) {
  const found = /(\d+)\.(\d+)/.exec(git(['--version'], { cwd: root }).stdout);
  return found !== null && (Number(found[1]) > major || (Number(found[1]) === major && Number(found[2]) >= minor));
}

/**
 * The ref that a push is measured against: the base branch of the change request on the base remote, else the
 * head branch of that remote (`<remote>/HEAD`); null when this clone has neither.
 */
function baseRefOf(root, cfg, change) {
  const remote = baseRemote(root, cfg);
  const named = isBranchName(root, change?.baseBranch) ? [`refs/remotes/${remote}/${change.baseBranch}`] : [];
  return [...named, `refs/remotes/${remote}/HEAD`].find((ref) => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: root }).code === 0) ?? null;
}

/**
 * What a push adds: the commits reachable from HEAD that are neither in the base branch nor on the remote
 * branch, as {names, patch, note}: the files they change (raw names) and the diff of their changes with no
 * context lines, read as text whatever the attributes of the files say. It is `git log --remerge-diff -p HEAD
 * --not <base> <remote tip>`. A first push has no remote tip, so all the commits of the branch count; an amended
 * commit is a new commit, so its whole change counts; a base merged into the branch is left out. A merge commit
 * counts by what it changed on its own (a conflict resolution, a file added in the merge), which `--remerge-diff`
 * shows; a git older than 2.36 has no such mode, so merge commits are skipped and `note` says so. A merge of three
 * or more parents, which `--remerge-diff` skips, is read as a combined diff on any git (see readOctopusMerges);
 * `unread` lists those that git could not show. After a rebase
 * every commit of the branch is new, so a protected change that was pushed (and allowed) before is looked at
 * again and needs --allow-protected again. {problem: lines} when the commits cannot be bounded: no base branch
 * known and nothing on the remote branch.
 */
function pushedWork(root, cfg, change, tip) {
  const base = baseRefOf(root, cfg, change);
  const onRemote = tip.sha && hasCommit(root, tip.sha) ? tip.sha : null;
  if (!base && !onRemote) {
    const remote = oneLine(baseRemote(root, cfg));
    return { problem: [`  cannot tell which commits are new: this clone has neither the base branch of the change request nor ${remote}/HEAD`, `  fetch the base branch, or run: git remote set-head ${remote} --auto`] };
  }
  const range = ['HEAD', '--not', ...[base, onRemote].filter(Boolean), '--'];
  const remerge = gitAtLeast(root, 2, 36);
  const log = ['log', remerge ? '--remerge-diff' : '--no-merges', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--format='];
  const names = git([...log, '--name-only', '-z', ...range], { cwd: root });
  const patch = git([...log, '-p', '-U0', '--text', ...range], { cwd: root });
  if (names.code !== 0 || patch.code !== 0) return { problem: ['  could not list the commits that the push adds', ...whatGitSaid(names.code !== 0 ? names : patch, 2)] };
  // Merges of two parents are read (or skipped) as said above. Those of three or more are never read by --remerge-diff, which
  // skips them with a warning, so they are read as combined diffs, whatever the git.
  const octopus = readOctopusMerges(root, range);
  if (octopus.problem) return { problem: octopus.problem };
  const skipped = remerge ? '0' : git(['rev-list', '--merges', '--max-parents=2', '--count', ...range], { cwd: root }).stdout.trim();
  return {
    names: [...new Set([...names.stdout.split('\0'), ...octopus.names].filter(Boolean))],
    patch: `${patch.stdout}${octopus.patch}`,
    unread: octopus.unread,
    note: skipped !== '0' && skipped !== '' ? 'Note: merge commits were not read, because this git is older than 2.36 and cannot show what a merge changed on its own.' : null,
  };
}

/**
 * What the merge commits of three or more parents in `range` change on their own: {names, patch, unread}. `git log
 * -c` shows a file or a line only when the merge differs from every parent, which is what the merge itself added.
 * `unread` lists the merges (their ids) when git cannot show them; {problem: lines} when they cannot even be counted.
 */
function readOctopusMerges(root, range) {
  const counted = git(['rev-list', '--min-parents=3', '--count', ...range], { cwd: root });
  const total = Number.parseInt(counted.stdout.trim(), 10);
  if (counted.code !== 0 || !Number.isInteger(total)) return { problem: ['  could not count the merge commits that the push adds', ...whatGitSaid(counted, 2)] };
  if (total === 0) return { names: [], patch: '', unread: [] };
  const log = ['log', '--min-parents=3', '-c', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--format='];
  const names = git([...log, '--name-only', '-z', ...range], { cwd: root });
  const patch = git([...log, '-p', '-U0', '--text', ...range], { cwd: root });
  if (names.code === 0 && patch.code === 0) return { names: names.stdout.split('\0'), patch: patch.stdout, unread: [] };
  const merges = git(['rev-list', '--min-parents=3', ...range], { cwd: root }).stdout.split('\n').filter(Boolean);
  return { names: [], patch: '', unread: merges.length > 0 ? merges : ['(unknown)'] };
}

/** The refusal of a push that holds merge commits of three or more parents that cikit could not read, or null. */
function unreadMergesRefusal(unread) {
  if (!unread || unread.length === 0) return null;
  const shown = nameList(unread.map((sha) => (sha === '(unknown)' ? sha : short(sha))), 5);
  return pushRefused('PROTECTED_PATHS', [
    `This push holds ${unread.length === 1 ? 'a merge' : 'merges'} of three or more parents that git could not show (${shown}), so cikit cannot tell whether ${unread.length === 1 ? 'it edits' : 'they edit'} files that configure CI, lint, types or tests.`,
    'Look at what the merge changed. If it is wanted, a person runs: cikit push --allow-protected',
  ]);
}

/** The refusal of a push whose commits change a protected path, or null. `files` are the files the push changes. */
function protectedRefusal(cfg, files) {
  const globs = protectedGlobs(cfg);
  const hit = files.filter((file) => matchesAny(file, globs));
  if (hit.length === 0) return null;
  return pushRefused('PROTECTED_PATHS', [
    `This push edits files that configure CI, lint, types or tests: ${nameList(hit, 10)}`,
    'Turning CI green by editing the checks does not fix anything. If the edit is wanted, a person runs: cikit push --allow-protected',
  ]);
}

/** The refusal of a push that adds lines which weaken a check, or null. `diff` is the diff of the push without context lines. */
function weakeningRefusal(diff) {
  const hits = weakeningIn(addedLines(diff).join('\n'));
  if (hits.length === 0) return null;
  return pushRefused('WEAKENS_CHECKS', [...hits.slice(0, 8).map((hit) => `  ${hit.why}: ${hit.line}`), 'Fix the cause rather than weakening the check. If one of these is deliberate, a person runs: cikit push --allow-weakening']);
}

/**
 * The guarded push: {result, reason?, sha?, text}, where result is OK, NOTHING_TO_PUSH, REFUSED (with the
 * reason) or FAILED. A provider that fails or throws never stops it. The refusals come in this order:
 * DETACHED_HEAD, OPERATION_IN_PROGRESS, UNCOMMITTED_CHANGES, REMOTE_MOVED, CI_STILL_GREEN_PENDING,
 * PROTECTED_PATHS, WEAKENS_CHECKS. The last two look at the commits that the push adds (see `pushedWork`),
 * whatever the kind of push: a fast-forward, the first push of a branch, or rewritten history.
 * The branch goes to the branch of its own name on the push remote; a branch that tracks another name there goes
 * to that name only when its change request is that branch, else the push is FAILED and names the command that
 * publishes it under its own name. A branch that is not a fast-forward is pushed with `--force-with-lease`
 * pinned to the commit the remote branch is at, and only when this branch once held that commit (see branchHeld):
 * a commit that was only fetched is someone else's. When the provider cannot tell whether CI still runs (it fails or throws, or none could be loaded:
 * `providerProblem` says why), the push goes on and a `Note:` line names the reason.
 * `provider` may be null; `flags` are `now`, `allow_protected` and `allow_weakening`, and each counts only as `true`.
 */
export async function guardedPush({ root, cfg, provider = null, providerProblem = null, number, flags = {} }) {
  const now = flags.now === true;
  const st = loadState(root);
  const here = localStatus(root, st);
  const blocked = treeRefusal(here);
  if (blocked) return blocked;
  if (!here.head) return pushFailed(['  there is no commit to push yet']);

  // The change request is asked for once, and only when something needs it.
  let answer = null;
  const askedFor = () => (answer ??= provider ? lookUpChange(provider, root, number) : Promise.resolve({}));
  let target = pushTarget(root, here.branch);
  if (target.elsewhere) {
    target = pushTarget(root, here.branch, (await askedFor()).change?.headBranch ?? null);
    if (target.elsewhere) {
      const [remote, branch, tracked] = [oneLine(target.remote), oneLine(here.branch), oneLine(target.elsewhere)];
      return pushFailed([`  ${branch} tracks ${remote}/${tracked}, which is not the branch of its pull request, so cikit does not push there.`, `  To publish the branch under its own name: git push -u ${remote} HEAD:${branch}`]);
    }
  }
  const tip = remoteTip(root, target);
  const where = `${oneLine(target.remote)}/${oneLine(target.remoteBranch)}`;
  if (tip.sha === here.head) {
    if (!tip.authoritative) return pushFailed([`  the remote could not be read (${tip.said}), so it is not known whether it has this commit`]);
    return { result: 'NOTHING_TO_PUSH', sha: here.head, text: `PUSH_RESULT=NOTHING_TO_PUSH sha=${short(here.head)}\nThe remote branch is already at this commit.` };
  }

  const fastForward = tip.sha === null || isAncestor(root, tip.sha, 'HEAD');
  if (!fastForward && !branchHeld(root, st, here.branch, tip.sha)) {
    return pushRefused('REMOTE_MOVED', [
      `${where} is at ${short(tip.sha)}, a commit that this branch never held: someone else pushed it.`,
      `Run git fetch ${oneLine(target.remote)} ${oneLine(target.remoteBranch)}, look at what arrived and bring it into your branch (merge or rebase onto it); do not overwrite it.`,
    ]);
  }

  const asked = await askedFor();
  const ci = await ciOfRemoteHead({ root, cfg, provider, providerProblem, asked, now, tip });
  if (ci.waiting) return pushRefused('CI_STILL_GREEN_PENDING', ci.waiting);

  const allowProtected = flags.allow_protected === true;
  const allowWeakening = flags.allow_weakening === true;
  let readNote = null;
  if (!allowProtected || !allowWeakening) {
    const work = pushedWork(root, cfg, asked.change ?? null, tip);
    if (work.problem) return pushFailed(work.problem);
    const protectedPaths = allowProtected ? null : (protectedRefusal(cfg, work.names) ?? unreadMergesRefusal(work.unread));
    if (protectedPaths) return protectedPaths;
    const weakened = allowWeakening ? null : weakeningRefusal(work.patch);
    if (weakened) return weakened;
    readNote = work.note;
  }

  const args = ['push'];
  if (tip.sha === null) args.push('--set-upstream');
  if (!fastForward) args.push(`--force-with-lease=refs/heads/${target.remoteBranch}:${tip.sha}`);
  args.push('--', target.remote, `HEAD:refs/heads/${target.remoteBranch}`);
  const pushed = git(args, { cwd: root, timeout: WRITE_TIMEOUT_MS, env: NO_PROMPT });
  if (pushed.code !== 0) return pushFailed(whatGitSaid(pushed));

  // The push took a while, and another command may have written the state meanwhile: read it again, change only our part.
  const latest = loadState(root);
  latest.last_pushed_sha = here.head;
  latest.pushes = [...latest.pushes, { sha: here.head, at: nowIso(), forced: !fastForward }].slice(-30);
  saveState(root, latest);
  const mode = fastForward ? 'fast-forward' : 'force-with-lease';
  const notes = [];
  if (ci.unknown) notes.push(`Note: could not tell whether CI is still running (${oneLine(ci.unknown)}), so the push was not held back for it.`);
  if (readNote) notes.push(readNote);
  return { result: 'OK', sha: here.head, text: [`PUSH_RESULT=OK sha=${short(here.head)} mode=${mode} to=${where}`, ...notes, nextAfterPush()].join('\n') };
}

// ======================================================================================== rerun

const rerunFailure = (lines) => ({ result: 'FAILED', text: ['RERUN_RESULT=FAILED', ...lines].join('\n') });

/** How many times one failure may be rerun: `loop.max_reruns_per_signature`, or the default when that is no whole number from 0 up. */
function rerunLimit(cfg) {
  const limit = Number(cfg?.loop?.max_reruns_per_signature);
  return Number.isInteger(limit) && limit >= 0 ? limit : DEFAULTS.loop.max_reruns_per_signature;
}

/**
 * Rerun the failed and cancelled checks of the change through the provider, at most `loop.max_reruns_per_signature`
 * times for each failure: {result, text}, where result is OK, NOTHING, REFUSED (the budget is used) or FAILED.
 * A failure is its set of signatures, as the last red result of the commit recorded them, or the commit itself
 * when none were; so a commit that fails again in the same way finds the budget already used. A provider with no
 * `rerun`, one that fails, throws or says no, is FAILED and uses no budget.
 */
export async function rerun({ root, cfg, provider, change }) {
  if (typeof provider?.rerun !== 'function') return rerunFailure(['this provider cannot rerun checks']);
  const st = loadState(root);

  const read = await askProvider(provider, 'checks', { cwd: root, change });
  if (read.thrown) return rerunFailure([read.thrown]);
  if (!read.value || read.value.ok !== true) return rerunFailure([`  ${reasonOf(read.value?.error ?? 'the provider gave no answer about the checks')}`]); // the provider's words, indented: they cannot start a result line
  const { failed, cancelled } = classify(selectRelevant(cfg, read.value).list);
  const targets = [...failed, ...cancelled];
  if (targets.length === 0) return { result: 'NOTHING', text: 'RERUN_RESULT=NOTHING\nNo check of the pull request head is failed or cancelled.' };

  const recorded = st.history.find((entry) => entry.sha === change.headSha);
  const signatures = Array.isArray(recorded?.signatures) ? recorded.signatures.filter((signature) => typeof signature === 'string' && signature !== '') : [];
  const key = signatures.length > 0 ? [...signatures].sort().join('+') : `sha:${change.headSha}`;
  const used = Object.hasOwn(st.reruns, key) && Number.isInteger(st.reruns[key]) ? st.reruns[key] : 0;
  const limit = rerunLimit(cfg);
  if (used >= limit) {
    const said = used === 0 ? 'Reruns are switched off (loop.max_reruns_per_signature is 0).' : `${used} rerun${used === 1 ? '' : 's'} of this failure did not clear it.`;
    return { result: 'REFUSED', text: `RERUN_RESULT=REFUSED reason=BUDGET\n${said} Assume it is real: fix it, or escalate.` };
  }

  const called = await askProvider(provider, 'rerun', { cwd: root, change, checks: targets });
  if (called.thrown) return rerunFailure([called.thrown]);
  const answer = called.value;
  if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') return rerunFailure([`provider ${oneLine(provider.id)} gave no answer in rerun()`]);
  const detail = (Array.isArray(answer.lines) ? answer.lines : []).map((line) => oneLine(line)).filter(Boolean).map((line) => `  ${line}`);
  if (!answer.ok) return rerunFailure(detail.length > 0 ? detail : ['the provider could not rerun the checks']);

  // The provider took a while, and another command may have written the state meanwhile: read it again, change only the budget.
  const latest = loadState(root);
  const spent = (Object.hasOwn(latest.reruns, key) && Number.isInteger(latest.reruns[key]) ? latest.reruns[key] : 0) + 1;
  latest.reruns = { ...latest.reruns, [key]: spent }; // a computed key: even "__proto__" is an own entry
  saveState(root, latest);
  return { result: 'OK', text: [`RERUN_RESULT=OK (${spent}/${limit} for this failure)`, ...detail, nextAfterRerun()].join('\n') };
}
