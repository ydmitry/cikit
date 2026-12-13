// Settings, from the weakest source to the strongest:
// built-in defaults < $XDG_CONFIG_HOME/cikit/config.json (else ~/.config/cikit/config.json)
// < <repository>/.cikitrc.json < CIKIT_* environment variables.
import os from 'node:os';
import path from 'node:path';
import { deepMerge, isPlainObject, readJson } from './util.mjs';

/** `value` and everything inside it, made unchangeable. */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

export const DEFAULTS = deepFreeze({
  // Which code host and CI system to talk to: "auto" (the first built-in provider that
  // recognises the repository), the name of a built-in one, or a path to a provider module.
  provider: 'auto',
  checks: {
    // Which checks gate the decision: "auto" gates on the required checks when the branch has
    // any, else on all of them; true and false force required-only and all.
    required_only: 'auto',
    // Report the first failure without waiting for every check to finish...
    fail_fast: true,
    // ...but give the other checks this long to finish, so failures that arrive together are fixed together.
    settle_seconds: 90,
    // After a push, how long the first check may take to show up before "no checks" is the answer.
    registration_grace_seconds: 300,
    // Check names (globs) that never count, such as ["codecov/*"].
    ignore: [],
  },
  wait: { timeout_minutes: 120, poll_seconds: 30, max_poll_seconds: 60 },
  loop: {
    max_iterations: 5,
    max_reruns_per_signature: 1,
    // How long one agent turn of `cikit loop` may take before the agent and what it started are stopped.
    turn_timeout_minutes: 60,
  },
  next: {
    // The base rule: when every failed check also fails on the newest commit of the base branch, `cikit next` says
    // ESCALATE ("red on <base> too") at once, since nothing on the branch can fix it. false leaves the rule out, for a
    // branch whose very purpose is to fix a base that is red.
    base_rule: true,
  },
  threads: {
    // Whose review threads the agent may resolve: "none", "bots" or "all".
    resolve: 'bots',
    bots: ['copilot-pull-request-reviewer', 'coderabbitai', 'github-actions', 'cursor', 'claude', 'sonarqubecloud', 'codecov'],
    ignore_authors: [],
    body_chars: 400,
  },
  sync: {
    // How the base branch is brought in: "merge" or "rebase".
    strategy: 'merge',
  },
  guard: {
    block_pending_push: true,
    // Files an agent must ask about before changing, since editing them can turn CI green without fixing anything.
    protected_paths: [
      '.github/workflows/**',
      '.github/actions/**',
      'Jenkinsfile',
      '**/Jenkinsfile*',
      '.gitlab-ci.yml',
      '**/.eslintrc*',
      '**/eslint.config.*',
      '**/tsconfig*.json',
      '**/jest.config.*',
      '**/karma.conf.*',
      '**/vitest.config.*',
      '**/playwright.config.*',
      '**/cypress.config.*',
      'codecov.yml',
      '.nycrc*',
      '.cikitrc.json',
    ],
    // Opt-in extras for agents that run hooks.
    stop_gate: false,
    auto_watch: false,
  },
  // The command `cikit next` tells the agent to run before every push.
  local_check: null,
  digest: { max_chars: 3600, max_lines_per_failure: 14, max_failures_detailed: 4, extra_patterns: [] },
});

