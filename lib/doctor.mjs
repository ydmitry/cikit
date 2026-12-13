// `cikit doctor`: is the setup in order? It checks the tools, the repository, the settings files and the provider, and
// reports one line each, in a fixed order:
//   node, git, the repository and its branch, the settings files found (and a limit in them that cannot be used), the provider chosen (and how), the change
//   request of this branch, its checks, the provider's own lines, the loop state of the branch.
// Every line starts with `ok   `, `WARN ` or `FAIL `. A problem is a line, never an exception, and the command exits 0
// whatever it finds: a person reads the lines.
import fs from 'node:fs';
import path from 'node:path';
import { readSnapshot, selectRelevant } from './checks.mjs';
import { DEFAULTS, loadConfig, positiveWhole, settingsFiles } from './config.mjs';
import { askProvider, builtins, loadProvider, reasonOf } from './provider.mjs';
import { currentBranch, isActive, loadState } from './state.mjs';
import { lookUpChange } from './sync.mjs';
import { isPlainObject, oneLine, rel, repoRoot, run } from './util.mjs';

const MARKS = { ok: 'ok   ', warn: 'WARN ', fail: 'FAIL ' };
const LINE_LIMIT = 400;
/** How many lines of its own a provider may add; the rest is counted. */
const PROVIDER_LINES = 40;
/** How long doctor waits for one call of the provider: a check of the setup should not hang for the five minutes of a wait. */
export const DOCTOR_PROVIDER_SECONDS = 30;
const ASK = { defaultSeconds: DOCTOR_PROVIDER_SECONDS };

/** The oldest Node that cikit supports. */
const NEEDED = { major: 20, minor: 11 };

/** {ok, text} for the version of Node that runs cikit (the running one by default). */
export function nodeCheck(version = process.versions.node) {
  const [major, minor] = String(version)
    .split('.')
    .map((part) => Number.parseInt(part, 10));
  const recent = Number.isInteger(major) && Number.isInteger(minor) && (major > NEEDED.major || (major === NEEDED.major && minor >= NEEDED.minor));
  return { ok: recent, text: `node ${version} (need >= ${NEEDED.major}.${NEEDED.minor})` };
}

const firstLine = (text) => oneLine(String(text).split('\n').find((line) => line.trim() !== '') ?? '');

// ====================================================================================== settings files

/** What is in a settings file: {state: 'missing'}, {state: 'unreadable', code}, {state: 'broken'}, {state: 'not_object'} or {state: 'ok', value}. */
function inspectSettings(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { state: 'missing' };
    return { state: 'unreadable', code: e.code ?? 'error' };
  }
  let value;
  try {
    value = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return { state: 'broken' };
  }
  return isPlainObject(value) ? { state: 'ok', value } : { state: 'not_object' };
}

/** The settings files that apply, each with what it holds and the name to show for it (the repository's own is shown relative to the repository). */
function readSettingsFiles(root, env) {
  return settingsFiles(root, env).map(({ owner, file }) => ({ owner, shown: owner === 'repository' ? rel(root, file) : file, ...inspectSettings(file) }));
}

/** The lines about the settings files, as [level, text]: each file that exists, and a warning for each that is ignored. */
function settingsLines(files) {
  const found = files.filter((entry) => entry.state !== 'missing');
  if (found.length === 0) return [['ok', 'settings: no settings file found; the built-in defaults apply']];
  return found.map((entry) => {
    switch (entry.state) {
      case 'ok':
        return ['ok', `settings file: ${entry.shown}`];
      case 'broken':
        return ['warn', `settings file ${entry.shown} is not valid JSON; it is ignored`];
      case 'not_object':
        return ['warn', `settings file ${entry.shown} is not a JSON object; it is ignored`];
      default:
        return ['warn', `settings file ${entry.shown} cannot be read (${entry.code}); it is ignored`];
    }
  });
}

// ========================================================================================== provider

