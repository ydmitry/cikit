// A provider whose answers come from a JSON scenario file, for every test of the core.
// Plain JavaScript, Node built-ins only.
//
// Use it:   CIKIT_PROVIDER=<path to this file>  CIKIT_FAKE_SCENARIO=<path to a scenario file>
// The scenario file is read again on every call, so a test may rewrite it between two calls of the command.
// Every call is appended, as one JSON object per line, to `<scenario file>.calls`:
//   {"method": "checks", "commit": "<headSha>"}   change: {number}   failure: {check}   rerun: {checks: [names]}
//   reply: {threadId, body}   resolve: {threadId}   access: {login}   baseChecks: {baseBranch}   detect, threads, doctor: no fields
// (the folder `cwd` is not logged: it differs from run to run).
// "One snapshot per call" counts the lines of that file, so the counters continue for as long as it exists,
// also across separate processes, and start over when a test deletes it.
//
// The scenario, every key optional:
//
//   {
//     "detect": true,                    // what detect() says; false makes `auto` skip it. Default true
//     "change": { ...Change },           // what change() gives: any of the fields of a Change, the rest is filled in
//                                        //   (number 1, state OPEN, base main, ...). A list of them is served one
//                                        //   per call, the last one repeating. {"error": {"kind", "message"}} gives
//                                        //   that error. Without "change": a no_change error.
//                                        //   "head_from_git": {"git_dir": "<bare repo>", "ref": "refs/heads/feat"}
//                                        //   makes headSha the commit of that ref at the time of the call.
//     "required": ["build"],             // names of the checks that count as required in every snapshot
//                                        //   (a snapshot of the {all, required} form below may name its own)
//     "checks": [ snapshot, ... ],       // one snapshot per call of checks(), the last one repeating; or an object
//                                        //   {"<headSha>": [snapshot, ...], "*": [...]} counted per head commit
//                                        //   ("*" serves the commits with no key; none gives {ok: true, all: [], required: []})
//                                        // a snapshot is: [Check, ...] (all of them; the required ones come from "required"),
//                                        //   {"all": [Check, ...], "required": ["name", ...]} the same with its own
//                                        //   required names ("required" may be left out: then the top-level one applies),
//                                        //   {"ok": false, "error": "text"} for a snapshot that failed, or
//                                        //   {"throw": "text"} for a provider that throws
//     "logs": { "<check name>": "log text" },   // failure() writes the text to a file in `dir` and digests it;
//                                        //   a check with no entry gives null
//     "threads": [ ...Thread ],          // or a whole result such as {"ok": false, "error": "text"}
//     "viewer": "me",                    // the login that threads() reports as the viewer
//     "reviews": [ ...Review ],
//     "access": { "alice": "write", "*": "read" },   // access() by login; a text for everyone; default "unknown"
//     "baseChecks": [ ...Check ],        // or {"ok": false, "error": "text"}; default no checks
//     "reply": {...}, "resolve": {...}, "rerun": {...}, "doctor": [...]   // answers replacing the defaults
//   }
//
// A Check is {"name": "build", "bucket": "pass|fail|pending|cancel|skipping", "link"?, "description"?}.
// failure(check, {dir, digest}) needs `digest`, the core's function digestFile(file, {name}).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const scenarioFile = () => {
  const file = process.env.CIKIT_FAKE_SCENARIO;
  if (!file) throw new Error('the fake provider needs CIKIT_FAKE_SCENARIO: the path of a JSON scenario file');
  return file;
};

const readScenario = () => JSON.parse(fs.readFileSync(scenarioFile(), 'utf8'));

