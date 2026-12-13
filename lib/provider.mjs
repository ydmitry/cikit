// Choosing and loading the provider: the module that talks to the code host and the CI system.
// This file names no vendor. The built-in providers are the modules in lib/providers/, each one named
// by its file (`<name>.mjs`, whose `id` is the same name), so adding a built-in provider means adding a file.
// Every `.mjs` file in that folder is a built-in, so helper modules live outside lib/providers/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OPTIONAL_MEMBERS, REQUIRED_MEMBERS } from './model.mjs';
import { UsageError, isPlainObject, oneLine } from './util.mjs';

const PROVIDERS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'providers');
const BUILTIN_FILE = /^([a-z][a-z0-9-]*)\.mjs$/;

/** The built-in providers in `dir`, as {name: absolute file}, in alphabetical order. That order is the order `auto` tries. */
export function builtins(dir = PROVIDERS_DIR) {
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch {
    return {};
  }
  const table = {};
  for (const file of files.sort()) {
    const match = BUILTIN_FILE.exec(file);
    if (match) table[match[1]] = path.join(dir, file);
  }
  return table;
}

const isFunction = (value) => typeof value === 'function';

/** `module`'s default export as a provider, or a UsageError that says what is wrong with it. `label` names it in the message. */
function providerOf(module, label) {
  const provider = module.default;
  const shape = `it must export default an object with id, ${REQUIRED_MEMBERS.join(' and ')}`;
  if (provider === undefined) throw new UsageError(`provider ${label} has no default export; ${shape}`);
  if (provider === null || typeof provider !== 'object') {
    throw new UsageError(`provider ${label}: the default export is not an object (it is ${provider === null ? 'null' : `a ${typeof provider}`}); ${shape}`);
  }
  const missing = [];
  if (typeof provider.id !== 'string' || provider.id === '') missing.push('id (text)');
  for (const member of REQUIRED_MEMBERS) if (!isFunction(provider[member])) missing.push(`${member}() (a function)`);
  if (missing.length > 0) throw new UsageError(`provider ${label} is missing: ${missing.join(', ')}`);
  const notFunctions = OPTIONAL_MEMBERS.filter((member) => provider[member] !== undefined && !isFunction(provider[member]));
  if (notFunctions.length > 0) throw new UsageError(`provider ${label}: ${notFunctions.join(', ')} must be a function when given`);
  return provider;
}

/** Why loading a provider failed, in full: the message goes to a person, as a usage error. */
const loadReason = (e) => (e && e.message ? e.message : String(e));

/** Import the file of a built-in provider; a file that cannot be imported or is no provider is a UsageError. */
async function importBuiltin(name, file) {
  let module;
  try {
    module = await import(pathToFileURL(file).href);
  } catch (e) {
    throw new UsageError(`built-in provider "${name}" (${file}) failed to load: ${loadReason(e)}`);
  }
  return providerOf(module, `"${name}"`);
}

/**
 * The first built-in provider whose `detect` says it serves `root`. One that has no `detect`, throws in it,
 * says no, or cannot be loaded is passed over; the refusal says which of those happened to which.
 */
async function detectBuiltin(table, root) {
  const tried = [];
  for (const [name, file] of Object.entries(table)) {
    let provider;
    try {
      provider = await importBuiltin(name, file);
    } catch (e) {
      tried.push(`${name} (${loadReason(e)})`);
      continue;
    }
    if (!isFunction(provider.detect)) {
      tried.push(`${name} (has no detect)`);
      continue;
    }
    try {
      if (await deadlined(provider, 'detect', (deadline) => provider.detect({ cwd: root, deadline }))) return provider;
      tried.push(name);
    } catch (e) {
      tried.push(`${name} (detect failed: ${loadReason(e)})`);
    }
  }
  throw new UsageError(
    `no built-in provider recognises this repository (tried: ${tried.join(', ') || 'none'}). Set "provider" in .cikitrc.json, or CIKIT_PROVIDER, to the name of a built-in provider or to the path of a provider module`,
  );
}