/** Who chose the provider: the environment, or the strongest settings file that names one; null when nobody did (the default). */
function whoChose(files, env) {
  if (String(env.CIKIT_PROVIDER ?? '').trim() !== '') return { by: 'CIKIT_PROVIDER', owner: 'environment' };
  const named = [...files].reverse().find((entry) => entry.state === 'ok' && Object.hasOwn(entry.value, 'provider'));
  return named ? { by: named.shown, owner: named.owner } : null;
}

/** What loadProvider will act on, as text: "auto", the name of a built-in provider or the path of a module. */
function chosenName(cfg) {
  return typeof cfg.provider === 'string' && cfg.provider.trim() !== '' ? cfg.provider.trim() : 'auto';
}

/** How the provider was chosen, in a few words: what kind it is, and who said so. */
function howChosen({ choice, isModule, root, chooser }) {
  if (choice === 'auto' && !chooser) return 'auto: the first built-in provider that recognises this repository';
  const kind = choice === 'auto' ? 'auto' : isModule ? `module ${rel(root, path.resolve(root, choice))}` : 'built-in';
  if (!chooser) return kind;
  return `${kind}, ${chooser.owner === 'environment' ? 'set by CIKIT_PROVIDER' : `set in ${chooser.by}`}`;
}

/** The real place of a file or folder (links followed); its own path when it cannot be looked up. */
function realPlace(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** True when `file` lies inside the folder `root`, going by where the two really are. */
function liesInside(root, file) {
  const from = path.relative(realPlace(root), realPlace(file));
  return from !== '' && from !== '..' && !from.startsWith(`..${path.sep}`) && !path.isAbsolute(from);
}

/** `reasonOf` for an error that may itself be hard to read (a message that throws when it is turned into text). */
function readReason(e) {
  try {
    return reasonOf(e);
  } catch {
    return 'an error that cannot be read';
  }
}

/** A change request is told by its number, which is a whole number above 0 (or such a number as text). */
const hasUsableNumber = (change) => (typeof change.number === 'number' && Number.isInteger(change.number) && change.number > 0) || (typeof change.number === 'string' && /^[1-9]\d*$/.test(change.number));

/** True for a line that a provider's doctor() may give: {ok: true | false | null, text}. */
const isDoctorLine = (line) => isPlainObject(line) && [true, false, null].includes(line.ok) && typeof line.text === 'string' && oneLine(line.text) !== '';

/** The level of a line of a provider: ok true is ok, false is a failure, and null (unsure) a warning. */
const levelOfLine = (line) => (line.ok === true ? 'ok' : line.ok === false ? 'fail' : 'warn');

/** The lines that follow from the change request and its checks, asked of the provider. */
async function changeLines({ provider, cfg, root, say }) {
  const found = await lookUpChange(provider, root, undefined, ASK);
  if (found.error) {
    say('fail', `pull request for this branch: ${found.error.message}`);
    return;
  }
  const { change } = found;
  if (!hasUsableNumber(change)) {
    say('fail', 'pull request for this branch: the provider gave a change with no usable number');
    return;
  }
  say('ok', `pull request for this branch: #${oneLine(change.number, 20)}${change.url ? ` ${oneLine(change.url)}` : ''}`);

  const asked = await askProvider(provider, 'checks', { cwd: root, change }, ASK);
  if (asked.thrown) {
    say('fail', `checks: ${asked.thrown}`);
    return;
  }
  const read = readSnapshot(asked.value);
  if (read.message) {
    say('fail', read.message);
    return;
  }
  const { all, required } = read.snapshot;
  say('ok', `checks: ${all.length} total, ${required.length} required -> gating on ${selectRelevant(cfg, read.snapshot).scope} checks`);
}

/** The lines the provider adds with its own doctor(); a provider without one adds none. */
async function providerOwnLines({ provider, root, say }) {
  if (typeof provider.doctor !== 'function') return;
  const asked = await askProvider(provider, 'doctor', { cwd: root }, ASK);
  const name = oneLine(provider.id, 60);
  if (asked.thrown) {
    say('fail', asked.thrown);
    return;
  }
  if (!Array.isArray(asked.value)) {
    say('fail', `provider ${name}: doctor() did not give a list of lines`);
    return;
  }
  for (const line of asked.value.slice(0, PROVIDER_LINES)) {
    if (isDoctorLine(line)) say(levelOfLine(line), line.text);
    else say('fail', `provider ${name}: doctor() gave a line that is not {ok, text}`);
  }
  if (asked.value.length > PROVIDER_LINES) say('warn', `provider ${name}: ${asked.value.length - PROVIDER_LINES} more lines of doctor() are left out`);
}

// ================================================================================================ doctor

/**
 * Run the checks and hand each line to `emit` as it is known (so a warning about code that is about to load comes before it
 * loads). `cwd` is the folder cikit runs in and `env` the environment it reads; nothing here exits or throws.
 */
export async function doctor({ cwd = process.cwd(), env = process.env, emit }) {
  const say = (level, text) => {
    emit(`${MARKS[level]}${oneLine(text, LINE_LIMIT)}`);
  };

  const node = nodeCheck();
  say(node.ok ? 'ok' : 'fail', node.text);
  const version = run('git', ['--version']);
  if (version.code === 0) say('ok', `git on PATH: ${firstLine(version.stdout)}`);
  else say('fail', 'git is not installed or not on PATH (see https://git-scm.com)');

  const root = repoRoot(cwd);
  if (!root) {
    say('fail', 'repository: not inside a git repository (run cikit in your project)');
    return;
  }
  const branch = currentBranch(root);
  if (branch === 'HEAD') say('warn', `repository: ${root}, detached HEAD (cikit keeps its state per branch; check out a branch)`);
  else say('ok', `repository: ${root} (branch ${branch})`);

  const files = readSettingsFiles(root, env);
  for (const [level, text] of settingsLines(files)) say(level, text);
  const cfg = loadConfig(root, env);
  const iterations = cfg.loop?.max_iterations;
  if (positiveWhole(iterations) === null) {
    say('warn', `loop.max_iterations is ${JSON.stringify(iterations) ?? String(iterations)}, not a whole number above 0; the default of ${DEFAULTS.loop.max_iterations} applies`);
  }

  const choice = chosenName(cfg);
  const chooser = whoChose(files, env);
  const isModule = choice !== 'auto' && !Object.hasOwn(builtins(), choice);
  // A provider module is code that runs whenever cikit loads it. That is the repository's own business when its settings file
  // names the module, and when the file lies inside the work tree, whoever named it, since whoever can change the tree can change it.
  // This is said before the file is loaded.
  if (isModule && chooser?.owner === 'repository') {
    say('warn', `provider module ${choice} is named in ${chooser.by}: its code runs whenever cikit loads it, in every command; keep it only in a repository you trust`);
  } else if (isModule && liesInside(root, path.resolve(root, choice))) {
    say('warn', `provider module ${choice} lies inside this work tree (chosen by ${chooser?.by ?? 'the settings'}): its code runs whenever cikit loads it, in every command; keep it only in a repository you trust`);
  }
  let provider = null;
  try {
    provider = await loadProvider(cfg, root);
  } catch (e) {
    say('fail', `provider: ${readReason(e)}`);
  }
  if (provider) {
    try {
      say('ok', `provider: ${oneLine(provider.id, 60)} (${howChosen({ choice, isModule, root, chooser })})`);
      await changeLines({ provider, cfg, root, say });
      await providerOwnLines({ provider, root, say });
    } catch (e) {
      // An answer that cannot be read (a getter that throws, a value that cannot be turned into text) is a finding, not a crash.
      say('fail', `provider: an answer could not be read: ${readReason(e)}`);
    }
  }

  try {
    const st = loadState(root, branch);
    say('ok', `loop state: guards ${isActive(st) ? 'on' : 'off'}, ${st.history.length} recorded verdict(s) on ${branch === 'HEAD' ? 'a detached HEAD' : `branch ${branch}`}`);
  } catch (e) {
    say('warn', `loop state: cannot be read: ${readReason(e)}`);
  }
}