/** `value` as a whole number above 0 (a number, or its digits as text), or null for anything else. */
export function positiveWhole(value) {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** The red results a loop may have before ESCALATE: `loop.max_iterations` when it is a whole number above 0, else the default. */
export const maxIterations = (cfg) => positiveWhole(cfg?.loop?.max_iterations) ?? DEFAULTS.loop.max_iterations;

/**
 * `settings` without the entries that cannot hold what the defaults put there: where a default is a section
 * (an object) the value must be an object, and where it is a list the value must be a list. A value of the
 * wrong type would replace the whole default section or list, and with it a protection such as
 * `guard.protected_paths`. Keys the defaults do not know pass through; `__proto__` never does.
 */
function fitToDefaults(settings, defaults) {
  const fitted = {};
  for (const [key, value] of Object.entries(settings)) {
    if (key === '__proto__') continue;
    const standard = Object.hasOwn(defaults, key) ? defaults[key] : undefined;
    if (isPlainObject(standard)) {
      if (isPlainObject(value)) fitted[key] = fitToDefaults(value, standard);
    } else if (Array.isArray(standard)) {
      if (Array.isArray(value)) fitted[key] = value;
    } else fitted[key] = value;
  }
  return fitted;
}

/** The settings in a JSON file, fitted to the defaults; {} when it is missing, broken or not an object. */
function readSettings(file) {
  const parsed = readJson(file);
  return isPlainObject(parsed) ? fitToDefaults(parsed, DEFAULTS) : {};
}

const WHOLE_NUMBER = /^\d+$/;
const PLAIN_DECIMAL = /^\d+(?:\.\d+)?$/;

/**
 * A number from an environment variable: digits, with a decimal part unless `integer`, and at least `min`.
 * Anything else (unset, empty, "5abc", "0x10", "1e3", a sign) gives undefined.
 */
function envNumber(env, name, { min = 0, integer = false } = {}) {
  const raw = String(env[name] ?? '').trim();
  if (!(integer ? WHOLE_NUMBER : PLAIN_DECIMAL).test(raw)) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : undefined;
}

/** A string from an environment variable, or undefined when it is unset or empty. */
function envText(env, name) {
  const raw = env[name];
  return raw === undefined || String(raw).trim() === '' ? undefined : String(raw).trim();
}

/** The settings named by the CIKIT_* variables, as a partial settings object. */
function fromEnvironment(env) {
  const poll = envNumber(env, 'CIKIT_POLL_SECONDS', { min: Number.MIN_VALUE });
  const maxPoll = envNumber(env, 'CIKIT_MAX_POLL_SECONDS', { min: Number.MIN_VALUE });
  return {
    provider: envText(env, 'CIKIT_PROVIDER'),
    wait: {
      poll_seconds: poll,
      // A poll set from the environment stays steady unless a cap says otherwise.
      max_poll_seconds: poll === undefined ? maxPoll : Math.max(poll, maxPoll ?? 0),
      timeout_minutes: envNumber(env, 'CIKIT_TIMEOUT_MINUTES', { min: Number.MIN_VALUE }),
    },
    checks: {
      settle_seconds: envNumber(env, 'CIKIT_SETTLE_SECONDS'),
      registration_grace_seconds: envNumber(env, 'CIKIT_GRACE_SECONDS'),
    },
    loop: {
      max_iterations: envNumber(env, 'CIKIT_MAX_ITERATIONS', { min: 1, integer: true }),
      turn_timeout_minutes: envNumber(env, 'CIKIT_TURN_TIMEOUT_MINUTES', { min: Number.MIN_VALUE }),
    },
    sync: { strategy: envText(env, 'CIKIT_SYNC_STRATEGY') },
  };
}

/**
 * The settings files that apply to the repository at `root` (null for none), from the weakest to the strongest:
 * the person's own file, then the repository's. Each entry is {owner: 'user' | 'repository', file}; the files
 * may not exist. `env` is the environment to read, the real one by default.
 */
export function settingsFiles(root, env = process.env) {
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
  const files = [{ owner: 'user', file: path.join(configHome, 'cikit', 'config.json') }];
  if (root) files.push({ owner: 'repository', file: path.join(root, '.cikitrc.json') });
  return files;
}

/**
 * The settings for the repository at `root` (null for none). `env` is the environment to read,
 * the real one by default.
 */
export function loadConfig(root, env = process.env) {
  let cfg = structuredClone(DEFAULTS);
  for (const { file } of settingsFiles(root, env)) cfg = deepMerge(cfg, readSettings(file));
  cfg = deepMerge(cfg, fromEnvironment(env));
  // A cap on the poll interval below the interval itself would mean nothing.
  const { wait } = cfg;
  if (isPlainObject(wait) && wait.max_poll_seconds < wait.poll_seconds) wait.max_poll_seconds = wait.poll_seconds;
  return cfg;
}