/** Import the provider module at `choice`, a path from the repository root (or the current folder outside a repository). */
async function importFromPath(choice, root, table) {
  const file = path.resolve(root ?? process.cwd(), choice);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    const names = Object.keys(table).join(', ');
    throw new UsageError(`provider "${choice}" is neither a built-in provider (${names || 'none'}) nor a module file (${file})`);
  }
  let module;
  try {
    module = await import(pathToFileURL(file).href);
  } catch (e) {
    throw new UsageError(`provider module ${choice} (${file}) failed to load: ${loadReason(e)}`);
  }
  return providerOf(module, `module ${choice}`);
}

/**
 * The provider that the settings choose: `cfg.provider`, which CIKIT_PROVIDER overrides when the settings
 * are loaded. "auto" (also none) takes the first built-in provider whose `detect` is true; the name of a
 * built-in provider takes that one; anything else is the path of a module, relative to the repository `root`.
 * A module that lacks `id`, `change` or `checks` is refused with a UsageError that names what it lacks.
 * `options.dir` is the folder of built-in providers, for tests.
 */
export async function loadProvider(cfg, root, options = {}) {
  const setting = cfg?.provider ?? 'auto';
  if (typeof setting !== 'string') throw new UsageError('the setting "provider" must be text: "auto", the name of a built-in provider or the path of a module');
  const choice = setting.trim() === '' ? 'auto' : setting.trim();
  const table = builtins(options.dir);
  if (choice === 'auto') return detectBuiltin(table, root ?? process.cwd());
  if (Object.hasOwn(table, choice)) return importBuiltin(choice, table[choice]);
  return importFromPath(choice, root, table);
}

// ============================================================ the provider a loop was started with

/**
 * What `cikit start` writes down about the provider it works with, so that the guards need not ask every built-in provider
 * whether it serves the repository on each command: {builtin: id} for a built-in (also one that `auto` picked), {module:
 * absolute path} for a provider module, null when the provider cannot be told from the settings (nothing is recorded then).
 */
export function providerRecord(cfg, root, provider) {
  if (!provider || typeof provider.id !== 'string') return null;
  const setting = cfg?.provider ?? 'auto';
  if (typeof setting !== 'string') return null;
  const choice = setting.trim() === '' ? 'auto' : setting.trim();
  const table = builtins();
  if (choice === 'auto' || Object.hasOwn(table, choice)) return Object.hasOwn(table, provider.id) ? { builtin: provider.id } : null;
  return { module: path.resolve(root ?? process.cwd(), choice) };
}

/**
 * The provider a record names (see providerRecord), loaded as it is, with no `detect`. A record that is no record gives null;
 * one that names a provider which cannot be loaded is a UsageError. `options.dir` is the folder of built-in providers, for tests.
 */
export async function loadRecordedProvider(record, root, options = {}) {
  if (!isPlainObject(record)) return null;
  const table = builtins(options.dir);
  if (typeof record.builtin === 'string' && Object.hasOwn(table, record.builtin)) return importBuiltin(record.builtin, table[record.builtin]);
  if (typeof record.module === 'string' && record.module !== '') return importFromPath(record.module, root, table);
  return null;
}

// ============================================================ the commands that watch CI

/**
 * The patterns a provider gives in `waitCommands`: the commands an agent might run to watch that provider's CI itself,
 * which the guard keeps out of the conversation. Only a list counts, and only its regular expressions; each one comes
 * back as a copy without the g and y flags, which would make a pattern remember where it last matched. A provider with no
 * such list, or with something else in its place, gives an empty list. This never throws, however the provider is made.
 */
