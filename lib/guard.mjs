// The guards: what an agent may do with a shell command or a file edit once `cikit start` has armed a loop. With no armed
// loop nothing in here says a word, so everyday work is left alone.
//
// A rule answers "deny" (do it another way), "ask" (a person has to approve it) or nothing. When several rules speak about
// one command line, a deny beats an ask. Both are {decision, reason}, and the reason is a single line.
// `cikit guard` and `cikit hook` only carry these answers to an agent.
//
// Core and provider data: the general ways to poll (the `watch` program, a long sleep next to another command, a loop that
// sleeps) are core. The commands of one code host's own CLI that block until CI ends are that provider's `waitCommands`,
// so this file names no vendor.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify, selectRelevant } from './checks.mjs';
import { loadConfig } from './config.mjs';
import { HOOK_DEADLINE, askProvider, loadProvider, loadRecordedProvider, waitCommandsOf } from './provider.mjs';
import { cikitCall, gitCall, hasShortFlag, invocation, parseCommandLine } from './shell.mjs';
import { findKitRoot, isActive, loadState } from './state.mjs';
import { localStatus, lookUpChange, protectedGlobs, weakeningIn } from './sync.mjs';
import { isPlainObject, matchesAny, oneLine, short } from './util.mjs';

/** The longest reason, in characters. A reason is a sentence or two; anything longer is cut. */
const MAX_REASON = 700;
/** A sleep of this many seconds or more, next to another command or in a loop, holds the conversation up. */
const LONG_SLEEP_SECONDS = 20;
/** A folder name longer than this cannot exist; one that is longer is treated as no folder, so a hostile request cannot make the search for the loop walk half a million levels. */
const MAX_FOLDER_CHARS = 4096;
/** A file larger than this is not read to find the lines an edit adds to it. */
const MAX_COMPARED_BYTES = 2 * 1024 * 1024;
/** What one command line may cost in lookups of real paths, compiled patterns and followed `cd`s; past that a word is judged by its text alone. */
const REAL_PATH_LOOKUPS = 500;
const PATTERN_COMPILES = 2000;
const FOLDER_CHANGES = 256;
/** A word longer than this is not read as a path; its text is looked at for the name of the folder, nothing more. */
const MAX_WORD_CHARS = 1024;

const deny = (reason) => ({ decision: 'deny', reason: oneLine(reason, MAX_REASON) });
const ask = (reason) => ({ decision: 'ask', reason: oneLine(reason, MAX_REASON) });

// ================================================================================ when the guards are on

/**
 * The armed loop that holds `cwd`: {root, st, cfg, from}, or null when no loop is armed there (`from` is the folder it was
 * looked up from; a `cwd` that is no usable folder is replaced by the folder of the process). It reads the file system and
 * the state; it does not ask the provider.
 */
export function armedLoop(cwd) {
  const from = typeof cwd === 'string' && cwd !== '' && cwd.length <= MAX_FOLDER_CHARS ? cwd : process.cwd();
  const root = findKitRoot(from);
  if (!root) return null;
  const st = loadState(root);
  if (!isActive(st)) return null;
  return { root, st, cfg: loadConfig(root), from };
}

/**
 * The provider of an armed loop, or null when none can be loaded. CIKIT_PROVIDER in the environment wins; else the one that
 * `cikit start` recorded is loaded as it is; only when nothing usable is recorded do the settings choose, which for `auto`
 * means asking each built-in provider whether it serves the repository.
 */
export async function loopProvider(loop) {
  // A provider named in the environment of this very call is the person's word of the moment: it wins over the record.
  if ((process.env.CIKIT_PROVIDER ?? '').trim() === '') {
    try {
      const recorded = await loadRecordedProvider(loop.st.provider, loop.root);
      if (recorded) return recorded;
    } catch {
      // The record names something that is gone; the settings decide.
    }
  }
  try {
    return await loadProvider(loop.cfg, loop.root);
  } catch {
    return null;
  }
}