/** The calls logged so far. */
function loggedCalls() {
  try {
    return fs
      .readFileSync(`${scenarioFile()}.calls`, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** Log a call and return how many calls of the same kind came before it. `same` tells which kind counts. */
function record(entry, same = (other) => other.method === entry.method) {
  const before = loggedCalls().filter(same).length;
  fs.appendFileSync(`${scenarioFile()}.calls`, `${JSON.stringify(entry)}\n`);
  return before;
}

/** The item for call number `index` of a list: one per call, the last one repeating. */
const nth = (list, index) => list[Math.min(index, list.length - 1)];

const git = (gitDir, args) => execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const CHANGE_DEFAULTS = {
  number: 1,
  url: 'https://example.test/change/1',
  state: 'OPEN',
  draft: false,
  headSha: '0'.repeat(40),
  headBranch: 'feat',
  baseBranch: 'main',
  mergeable: 'MERGEABLE',
  mergeState: 'BLOCKED',
  reviewDecision: null,
};

function changeFrom(scenario, index) {
  const given = Array.isArray(scenario.change) ? nth(scenario.change, index) : scenario.change;
  if (given === undefined || given === null) return { error: { kind: 'no_change', message: 'the fake scenario has no change' } };
  if (given.error) return { error: given.error };
  const { head_from_git: follow, ...fields } = given;
  const change = { ...CHANGE_DEFAULTS, ...fields };
  if (follow) change.headSha = git(follow.git_dir, ['rev-parse', follow.ref]);
  return change;
}

/** The snapshot for this call of checks(), as the provider interface says. */
function snapshotFrom(scenario, change, index) {
  const list = Array.isArray(scenario.checks) ? scenario.checks : keyedList(scenario.checks, change?.headSha);
  if (list.length === 0) return { ok: true, all: [], required: [] };
  const entry = nth(list, index);
  if (entry && entry.throw !== undefined) throw new Error(String(entry.throw));
  if (entry && !Array.isArray(entry) && entry.ok === false) return { ok: false, error: entry.error ?? 'the fake scenario says: failed' };
  const all = Array.isArray(entry) ? entry : (entry?.all ?? []);
  const requiredNames = new Set(entry?.required ?? scenario.required ?? []);
  return { ok: true, all, required: all.filter((c) => requiredNames.has(c.name)) };
}

/** The list of snapshots of a scenario that keys them by commit: the key of this commit, else "*", else none. */
function keyedList(byCommit, headSha) {
  if (!byCommit || typeof byCommit !== 'object') return [];
  const sha = String(headSha ?? '');
  const key = Object.keys(byCommit).find((k) => k !== '*' && (k === sha || (k.length >= 7 && sha.startsWith(k))));
  return byCommit[key ?? '*'] ?? [];
}

/** A file name for a check name. */
const fileName = (name) => String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'check';

/** An override from the scenario when there is one, else the default. */
const answer = (scenario, key, fallback) => scenario[key] ?? fallback;

export default {
  id: 'fake',

  detect() {
    record({ method: 'detect' });
    return readScenario().detect !== false;
  },

  change({ number } = {}) {
    const index = record({ method: 'change', ...(number === undefined ? {} : { number }) });
    return changeFrom(readScenario(), index);
  },

  checks({ change } = {}) {
    const commit = change?.headSha;
    const scenario = readScenario();
    const keyed = !Array.isArray(scenario.checks);
    const index = record({ method: 'checks', commit }, (other) => other.method === 'checks' && (!keyed || other.commit === commit));
    return snapshotFrom(scenario, change, index);
  },

  failure(check, { dir, digest } = {}) {
    record({ method: 'failure', check: check.name });
    const text = readScenario().logs?.[check.name];
    if (text === undefined) return null;
    if (typeof digest !== 'function') throw new Error('the fake provider needs the digest function of the core to describe a failure');
    fs.mkdirSync(dir, { recursive: true });
    const logFile = path.join(dir, `${fileName(check.name)}.log`);
    fs.writeFileSync(logFile, text);
    const digested = digest(logFile, { name: check.name });
    return {
      name: check.name,
      link: check.link ?? '',
      kind: 'fake',
      signature: digested.signature,
      logFile,
      failedTasks: digested.failedTasks ?? [],
      annotations: [],
      excerpt: digested.excerpt ?? [],
      notes: [],
    };
  },

  rerun({ checks = [] } = {}) {
    record({ method: 'rerun', checks: checks.map((c) => c.name) });
    return answer(readScenario(), 'rerun', { ok: true, lines: checks.map((c) => `rerun requested: ${c.name}`) });
  },

  threads() {
    record({ method: 'threads' });
    const scenario = readScenario();
    const given = scenario.threads;
    if (given && !Array.isArray(given)) return given;
    return { ok: true, viewer: scenario.viewer ?? 'me', threads: given ?? [], reviews: scenario.reviews ?? [] };
  },

  reply({ threadId, body }) {
    record({ method: 'reply', threadId, body });
    return answer(readScenario(), 'reply', { ok: true, url: `https://example.test/thread/${threadId}#reply` });
  },

  resolve({ threadId }) {
    record({ method: 'resolve', threadId });
    return answer(readScenario(), 'resolve', { ok: true });
  },

  access({ login }) {
    record({ method: 'access', login });
    const { access } = readScenario();
    if (typeof access === 'string') return access;
    return access?.[login] ?? access?.['*'] ?? 'unknown';
  },

  baseChecks({ change } = {}) {
    record({ method: 'baseChecks', baseBranch: change?.baseBranch });
    const { baseChecks } = readScenario();
    if (baseChecks && !Array.isArray(baseChecks)) return baseChecks;
    return { ok: true, checks: baseChecks ?? [] };
  },

  doctor() {
    record({ method: 'doctor' });
    return answer(readScenario(), 'doctor', [{ ok: true, text: 'fake provider: answers come from the scenario file' }]);
  },
};
