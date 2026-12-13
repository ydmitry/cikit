// Shared helpers. No dependencies; Node 20.11 or newer.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const VERSION = '0.2.0';

/** A mistake in how the command was used. The command line reports it and exits 2. */
export class UsageError extends Error {}

// =============================================================== values and text

/** True for an object made by JSON or an object literal; false for arrays, null, class instances and the rest. */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A copy of `value` in which every plain object and array is new and no `__proto__` key survives; other values are returned as they are. */
function copyClean(value) {
  if (Array.isArray(value)) return value.map(copyClean);
  if (!isPlainObject(value)) return value;
  const copy = {};
  for (const key of Object.keys(value)) {
    if (key !== '__proto__') copy[key] = copyClean(value[key]);
  }
  return copy;
}

/**
 * `base` with `over` laid on it. Objects merge key by key, at any depth; an array, a scalar or null in
 * `over` replaces what is under it; `undefined` leaves the base. Neither input changes. What comes from
 * `over` is copied: the result shares no plain object or array with it, and a `__proto__` key is dropped
 * wherever it stands in it, inside arrays too. (What stays from `base` is not copied.)
 */
export function deepMerge(base, over) {
  if (over === undefined) return base;
  if (!isPlainObject(over)) return copyClean(over);
  const under = isPlainObject(base) ? base : {};
  const merged = {};
  for (const key of new Set([...Object.keys(under), ...Object.keys(over)])) {
    if (key === '__proto__') continue;
    const inBase = Object.hasOwn(under, key) ? under[key] : undefined;
    const inOver = Object.hasOwn(over, key) ? over[key] : undefined;
    merged[key] = deepMerge(inBase, inOver);
  }
  return merged;
}

export const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');

/** The first seven characters of a commit id. */
export const short = (sha) => (sha ? String(sha).slice(0, 7) : 'unknown');

// Colour and cursor codes, and terminal titles or links (ended by BEL or ESC \).
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const stripAnsi = (text) => String(text).replace(ESCAPES, '');

/** `text` cut to at most `max` characters, the last one an ellipsis when something was cut. */
export function truncate(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  return max < 1 ? '' : `${s.slice(0, max - 1)}…`;
}

// Controls that can end or hide a line: C0 and C1 controls, the Unicode line and paragraph separators, and the marks that
// change the direction of text (they can make one text look like another).
// eslint-disable-next-line no-control-regex
const LINE_BREAKERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;

// The other format characters (Unicode category Cf: the zero-width space, the soft hyphen, the word joiner and the invisible
// operators, the byte order mark, the tag characters, the whole tag block U+E0000-U+E007F) show nothing, so they can only
// hide what a text is made of. Two are left alone: the zero-width non-joiner (U+200C) and joiner (U+200D) change how
// Persian and Indic text, and emoji sequences, are drawn, and removing them would damage the text.
// `[^\P{Cf}\u200c\u200d]` is Cf without those two.
const INVISIBLE = /(?:[^\P{Cf}\u200c\u200d]|[\u{e0000}-\u{e007f}])+/gu;

// What stands between `://` and the last `@` of the address part of a URL is a user, a password or a token. The pattern starts at `://`
// (not at the scheme), so a long run of letters costs no more than one scan; the address ends at a slash, a `?`, a `#` or a space.
const URL_CREDENTIALS = /:[\u200c\u200d]*\/[\u200c\u200d]*\/[^\s/?#]*@/g;

/** `text` with the user and password of every URL in it replaced by `***`: `https://bob:pw@host/x` becomes `https://***@host/x`. */
const hideCredentials = (text) => text.replace(URL_CREDENTIALS, '://***@');

/**
 * `value` as text for one line: each run of controls, line breaks and direction marks becomes one space, the characters
 * that show nothing are dropped (the zero-width joiner and non-joiner stay, see INVISIBLE), the ends are trimmed, the user and password of a URL are hidden (see hideCredentials), and a text longer than `max` characters is cut with an ellipsis.
 * For text that cikit did not write (a check name, a message of a provider, a branch name) before it is printed in a
 * place where a line has a meaning.
 */
export const oneLine = (value, max = 200) => truncate(hideCredentials(String(value).replace(LINE_BREAKERS, ' ').replace(INVISIBLE, '').trim()), max);

/** A commit id from a provider or a state file as the seven characters cikit prints: one line, whatever it holds. */
export const tag = (sha) => oneLine(short(sha), 12);

// ====================================================================== time

export const nowIso = () => new Date().toISOString();

// Suffix to milliseconds. "ms" is listed before "m" and "s", which end the same way.
const DURATION_UNITS = [
  ['ms', 1],
  ['h', 3600000],
  ['m', 60000],
  ['s', 1000],
];
const DECIMAL = /^\d+(?:\.\d+)?$/;

/** "90m", "2h", "45s", "250ms" or a bare number of minutes, as milliseconds; `fallback` for anything else. */
export function parseDuration(value, fallback) {
  if (value === undefined || value === null) return fallback;
  let digits = String(value).trim();
  let msPerUnit = 60000;
  const unit = DURATION_UNITS.find(([suffix]) => digits.endsWith(suffix));
  if (unit) {
    msPerUnit = unit[1];
    digits = digits.slice(0, digits.length - unit[0].length).trim();
  }
  return DECIMAL.test(digits) ? Math.round(Number(digits) * msPerUnit) : fallback;
}

/** Milliseconds as "45s", "12m" or "1h30m". */
export function fmtDuration(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes >= 90) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes - hours * 60;
    return `${hours}h${rest < 10 ? '0' : ''}${rest}m`;
  }
  return `${minutes}m`;
}