// ====================================================================================== the texts

const KIT_OWNS =
  "Everything under .cikit/ is cikit's own record (state, logs, the hand-off file), and only cikit writes it. To begin, stop or hand over a loop, use `cikit start`, `cikit stop` or `cikit escalate`.";
const HOLD_TURN =
  'A sleep of 20 seconds or more next to another command, or inside a loop, keeps this call open and holds up the conversation while something else happens. If what you are waiting for is CI, run `cikit wait` in the background and end your turn; its result reaches you when CI has ended.';
const WATCH_REPEATS =
  '`watch` keeps this call open and repeats its command until someone stops it, which holds up the conversation. To wait for CI, run `cikit wait` in the background and end your turn.';
const POLL_CI =
  'Looking at CI again and again from inside the conversation costs a model turn each time and shows nothing new until CI has ended. Run `cikit wait` in the background and end your turn; the result comes to you when CI is final.';
const FORCE_PUSH =
  'A force push without a lease can wipe out commits that someone else pushed, so it is not allowed while a cikit loop is on. `cikit push` does the safe version: it forces only over the commit it pushed last (--force-with-lease pinned to it).';
const NO_VERIFY_COMMIT =
  'Committing with --no-verify (or -n) bypasses the commit hooks (lint, tests), which quietly switches checks off in the middle of a CI-fix loop. Approve only if a person wants that.';
const NO_VERIFY_PUSH = 'Pushing with --no-verify bypasses the pre-push hooks, so problems would only show up later in CI. Approve only if a person wants that.';
const PUSH_OVERRIDE = 'The option given to `cikit push` turns off a safeguard of the loop, so a person has to decide on it. Approve only if the override is intended.';
const RESOLVE_FORCE =
  '`--force` would close a thread that a human reviewer started, which the threads.resolve setting does not allow. A person has to decide; approve only if closing it is right.';

const protectedAsk = (shown, rule) =>
  ask(`${shown} sets up CI, linting, type checking or tests (it matches ${oneLine(rule, 80)}). Making a check pass by changing the check solves nothing. Approve only when this edit is the purpose of the pull request; if it is not, stop and run \`cikit escalate\`.`);

// ============================================================================ files a command writes

/** Programs that change every path they are given. */
const WRITERS = new Set(['rm', 'mv', 'tee', 'truncate', 'chmod', 'chown', 'chgrp', 'touch', 'shred', 'unlink', 'rmdir', 'mkdir']);
/** Programs that only change the place they copy or link to, the last path or the one after `-t`. */
const COPIERS = new Set(['cp', 'install', 'ln', 'rsync']);

const notAnOption = (arg) => !arg.startsWith('-');
const isWriter = (name) => WRITERS.has(name) || COPIERS.has(name);

/** The places a copy goes to: the folder named by -t, else the last path. */
function copyDestinations(args) {
  const named = [];
  args.forEach((arg, i) => {
    if (arg === '-t' || arg === '--target-directory') named.push(args[i + 1] ?? '');
    else if (arg.startsWith('--target-directory=')) named.push(arg.slice('--target-directory='.length));
  });
  if (named.length > 0) return named;
  const paths = args.filter(notAnOption);
  return paths.length > 0 ? [paths.at(-1)] : [];
}

/** The files `sed -i` or `perl -i` changes: its file arguments, which leave out the script (the first word, unless -e or -f gives it). */
function inPlaceFiles(args) {
  const inPlace = args.some((arg) => arg.startsWith('--in-place') || (!arg.startsWith('--') && /^-[A-Za-z]*i/.test(arg)));
  if (!inPlace) return [];
  const files = [];
  let scripted = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-f' || arg === '--file' || arg === '--expression' || (/^-[A-Za-z]*e$/.test(arg) && !arg.startsWith('-i'))) {
      scripted = true;
      i += 1; // the script, or the file that holds it, is not a file that is changed
    } else if (arg.startsWith('-')) scripted ||= arg.startsWith('--expression=') || arg.startsWith('--file=');
    else files.push(arg);
  }
  return scripted ? files : files.slice(1);
}