export function waitCommandsOf(provider) {
  try {
    const listed = provider?.waitCommands;
    if (!Array.isArray(listed)) return [];
    return listed.filter((pattern) => pattern instanceof RegExp).map((pattern) => new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')));
  } catch {
    return [];
  }
}

// ============================================================================ the time a call may take

/** How long one call of a provider may take when nothing else is said: five minutes. */
export const DEFAULT_PROVIDER_SECONDS = 300;
const LONGEST_TIMER_MS = 2 ** 31 - 1; // a longer timer would fire at once

/** The error of a call that was not answered in time; the only error that askProvider words as "did not answer". */
class DeadlineError extends Error {}

/**
 * The limit of one call in seconds: CIKIT_PROVIDER_TIMEOUT_SECONDS when it is a number above 0 (digits, with a decimal
 * part if need be), else the `defaultSeconds` of the call when that is a number above 0, else five minutes.
 */
function deadlineSeconds(defaultSeconds) {
  const named = String(process.env.CIKIT_PROVIDER_TIMEOUT_SECONDS ?? '').trim();
  if (/^\d+(?:\.\d+)?$/.test(named) && Number(named) > 0 && Number.isFinite(Number(named))) return Number(named);
  return Number.isFinite(defaultSeconds) && defaultSeconds > 0 ? defaultSeconds : DEFAULT_PROVIDER_SECONDS;
}

/**
 * The answer of `call(deadline)`, a call of `member` of the provider, or an Error that says the provider did not answer it in
 * time. `deadline` is the time (epoch milliseconds) the call must end by, for the call to hand to the provider: the timer here
 * can end the wait only for a provider that returns a promise, and one that blocks (a spawnSync, say) holds the timer until it
 * returns, so it has to honour the deadline itself. Whatever `call` throws or rejects with comes through as it is. The timer is
 * cleared as soon as the call has settled, and a call that settles after its deadline is heard by nobody and harms nothing. A
 * provider call that never settles would otherwise leave the process with nothing to wait for, and it would end without a
 * word. `options.defaultSeconds` is the limit of a caller that wants another than five minutes; CIKIT_PROVIDER_TIMEOUT_SECONDS
 * beats it.
 */
export async function deadlined(provider, member, call, options = {}) {
  const seconds = deadlineSeconds(options.defaultSeconds);
  const ms = Math.min(seconds * 1000, LONGEST_TIMER_MS);
  const deadline = Date.now() + ms;
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineError(`provider ${oneLine(provider.id)} did not answer ${member}() within ${seconds} s`)), ms);
  });
  try {
    return await Promise.race([call(deadline), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The arguments of a member with the deadline of its call added (see `deadlined`); arguments that are no object stay as they are. */
const withDeadlineArg = (args, deadline) => (isPlainObject(args) ? { ...args, deadline } : args);

/**
 * The limit of a call that a guard or a hook makes, in seconds. Any failure there means no opinion, and a hook runs inside
 * somebody's tool call, so it must not hold that call for the five minutes of an ordinary command.
 */
export const HOOK_PROVIDER_SECONDS = 10;
/** The options of askProvider for such a call (CIKIT_PROVIDER_TIMEOUT_SECONDS, when set, still beats it). */
export const HOOK_DEADLINE = { defaultSeconds: HOOK_PROVIDER_SECONDS };

/**
 * `provider` as it is, except that each of its members that is a function is called with the deadline of `seconds` (see
 * `deadlined`), which its argument carries as `deadline`: for code that asks the provider through other code that does not pass
 * options on.
 */
export function withDeadline(provider, seconds = HOOK_PROVIDER_SECONDS) {
  if (provider === null || typeof provider !== 'object') return provider;
  return new Proxy(provider, {
    get(target, name) {
      const member = Reflect.get(target, name, target);
      if (typeof member !== 'function' || typeof name !== 'string') return member;
      return (args) => deadlined(target, name, (deadline) => member.call(target, withDeadlineArg(args, deadline)), { defaultSeconds: seconds });
    },
  });
}

// ===================================================================== calling a member

/** What went wrong, as one line: the message of an error, or the text of whatever else was thrown or answered. */
export const reasonOf = (e) => oneLine(e && e.message ? e.message : e);

/**
 * Call a member of the provider with one argument, with a limit on the time it may take (see `deadlined`); the argument carries
 * that limit as `deadline` (epoch milliseconds). The answer comes back as {value}; a throw, a rejection, or no answer in time
 * comes back as {thrown: text} with the provider and the member named, and never escapes: a provider that fails is a problem to
 * report, not a crash.
 */
export async function askProvider(provider, member, args, options = {}) {
  try {
    return { value: await deadlined(provider, member, (deadline) => provider[member](withDeadlineArg(args, deadline)), options) };
  } catch (e) {
    if (e instanceof DeadlineError) return { thrown: e.message };
    return { thrown: `provider ${oneLine(provider.id)} failed in ${member}(): ${reasonOf(e)}` };
  }
}