/** Wait without blocking the thread. */
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Block the thread for `ms`; for the few places that cannot be async. */
export function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ======================================================================= paths

// Every glob token and every character that means something in a regular expression.
const GLOB_TOKEN = /\*\*\/|\*\*|\*|\?|[.+^${}()|[\]\\]/g;
// What a glob token stands for in a regular expression; a character not listed is escaped.
const GLOB_MEANING = {
  '**/': '(?:.*/)?', // any folders, or none
  '**': '.*', // anything, across folders
  '*': '[^/]*', // anything inside one folder or file name
  '?': '[^/]', // one character of a name
};

/** A path glob as a regular expression for a slash-separated path; see GLOB_MEANING, all else is literal. */
export function globToRegExp(glob) {
  const source = glob.replace(GLOB_TOKEN, (token) => GLOB_MEANING[token] ?? `\\${token}`);
  return new RegExp(`^${source}$`, 's'); // the s flag: a name may hold a line break, and `**` must still reach across it
}

const compiledGlobs = new Map();
function compiledGlob(glob) {
  let compiled = compiledGlobs.get(glob);
  if (compiled === undefined) {
    compiled = globToRegExp(glob);
    compiledGlobs.set(glob, compiled);
  }
  return compiled;
}

/** `file` with forward slashes and without a leading "./". */
const slashPath = (file) => file.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');

/** The first of `globs` that matches `file`, or null. */
export function matchesAny(file, globs) {
  const target = slashPath(file);
  for (const glob of globs ?? []) {
    if (compiledGlob(glob).test(target)) return glob;
  }
  return null;
}

/** `file` relative to `root` when it lies inside it, else unchanged. */
export function rel(root, file) {
  const relative = path.relative(root, file);
  const leavesRoot = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return leavesRoot ? file : relative;
}

// ======================================================================= files