/** The paths `find` changes: its start paths when it deletes or runs a writer, and the files named by its -fprint options. */
function findTargets(args) {
  let i = 0;
  while (['-H', '-L', '-P'].includes(args[i])) i += 1;
  const starts = [];
  while (i < args.length && !/^(?:-|\(|!$)/.test(args[i])) starts.push(args[i++]);
  const changes = args.some((arg, at) => arg === '-delete' || (/^-(?:exec|execdir|ok|okdir)$/.test(arg) && isWriter(String(args[at + 1]).split('/').pop())));
  const printed = args.flatMap((arg, at) => (['-fprint', '-fprint0', '-fls', '-fprintf'].includes(arg) && at + 1 < args.length ? [args[at + 1]] : []));
  // A path test that picks files to delete names them; one that is negated, or that goes with -prune, leaves them out.
  const picked = args.flatMap((arg, at) => (['-path', '-ipath', '-wholename', '-iwholename'].includes(arg) && at + 1 < args.length && !['-not', '!'].includes(args[at - 1]) ? [args[at + 1]] : []));
  return [...(changes ? starts : []), ...(changes && !args.includes('-prune') ? picked : []), ...printed];
}

/** The words of a command that name files it writes or removes. */
function writtenWords(run) {
  const { name, args } = run;
  if (WRITERS.has(name)) return args.filter(notAnOption);
  if (COPIERS.has(name)) return copyDestinations(args);
  if (name === 'dd') return args.filter((arg) => arg.startsWith('of='));
  if (name === 'sed' || name === 'perl') return inPlaceFiles(args);
  if (name === 'find') return findTargets(args);
  return [];
}

/** The program that `xargs` runs, as a run of its own, or null. */
function xargsRun(args) {
  const valued = new Set(['-I', '-n', '-P', '-d', '-L', '-s', '-E', '-a']);
  let i = 0;
  while (i < args.length && args[i].startsWith('-') && args[i] !== '--') i += valued.has(args[i]) ? 2 : 1;
  if (args[i] === '--') i += 1;
  return i < args.length ? invocation(args.slice(i)) : null;
}

/** Where a `cd` or `pushd` leaves the working folder; unchanged when the target cannot be told (`cd -`, a variable), the kit when a variable's path names it. */
function changeDir(dir, args, kit) {
  const target = args.find((arg) => arg !== '--' && !/^-[LPe@]+$/.test(arg));
  if (target === undefined || target === '~') return os.homedir();
  if (hasExpansion(target) && target.length <= MAX_WORD_CHARS && KIT_TEXT.test(target)) return kit; // a variable that ends in .cikit: that folder
  if (target === '-' || /[$`*?[{]/.test(target)) return dir;
  const moved = path.resolve(dir, target.startsWith('~/') ? path.join(os.homedir(), target.slice(2)) : target);
  return moved.length > MAX_FOLDER_CHARS ? dir : moved; // no folder is that deep: keep the one we know
}

// -------------------------------------------------------------------------------------- reading paths

const segmentsOf = (absolute) => absolute.split(path.sep).filter(Boolean);
const escapeRegExp = (text) => text.replace(/[.+^${}()|[\]\\*?]/g, '\\$&');

/** The regular expression of one segment of a glob (`*`, `?`, `[...]`, `{a,b}`), or null when it is not one that can be built. */
function segmentPattern(glob) {
  let source = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    const close = c === '[' ? glob.indexOf(']', i + 2) : c === '{' ? glob.indexOf('}', i + 1) : -1;
    if (c === '*') source += '.*';
    else if (c === '?') source += '.';
    else if (c === '[' && close > 0) {
      const set = glob.slice(i + 1, close).replace(/[\\[\]]/g, '\\$&');
      source += set[0] === '!' ? `[^${set.slice(1)}]` : `[${set}]`;
      i = close;
    } else if (c === '{' && close > 0) {
      source += `(?:${glob.slice(i + 1, close).split(',').map(escapeRegExp).join('|')})`;
      i = close;
    } else source += escapeRegExp(c);
  }
  try {
    return new RegExp(`^${source}$`, 'is');
  } catch {
    return null;
  }
}

/** True when the segment of a path (a name, or a glob that may stand for one) can be the name `name`; case does not matter. */
function segmentCanBe(segment, name, budget) {
  if (segment.toLowerCase() === name.toLowerCase()) return true;
  if (!/[*?[{]/.test(segment) || budget.compiles <= 0) return false;
  if (name.startsWith('.') && /^[*?[]/.test(segment)) return false; // a wildcard at the start does not reach a name that starts with a dot
  budget.compiles -= 1;
  try {
    // The expression is compiled when it is first used, so a pattern that is too large fails here, not where it was built.
    return segmentPattern(segment)?.test(name) ?? false;
  } catch {
    return false; // cannot tell
  }
}

/** True when the path, given as its segments, is the folder or lies inside it. */
const withinFolder = (parts, folder, budget) => parts.length >= folder.length && folder.every((name, i) => segmentCanBe(parts[i], name, budget));

/** The path with its symbolic links followed as far as it exists; the rest is kept as it is. */
function realish(absolute) {
  const rest = [];
  let dir = absolute;
  for (let i = 0; i < 32; i += 1) {
    try {
      const real = fs.realpathSync(dir);
      return rest.length > 0 ? path.join(real, ...rest) : real;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return absolute;
      rest.unshift(path.basename(dir));
      dir = parent;
    }
  }
  return absolute;
}

/** The .cikit folder of the repository, as the segments of its name and of its real path. */
function kitFolders(root) {
  const named = path.join(root, '.cikit');
  const folders = [segmentsOf(named)];
  try {
    const real = fs.realpathSync(named);
    if (real !== named) folders.push(segmentsOf(real));
  } catch {
    // Not there yet: the name is all there is.
  }
  folders.push(['.cikit']); // what is left of `$(git rev-parse --show-toplevel)/.cikit` when the substitution is taken out
  return folders;
}

/** A path as text that names the .cikit folder (also behind a variable or as the value of an option: `of=$ROOT/.cikit/x`). */
const KIT_TEXT = /(?:^|[/=])\.cikit(?:\/|$)/i;
/** True when a word holds a variable or a substitution, which is not read, only looked at. */
const hasExpansion = (word) => /[$`]/.test(word);

/** What a word of a command may stand for as a path: the word itself, and what follows an `=` in it (`of=.cikit/x`). */
function candidatesOf(word) {
  const tail = /^[^=/]+=(.+)$/s.exec(word);
  return tail ? [word, tail[1]] : [word];
}

/** The path a word names for a command that runs in `dir` (a leading ~ is the home folder). */
function resolveWord(dir, word) {
  if (word === '~' || word.startsWith('~/')) return path.join(os.homedir(), word.slice(1));
  return path.resolve(dir, word);
}

/**
 * What a command line does to files, as far as it can be read, for a loop at `loop.root`: {kit, protectedHit}. `kit` is true
 * when a command writes into the .cikit folder or removes something from it, also with a relative path after a `cd`, from a
 * working folder inside it, with a glob that can match it, or by `xargs` on what a command that names it printed.
 * `protectedHit` is {shown, rule} for the first write to a protected path, or null.
 */
function fileEffects(calls, loop) {
  const folders = kitFolders(loop.root);
  const budget = { compiles: PATTERN_COMPILES, lookups: REAL_PATH_LOOKUPS, moves: FOLDER_CHANGES };
  const effects = { kit: false, protectedHit: null };
  const xargsWriters = calls.filter(({ run }) => run?.name === 'xargs' && isWriter(xargsRun(run.args)?.name ?? ''));
  let dir = path.resolve(loop.from);
  let kitNamed = false;

  const inKit = (absolute) => {
    if (folders.some((folder) => withinFolder(segmentsOf(absolute), folder, budget))) return true;
    if (budget.lookups <= 0) return false;
    budget.lookups -= 1;
    const real = segmentsOf(realish(absolute));
    return folders.some((folder) => withinFolder(real, folder, budget));
  };
  /** The word as it is looked at: a run of stars is one star. A word that is still too long, or that holds a variable that names the folder, is judged by its text. */
  const byText = (word) => word.length > MAX_WORD_CHARS || hasExpansion(word);
  const namesKit = (word) => {
    const squeezed = word.replace(/\*{2,}/g, '*');
    if (byText(squeezed) && KIT_TEXT.test(squeezed)) return true;
    return squeezed.length <= MAX_WORD_CHARS && candidatesOf(squeezed).some((candidate) => inKit(resolveWord(dir, candidate)));
  };
  const rootPrefix = loop.root.endsWith(path.sep) ? loop.root : loop.root + path.sep;
  const protectedBy = protectedMatcher(loop.cfg);
  const seen = new Set();
  const judge = (word) => {
    if (namesKit(word)) {
      effects.kit = true;
      return;
    }
    const squeezed = word.replace(/\*{2,}/g, '*');
    if (squeezed.length > MAX_WORD_CHARS) return;
    for (const candidate of candidatesOf(squeezed)) {
      const absolute = resolveWord(dir, candidate);
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      if (effects.protectedHit || !absolute.startsWith(rootPrefix)) continue;
      const inside = absolute.slice(rootPrefix.length).split(path.sep).join('/');
      const rule = protectedBy(inside);
      if (rule) effects.protectedHit = { shown: oneLine(inside, 200), rule };
    }
  };

  for (const call of calls) {
    const { run } = call;
    if (run && (run.name === 'cd' || run.name === 'pushd') && budget.moves > 0) {
      budget.moves -= 1;
      dir = changeDir(dir, run.args, path.join(loop.root, '.cikit'));
    }
    for (const target of call.writes) judge(target);
    if (run) for (const word of writtenWords(run)) judge(word);
    if (xargsWriters.length === 0) continue;
    if (xargsWriters.includes(call) && kitNamed) effects.kit = true;
    if (!kitNamed) kitNamed = call.words.some(namesKit);
  }
  return effects;
}

/**
 * A function that gives, for a path inside the repository, the first glob of the protected paths that matches it, or null.
 * Case does not matter: the file systems of some machines do not tell `.CIKITRC.json` from `.cikitrc.json`.
 */
function protectedMatcher(cfg) {
  const globs = protectedGlobs(cfg).map((glob) => [glob, [glob.toLowerCase()]]);
  return (inside) => {
    const lowered = inside.toLowerCase();
    return globs.find(([, lower]) => matchesAny(lowered, lower))?.[0] ?? null;
  };
}

// ================================================================================================ polling

const SLEEP_UNITS = { s: 1, m: 60, h: 3600, d: 86400 };

/** The seconds of `sleep` with these arguments (`sleep 1m 30` is 90); words that are no durations count for nothing. */
function sleepSeconds(args) {
  let total = 0;
  for (const arg of args) {
    if (arg === 'infinity' || arg === 'inf') return Infinity;
    const duration = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/.exec(arg);
    if (duration) total += Number(duration[1]) * SLEEP_UNITS[duration[2] || 's'];
  }
  return total;
}

/** True for `cikit next` and `cikit wait`: the commands that look at CI. */
const looksAtCI = ({ run }) => ['next', 'wait'].includes(cikitCall(run)?.sub);

/**
 * The deny for the general forms of polling, or null: the `watch` program; a loop that sleeps (for any time at all) and
 * looks at CI with cikit; a sleep of LONG_SLEEP_SECONDS or more in a loop or chained with another command. A lone sleep, and
 * a shorter one outside such a loop, are not polling.
 */
function generalPoll(calls, hasLoop) {
  if (calls.some(({ run }) => run?.name === 'watch')) return deny(WATCH_REPEATS);
  const sleeps = calls.filter(({ run }) => run?.name === 'sleep');
  if (sleeps.length === 0) return null;
  if (hasLoop && calls.some(looksAtCI)) return deny(POLL_CI);
  if (!sleeps.some(({ run }) => sleepSeconds(run.args) >= LONG_SLEEP_SECONDS)) return null;
  const chained = calls.some(({ run, runsText }) => run && run.name !== 'sleep' && !runsText);
  return hasLoop || chained ? deny(HOLD_TURN) : null;
}

/** True when a command of the provider's `waitCommands` is among the commands. Each pattern is tried against the program and its arguments, quotes taken off. */
function pollsProviderWay(calls, patterns) {
  if (patterns.length === 0) return false;
  return calls.some(({ run }) => {
    if (!run) return false;
    const text = [run.name, ...run.args].join(' ').slice(0, 4000);
    return patterns.some((pattern) => pattern.test(text));
  });
}

// ------------------------------------------------------------------------------------ cikit's own overrides

const PUSH_OVERRIDES = /^--(?:now|allow[-_]protected|allow[-_]weakening)(?:=|$)/;

/** The verdicts for a `cikit ...` command: an option that turns a safeguard of the loop off is for a person to choose. */
function cikitVerdicts(run) {
  const call = cikitCall(run);
  if (!call) return [];
  if (call.sub === 'push' && call.args.some((arg) => PUSH_OVERRIDES.test(arg))) return [ask(PUSH_OVERRIDE)];
  if (call.sub === 'threads' && call.args[0] === 'resolve' && call.args.some((arg) => arg === '--force' || arg.startsWith('--force='))) return [ask(RESOLVE_FORCE)];
  return [];
}

// ------------------------------------------------------------------------------------------------- git

const plural = (n, one, many) => (n === 1 ? one : many);

/** Short options of `git commit` that take a value (the rest of the cluster, or the next word). */
const COMMIT_VALUED = 'mFCctSu';

/** True for an argument that stands for every file: -A, -u, a dot, a glob of the whole folder. */
const stagesEverything = (arg) => ['-A', '--all', '-u', '--update', '.', './', '*', ':/'].includes(arg) || hasShortFlag(arg, 'A') || hasShortFlag(arg, 'u');

/** True when the arguments of a push ask for a dry run (`--dry-run`, or `-n` alone or in a cluster such as `-fn`). */
export const isDryRun = (args) => args.some((arg) => arg === '--dry-run' || arg.startsWith('--dry-run=') || hasShortFlag(arg, 'n', 'o'));

/** True when a push overwrites the remote without a lease: --force, --mirror, a short cluster with f, or a refspec that starts with +. */
const forcesPush = (args) => args.some((arg) => arg === '--force' || arg === '--mirror' || hasShortFlag(arg, 'f', 'o') || (arg.length > 1 && arg.startsWith('+')));

/** True for a push that is neither a dry run nor a force push: the kind that throws away a CI run in flight. */
const isPlainPush = (call) => {
  const git = gitCall(call.run);
  return git?.sub === 'push' && !isDryRun(git.args) && !forcesPush(git.args);
};

/**
 * What a `git ...` command says to the guard. `ownFiles()` is how many files the person had already changed when the loop
 * began; commands that sweep those into a commit, or hide or discard them, are held back only when there are some.
 */
function gitVerdicts(run, ownFiles) {
  const git = gitCall(run);
  if (!git) return [];
  const { sub, args } = git;
  const found = [];
  const own = (build) => {
    const n = ownFiles();
    if (n > 0) found.push(build(n));
  };
  const theirs = (n) => `${n} ${plural(n, 'file', 'files')} in this work tree ${plural(n, 'was', 'were')} already changed before the loop started, and ${plural(n, 'it belongs', 'they belong')} to the person.`;
  const sweep = (n) => deny(`${theirs(n)} Add only the files you changed yourself, by name (git add <file> ...); a blanket add (-A, -u, ".") or commit -a would take the person's work with it.`);

  if (sub === 'add' && args.some(stagesEverything)) {
    own(sweep);
  } else if (sub === 'commit') {
    if (args.some((arg) => arg === '--all' || hasShortFlag(arg, 'a', COMMIT_VALUED))) own(sweep);
    if (args.includes('--no-verify') || args.some((arg) => hasShortFlag(arg, 'n', COMMIT_VALUED))) found.push(ask(NO_VERIFY_COMMIT));
  } else if (sub === 'push') {
    if (isDryRun(args)) return found;
    if (forcesPush(args)) found.push(deny(FORCE_PUSH));
    else if (args.includes('--no-verify')) found.push(ask(NO_VERIFY_PUSH));
  } else if (discardsChanges(sub, args)) {
    own((n) => ask(`This command would stash or erase uncommitted work, and ${theirs(n)} Approve only if losing or hiding that work is acceptable.`));
  }
  return found;
}

/** True for a git command that hides or throws away changes of the work tree. */
function discardsChanges(sub, args) {
  switch (sub) {
    case 'stash':
      return args[0] === undefined || args[0].startsWith('-') || args[0] === 'push' || args[0] === 'save';
    case 'reset':
      return args.includes('--hard');
    case 'clean': {
      const dry = args.includes('--dry-run') || args.some((arg) => hasShortFlag(arg, 'n'));
      return !dry && (args.includes('--force') || args.some((arg) => hasShortFlag(arg, 'f')));
    }
    case 'checkout':
      return args.includes('--force') || args.some((arg) => hasShortFlag(arg, 'f')) || args.includes('.');
    case 'restore': {
      const everything = args.includes('.') || args.includes(':/');
      const stagedOnly = (args.includes('--staged') || args.some((arg) => hasShortFlag(arg, 'S'))) && !(args.includes('--worktree') || args.some((arg) => hasShortFlag(arg, 'W')));
      return everything && !stagedOnly;
    }
    default:
      return false;
  }
}

// ----------------------------------------------------------------------------------- a push in flight

/**
 * The reason to hold a push back when the change of this branch has checks that are still running and none failed (the push
 * would throw that run away), else null. Every failure of the provider, a throw or no answer in time included, means no answer
 * here; the provider is asked with the short deadline of a hook.
 */
async function pendingPushReason(loop, provider) {
  if (!provider) return null;
  const found = await lookUpChange(provider, loop.root, undefined, HOOK_DEADLINE);
  if (!found.change) return null;
  const read = await askProvider(provider, 'checks', { cwd: loop.root, change: found.change }, HOOK_DEADLINE);
  if (read.thrown || read.value?.ok !== true) return null;
  const { failed, pending } = classify(selectRelevant(loop.cfg, read.value).list);
  if (pending.length === 0 || failed.length > 0) return null;
  return `The checks of ${oneLine(short(found.change.headSha), 12)} are still running and none has failed so far (${pending.length} pending). Another push would cancel that run and start a new one; let it finish with \`cikit wait\`. Approve only if you really want this push now.`;
}

// ================================================================================= the verdict on a line

/** True when the person had changes in the tree before the loop began. */
const hasBaseline = (st) => isPlainObject(st.baseline) && Object.keys(st.baseline).length > 0;

/** The first deny of `found`, else its first ask, else null. */
const strongest = (found) => found.find((one) => one.decision === 'deny') ?? found[0] ?? null;

/**
 * Judge a command line: {decision: 'deny' | 'ask', reason} or null for no opinion. `cwd` is the folder it runs in. `options`
 * is for callers that already know more: `provider` is the provider to ask (null for none; left out, the loop's own provider
 * is loaded, and none that can be loaded means none), `loop` is the armed loop of `cwd` when it has been looked up already.
 */
export async function guardCommand(command, cwd = process.cwd(), options = null) {
  if (typeof command !== 'string' || command.trim() === '') return null;
  const given = options ?? {};
  const loop = given.loop ?? armedLoop(cwd);
  if (!loop) return null;

  const parsed = parseCommandLine(command);
  const calls = parsed.commands.map((entry) => ({ ...entry, run: invocation(entry.words) }));
  let own;
  const ownFiles = () => (own ??= hasBaseline(loop.st) ? localStatus(loop.root, loop.st).preexisting : 0);

  const found = [];
  let effects = { kit: false, protectedHit: null };
  try {
    effects = fileEffects(calls, loop);
  } catch {
    // The files of this line cannot be read: the rules that do not need them still answer.
  }
  if (effects.kit) found.push(deny(KIT_OWNS));
  const poll = generalPoll(calls, parsed.loop);
  if (poll) found.push(poll);
  for (const { run } of calls) found.push(...cikitVerdicts(run), ...gitVerdicts(run, ownFiles));
  if (effects.protectedHit) found.push(protectedAsk(effects.protectedHit.shown, effects.protectedHit.rule));
  const settled = strongest(found);
  if (settled?.decision === 'deny') return settled;

  const provider = Object.hasOwn(given, 'provider') ? (given.provider ?? null) : await loopProvider(loop);
  if (pollsProviderWay(calls, waitCommandsOf(provider))) return deny(POLL_CI);
  if (settled) return settled;

  if (loop.cfg.guard.block_pending_push !== false && calls.some(isPlainPush)) {
    const reason = await pendingPushReason(loop, provider);
    if (reason) return ask(reason);
  }
  return null;
}

// ================================================================================== the file edits

/** The .cikit folder, as a path inside the repository. */
const KIT_PATH = /^\.cikit(?:\/|$)/i;

/**
 * The text of the file as it is now, for an edit that gives no old text: '' when the file is not there or not a file,
 * null when it is too big to compare with.
 */
function currentText(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return '';
    if (stat.size > MAX_COMPARED_BYTES) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Judge an edit of `file` (relative to `cwd`): {decision, reason} or null for no opinion. `oldText` is the text that is
 * replaced and `newText` the text that replaces it; with no `oldText` (a whole-file write) the file on disk is the old
 * text. Files outside the repository are not the guard's business. `loop` is the armed loop of `cwd` when it has been looked up already.
 */
export function guardEdit({ file, oldText, newText, cwd = process.cwd(), loop: known }) {
  if (typeof file !== 'string' || file === '') return null;
  const loop = known ?? armedLoop(cwd);
  if (!loop) return null;
  const absolute = path.resolve(loop.from, file);
  const inside = path.relative(loop.root, absolute).split(path.sep).join('/');
  if (inside === '..' || inside.startsWith('../') || path.isAbsolute(inside)) return null;
  const shown = oneLine(inside, 200);

  if (KIT_PATH.test(inside)) return deny(KIT_OWNS);
  const rule = protectedMatcher(loop.cfg)(inside);
  if (rule) return protectedAsk(shown, rule);

  const before = typeof oldText === 'string' ? oldText : currentText(absolute);
  if (before === null) return null;
  const after = typeof newText === 'string' ? newText : '';
  const already = new Set(weakeningIn(before).map((hit) => hit.line));
  const added = weakeningIn(after).filter((hit) => !already.has(hit.line));
  if (added.length === 0) return null;
  return ask(`The new text in ${shown} ${added[0].why}: "${added[0].line}". A loop has to repair the cause of a failure, not loosen a check to get past it. Approve only if there is a good reason.`);
}