/** Write `content` so that a reader sees the old file or the new one, never half of it. */
export function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const staging = `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(staging, content);
    fs.renameSync(staging, file);
  } catch (e) {
    fs.rmSync(staging, { force: true });
    throw e;
  }
}

/** The text of a file, or undefined when it cannot be read. */
function textOf(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** The parsed JSON file, or `fallback` when it is missing, unreadable or broken. A leading byte order mark is ignored. */
export function readJson(file, fallback = null) {
  const text = textOf(file);
  if (text === undefined) return fallback;
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

/** Everything on standard input, or '' when there is none. */
export function readStdin() {
  const pieces = [];
  const chunk = Buffer.alloc(64 * 1024);
  for (;;) {
    let got;
    try {
      got = fs.readSync(0, chunk, 0, chunk.length, null);
    } catch (e) {
      if (e.code === 'EAGAIN') {
        sleepSync(10); // a pipe that has nothing yet; try again
        continue;
      }
      break; // closed, or the end on a platform that reports it as an error
    }
    if (got === 0) break;
    pieces.push(Buffer.from(chunk.subarray(0, got)));
  }
  return Buffer.concat(pieces).toString('utf8');
}

// ================================================================== arguments

const isLongFlag = (word) => word.startsWith('--');

/** "--agent-cmd=x=1" as {name: 'agent_cmd', inline: 'x=1'}; `inline` is undefined without an "=". */
function splitFlag(word) {
  const text = word.slice(2);
  const eq = text.indexOf('=');
  const name = (eq < 0 ? text : text.slice(0, eq)).replaceAll('-', '_');
  return { name, inline: eq < 0 ? undefined : text.slice(eq + 1) };
}

/**
 * Split command line arguments into flags and positional words.
 * `--key value`, `--key=value` and a bare `--flag` are flags; dashes in a key become underscores
 * (`--exit-code` is `exit_code`). A name in `spec.bool` never takes a value, and `--no-<name>` sets it false;
 * `--name=value` on a boolean (or on its `--no-` form) is a UsageError.
 * Words after a lone `--` are positional.
 */
export function parseArgs(argv, spec = {}) {
  const booleans = new Set(spec.bool ?? []);
  const stop = argv.indexOf('--');
  const words = stop < 0 ? [...argv] : argv.slice(0, stop);
  const flags = {};
  const pos = [];
  while (words.length > 0) {
    const word = words.shift();
    if (!isLongFlag(word)) {
      pos.push(word);
      continue;
    }
    const { name, inline } = splitFlag(word);
    if (inline !== undefined && (booleans.has(name) || (name.startsWith('no_') && booleans.has(name.slice(3))))) {
      throw new UsageError(`${word.slice(0, word.indexOf('='))} takes no value`);
    }
    if (inline !== undefined) flags[name] = inline;
    else if (booleans.has(name)) flags[name] = true;
    else if (name.startsWith('no_') && booleans.has(name.slice(3))) flags[name.slice(3)] = false;
    else if (words.length > 0 && !isLongFlag(words[0])) flags[name] = words.shift();
    else flags[name] = true;
  }
  if (stop >= 0) pos.push(...argv.slice(stop + 1));
  return { flags, pos };
}

// ================================================================== processes

const MAX_OUTPUT_BYTES = 512 * 1024 * 1024;

/**
 * Why `folder` cannot be the working folder of a command, or null when it can. Never throws.
 * Nothing (null or undefined) means the current folder, as it does for spawnSync.
 */
function folderProblem(folder) {
  if (folder === undefined || folder === null) return null;
  let stat;
  try {
    stat = fs.statSync(folder);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return `${folder}: no such folder (the working folder asked for)`;
    return `${folder}: cannot be used as the working folder (${e.code || e.message})`;
  }
  return stat.isDirectory() ? null : `${folder}: not a folder (the working folder asked for)`;
}

/** The exit code and message for a program that could not run to an exit status. */
function launchFailure(cmd, error) {
  if (error.code === 'ENOENT') return { code: 127, stderr: `${cmd}: command not found` };
  return { code: 1, stderr: String(error.message || error) };
}

/** spawnSync, except that a refusal to start at all (a NUL in an argument, a negative timeout) comes back as `error`, not as a throw. */
function trySpawn(cmd, args, options) {
  try {
    return spawnSync(cmd, args, options);
  } catch (error) {
    return { error };
  }
}

/**
 * Run a program to the end and collect what it printed: {code, stdout, stderr}. This never throws.
 * A program that is not installed gives code 127; a working folder that does not exist, a program that cannot
 * start and one killed by a signal or a timeout give code 1.
 * Options: cwd, input (text for standard input), env (added to the current one), timeout (ms).
 */
export function run(cmd, args = [], opts = {}) {
  const problem = folderProblem(opts.cwd);
  if (problem) return { code: 1, stdout: '', stderr: problem };
  const result = trySpawn(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    timeout: opts.timeout,
    env: { ...process.env, ...opts.env },
    encoding: 'utf8',
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  if (result.error) return { stdout: result.stdout || '', ...launchFailure(cmd, result.error) };
  return { code: result.status ?? 1, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/**
 * Like run, but standard output goes straight into `file`, so a log of any size fits: {code, stderr}.
 * Options: cwd, input, timeout (ms, 5 minutes by default).
 */
export function runToFile(cmd, args, file, opts = {}) {
  const problem = folderProblem(opts.cwd);
  if (problem) return { code: 1, stderr: problem };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sink = fs.openSync(file, 'w');
  try {
    const result = trySpawn(cmd, args, {
      cwd: opts.cwd,
      input: opts.input,
      timeout: opts.timeout || 5 * 60 * 1000,
      stdio: [opts.input === undefined ? 'ignore' : 'pipe', sink, 'pipe'],
      encoding: 'utf8',
    });
    if (result.error) return launchFailure(cmd, result.error);
    return { code: result.status ?? 1, stderr: result.stderr || '' };
  } finally {
    fs.closeSync(sink);
  }
}

export const git = (args, opts = {}) => run('git', args, opts);

/** The top folder of the work tree that holds `cwd`, or null outside a repository. */
export function repoRoot(cwd = process.cwd()) {
  const result = git(['rev-parse', '--show-toplevel'], { cwd });
  return result.code === 0 ? result.stdout.trim() : null;
}

/** null when `pid` can be signalled; else the reason. Signal 0 delivers nothing, it only asks. */
function probeProcess(pid) {
  try {
    process.kill(pid, 0);
    return null;
  } catch (e) {
    return e.code ?? 'UNKNOWN';
  }
}

/** True when a process with this id exists (also when it belongs to another user). */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false; // 0 and negative ids would address groups
  const refusal = probeProcess(pid);
  return refusal === null || refusal === 'EPERM'; // EPERM: it is there, but someone else's
}

// ====================================================================== modes

/**
 * True when a runner waits for CI in the agent's place (CIKIT_RUNNER_WAITS=1, the value 1 and no other): the agent is then
 * told to end its turn where it would otherwise start `cikit wait`. Read at the time of the call.
 */
export const runnerWaits = (env = process.env) => env.CIKIT_RUNNER_WAITS === '1';

// ====================================================================== output

export const out = (line = '') => process.stdout.write(`${line}\n`);
export const err = (line = '') => process.stderr.write(`${line}\n`);
