// `cikit wait`: block, with no model running, until the CI of a change request is final, then say what failed.
//
// One call of waitCI is one wait. It finds the change request, takes the lock of its commit, asks the provider for the
// checks again and again until a verdict is reached, describes the failures, writes the verdict into the state of the
// branch and the text into .cikit/logs/<sha7>/summary.txt, and returns the result with the text an agent reads.
// Nine verdicts end a wait: GREEN, RED, CANCELLED, TIMEOUT, HEAD_MOVED, NO_CHECKS, NO_PR, ERROR and ALREADY_WAITING.
// Progress lines go to standard error, never to standard output.
import path from 'node:path';
import { classify, readSnapshot, selectRelevant } from './checks.mjs';
import { digestFile } from './digest.mjs';
import { askProvider, deadlined, reasonOf } from './provider.mjs';
import { acquireLock, clearLock, currentBranch, loadState, logsDir, recordVerdict, saveState } from './state.mjs';
import { lookUpChange } from './sync.mjs';
import { capLines, fenced } from './text.mjs';
import { err, fmtDuration, oneLine, rel, sha1, short, sleep, tag, writeFileAtomic } from './util.mjs';

/** What `cikit wait` answers when a runner waits for CI in the agent's place (CIKIT_RUNNER_WAITS=1). */
export const RUNNER_VERDICT = 'RUNNER_WAITS';
export const RUNNER_TEXT = 'The runner waits for CI; end your turn.';

// ------------------------------------------------------------------------------------------------ limits

/** No poll is shorter than this, whatever the settings say. */
const POLL_FLOOR_MS = 10;
/** After this long a poll grows by a quarter each time, up to its cap. */
const SLOWDOWN_AFTER_MS = 10 * 60 * 1000;
const SLOWDOWN_FACTOR = 1.25;
/** The change request is looked at again every this many polls: a head that moved ends the wait. */
const HEAD_CHECK_EVERY = 4;
/** A picture of final checks is taken for final at once only when the last of them finished this long ago. */
const QUIET_BEFORE_GREEN_MS = 2 * 60 * 1000;
/** A progress line is printed when the picture changes, and at least this often. */
const PROGRESS_EVERY_MS = 10 * 60 * 1000;
/** A push this recent may not be on the host yet: the wait looks again this many times, this far apart at most. */
const RECENT_PUSH_MS = 2 * 60 * 1000;
const HEAD_LOOKS = 20;
const HEAD_PAUSE_MAX_MS = 3000;
/** This many looks at the checks in a row that failed end the wait with ERROR. */
const UNREAD_LIMIT = 12;
/** The lock is tried for this many times, this far apart, when it cannot be settled; a wait that outlives its time by this much has lost its lock. */
const LOCK_TRIES = 5;
const LOCK_RETRY_MS = 200;
const LOCK_MARGIN_MS = 5 * 60 * 1000;

const DEFAULT_MAX_CHARS = 3600;
const DEFAULT_DETAILED = 4;
/** How many names one line of the text spells out. */
const NAMES_PER_LINE = 10;
const NAME_WIDTH = 80;
const DESCRIPTION_WIDTH = 200;
const TASKS_SHOWN = 12;

// ----------------------------------------------------------------------------------------------- helpers

/** Seconds from the settings as milliseconds; `fallback` (milliseconds) when the setting is no number from 0 up. */
function secondsAsMs(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : fallback;
}

/** Minutes from the settings as milliseconds; `fallback` unless the setting is a number (or the text of one) above 0: no wait ends the moment it starts. */
function minutesAsMs(value, fallback) {
  const usable = typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''); // Number('') and Number(null) are 0, Number(true) is 1
  const n = usable ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n * 60 * 1000 : fallback;
}

/** A whole number above 0, else `fallback`. */
const wholeNumber = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);

/** The clocks of a wait, from the settings. */
function clocksOf(cfg) {
  const pollMs = Math.max(POLL_FLOOR_MS, secondsAsMs(cfg?.wait?.poll_seconds, 30 * 1000));
  return {
    pollMs,
    maxPollMs: Math.max(pollMs, secondsAsMs(cfg?.wait?.max_poll_seconds, 60 * 1000)),
    settleMs: secondsAsMs(cfg?.checks?.settle_seconds, 90 * 1000),
    graceMs: secondsAsMs(cfg?.checks?.registration_grace_seconds, 300 * 1000),
    limitMs: minutesAsMs(cfg?.wait?.timeout_minutes, 120 * 60 * 1000),
  };
}

/**
 * The next poll interval: the interval itself for the first ten minutes of the wait, then a quarter more each time,
 * up to `maxPollMs`.
 */
export function slowedPoll(pollMs, maxPollMs, waitedMs) {
  return waitedMs > SLOWDOWN_AFTER_MS ? Math.min(maxPollMs, Math.round(pollMs * SLOWDOWN_FACTOR)) : pollMs;
}

/** The result of a wait, with every field its text and its JSON may need; `fields` replace the blanks. */
function blankResult(started, fields) {
  return {
    verdict: null,
    message: null,
    notes: [],
    pr: null,
    sha: null,
    url: null,
    scope: null,
    counts: null,
    failures: [],
    moreFailed: [],
    pendingNames: [],
    cancelledNames: [],
    optionalFailed: [],
    elapsedMs: Date.now() - started,
    ...fields,
  };
}

/** A result that ends the wait before any check was read, with its text. */
function earlyResult(started, cfg, root, fields) {
  const result = blankResult(started, fields);
  result.text = renderWait(result, cfg, root);
  return result;
}

// ======================================================================= from the change to the lock

/** The verdict and the message for a change request that the provider could not give. */
function noChange({ kind, message }) {
  if (kind === 'no_change') return { verdict: 'NO_PR', message: `no pull request to wait for: ${message}` };
  return { verdict: 'ERROR', message: `cannot read the pull request: ${message}` };
}

const hasHead = (change) => typeof change.headSha === 'string' && change.headSha !== '';

/**
 * A host may go on showing the previous head for a short while after a push. When the newest push cikit recorded is two
 * minutes old at most, was made from the branch that is checked out, and is not yet the head of the change, look at the
 * change again (twenty times at most) until it is. Gives the change as it stands then.
 */
async function awaitPushedHead({ root, provider, change, pollMs, pause }) {
  const newest = loadState(root).pushes.at(-1);
  const fresh = newest && typeof newest.sha === 'string' && newest.sha !== change.headSha && Date.now() - Date.parse(newest.at) < RECENT_PUSH_MS;
  if (!fresh || currentBranch(root) !== change.headBranch) return change;

  let current = change;
  for (let look = 0; look < HEAD_LOOKS && current.headSha !== newest.sha; look += 1) {
    await pause(Math.min(HEAD_PAUSE_MAX_MS, Math.max(20, pollMs)));
    const again = await lookUpChange(provider, root, current.number);
    if (again.change && hasHead(again.change)) current = again.change;
  }
  return current;
}

/**
 * Take the lock of this commit. A holder that is alive, young enough and waits on the same commit stays: {held: record}.
 * One that waits on another commit is replaced (its wait ends in HEAD_MOVED by itself). A lock that cannot be settled is
 * tried again; {problem: text} says why none was taken.
 */
async function takeLock({ root, sha, change, kind, limitMs, pause }) {
  for (let attempt = 0; attempt < LOCK_TRIES; attempt += 1) {
    let taken;
    try {
      taken = acquireLock(root, { sha, pr: change.number, kind }, { maxAgeMs: limitMs + LOCK_MARGIN_MS, accept: (holder) => holder.sha !== sha });
    } catch (e) {
      return { problem: `cannot take the wait lock: ${reasonOf(e)}` };
    }
    if (taken.ok) return { ok: true };
    if (taken.reason === 'held') return { held: taken.holder };
    await pause(LOCK_RETRY_MS);
  }
  return { problem: 'the wait lock is busy; run `cikit wait` again in a moment' };
}

/** The message of a wait that found another one on the same commit. */
function otherWaiter(holder) {
  const pid = Number.isInteger(holder?.pid) ? holder.pid : 'unknown';
  const what = oneLine(holder?.kind || 'wait', 20);
  return `another cikit ${what} (pid ${pid}) already waits for this commit`;
}

// ================================================================================ the loop of one wait

/** The checks of one snapshot that count, sorted by bucket: {list, scope, optionalFailed, cls}. */
function picture(cfg, snapshot, scope) {
  const chosen = selectRelevant(cfg, snapshot, scope);
  return { ...chosen, cls: classify(chosen.list) };
}

/**
 * What a picture of the checks comes to: {verdict, message?} when the wait is over, else null. `mood` keeps what the
 * earlier looks left: when the first failure was seen, and how many looks in a row showed every check final.
 */
function ruling(look, mood, now, w) {
  const { cls, list } = look;
  if (cls.failed.length > 0) {
    // Nothing else running: report the failure now. Otherwise the other checks get the settle time to end as well.
    mood.firstFailAt ??= now;
    mood.finalLooks = 0;
    const settled = w.failFast && now - mood.firstFailAt >= w.clocks.settleMs;
    return cls.pending.length === 0 || settled ? { verdict: 'RED' } : null;
  }
  mood.firstFailAt = null;

  if (list.length === 0) {
    mood.finalLooks = 0;
    if (now - w.started < w.clocks.graceMs) return null;
    return { verdict: 'NO_CHECKS', message: `no checks were registered for ${tag(w.sha)} within ${fmtDuration(w.clocks.graceMs)}` };
  }
  if (cls.pending.length > 0) {
    mood.finalLooks = 0;
    return null;
  }

  // Every check is final. One quick check may be done before the slower checks have shown up at all, so a picture
  // whose newest activity is recent (a push, or a check that ended minutes ago) counts only when the next look is the
  // same; an older one counts at once.
  mood.finalLooks += 1;
  const lastActivity = Math.max(w.pushedAt, ...list.map((check) => Date.parse(check.completedAt || '') || 0));
  if (mood.finalLooks >= 2 || now - lastActivity > QUIET_BEFORE_GREEN_MS) return { verdict: cls.cancelled.length > 0 ? 'CANCELLED' : 'GREEN' };
  return null;
}

/**
 * Poll until the wait is over. Gives {verdict, message?, change, look}: `change` as last read, `look` the last picture of
 * the checks (null when none could be read). The head of the change request is looked at again every fourth poll.
 */
async function watchChecks(w) {
  const { root, provider, sha } = w;
  let { change } = w;
  let pollMs = w.clocks.pollMs;
  const mood = { firstFailAt: null, finalLooks: 0 };
  let look = null;
  let unread = 0;
  let lastUnread = null;
  let printed = { line: '', at: 0 };

  for (let polls = 1; ; polls += 1) {
    if (polls % HEAD_CHECK_EVERY === 0) {
      const again = await lookUpChange(provider, root, change.number);
      if (again.change && hasHead(again.change)) {
        if (again.change.headSha !== sha) return { verdict: 'HEAD_MOVED', message: movedMessage(again.change.headSha), change };
        change = again.change;
      }
    }

    const answered = await askProvider(provider, 'checks', { cwd: root, change });
    if (answered.thrown) return { verdict: 'ERROR', message: answered.thrown, change };
    const read = readSnapshot(answered.value);
    const now = Date.now();
    if (read.snapshot) {
      unread = 0;
      look = picture(w.cfg, read.snapshot, w.scope);
      const over = ruling(look, mood, now, w);
      if (over) return { ...over, change, look };
      printed = progressLine(w, look, now, printed);
    } else {
      unread += 1;
      lastUnread = read.message;
      if (!read.transient || unread >= UNREAD_LIMIT) return { verdict: 'ERROR', message: read.message, change };
    }

    if (now >= w.deadline) return { verdict: 'TIMEOUT', message: look ? null : lastUnread, change, look };
    await sleep(Math.min(pollMs, Math.max(50, w.deadline - now)));
    pollMs = slowedPoll(pollMs, w.clocks.maxPollMs, Date.now() - w.started);
  }
}

const movedMessage = (sha) => `the head of the pull request is now ${tag(sha)}; run \`cikit wait\` again for it`;

/** Print the progress line when the picture changed or ten minutes passed; gives what was printed last. */
function progressLine(w, look, now, last) {
  if (!w.progress) return last;
  const { failed, pending, passed } = look.cls;
  const line = `pending=${pending.length} failed=${failed.length} passed=${passed.length}`;
  if (line === last.line && now - last.at < PROGRESS_EVERY_MS) return last;
  err(`[cikit ${fmtDuration(now - w.started)}] ${tag(w.sha)} ${line}`);
  return { line, at: now };
}

// ================================================================================= describing failures

/** The strings of a list from a provider; anything else gives no strings. */
const textsOf = (list) => (Array.isArray(list) ? list.filter((item) => typeof item === 'string') : []);
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

/**
 * A Failure that can be printed, from what the provider gave for the check (`given`, anything) and what went wrong
 * asking it (`trouble`, text or null). What is missing is made from the check: its name and description give the
 * signature, and with nothing from the provider the description is a note.
 */
function failureOf(check, given, trouble) {
  const description = typeof check.description === 'string' ? check.description : '';
  const own = given !== null && typeof given === 'object' && !Array.isArray(given) ? given : null;
  const failure = {
    name: nonEmpty(own?.name) ? own.name : check.name,
    link: typeof own?.link === 'string' ? own.link : typeof check.link === 'string' ? check.link : '',
    kind: nonEmpty(own?.kind) ? own.kind : 'external',
    signature: nonEmpty(own?.signature) ? own.signature : sha1(`${check.name}\n${description}`).slice(0, 10),
    logFile: nonEmpty(own?.logFile) ? own.logFile : null,
    failedTasks: textsOf(own?.failedTasks),
    annotations: textsOf(own?.annotations),
    excerpt: textsOf(own?.excerpt),
    notes: textsOf(own?.notes),
  };
  if (!own && description) failure.notes.push(description.slice(0, DESCRIPTION_WIDTH));
  if (trouble) failure.notes.push(trouble);
  return failure;
}

/** Ask the provider why one check failed; whatever it does, a Failure comes back. */
async function describeOne(check, { root, cfg, provider, change, dir }) {
  if (typeof provider.failure !== 'function') return failureOf(check, null, null);
  // The settings of the digest apply to every log the provider digests, whatever it asks for.
  const settings = {};
  if (cfg?.digest?.max_lines_per_failure !== undefined) settings.maxLines = cfg.digest.max_lines_per_failure;
  if (cfg?.digest?.extra_patterns !== undefined) settings.extraPatterns = cfg.digest.extra_patterns;
  const digest = (file, opts) => digestFile(file, { ...opts, ...settings });
  try {
    return failureOf(check, await deadlined(provider, 'failure', (deadline) => provider.failure(check, { cwd: root, change, dir, digest, deadline })), null);
  } catch (e) {
    return failureOf(check, null, `could not describe this failure: ${reasonOf(e)}`);
  }
}

/** The first failures in detail (as many as digest.max_failures_detailed), the names of the rest. */
async function describeFailures(failed, context) {
  const shown = failed.slice(0, wholeNumber(context.cfg?.digest?.max_failures_detailed, DEFAULT_DETAILED));
  const failures = [];
  for (const check of shown) failures.push(await describeOne(check, context));
  return { failures, moreFailed: failed.slice(shown.length).map((check) => check.name) };
}

// ================================================================================= the end of a wait

/** What the state remembers of the verdict: the history that makes "the same failure twice" known, and the timeouts in a row. */
function remember(root, result, look) {
  const st = loadState(root); // read again: other commands may have written it during the wait
  if (['RED', 'GREEN', 'CANCELLED'].includes(result.verdict)) {
    const red = result.verdict === 'RED';
    const signatures = red ? [...new Set([...result.failures.map((failure) => failure.signature), ...result.moreFailed.map((name) => sha1(name).slice(0, 10))])] : [];
    recordVerdict(st, { sha: result.sha, verdict: result.verdict, signatures, failed: red ? look.cls.failed.map((check) => check.name) : [] });
    st.pr = result.pr;
    st.timeouts = 0;
  } else if (result.verdict === 'TIMEOUT') {
    st.timeouts = (Number.isInteger(st.timeouts) ? st.timeouts : 0) + 1;
  }
  saveState(root, st);
}

/** The result of a wait that ran its loop to an end that has a picture: RED, GREEN, CANCELLED, TIMEOUT or NO_CHECKS. */
async function concludeWith(w, ending) {
  const { root, cfg, provider, sha } = w;
  const { verdict, message, change, look } = ending;
  const result = blankResult(w.started, { verdict, message, pr: change.number, sha, url: change.url });
  if (look) {
    const { cls } = look;
    Object.assign(result, {
      scope: look.scope,
      counts: { failed: cls.failed.length, cancelled: cls.cancelled.length, pending: cls.pending.length, passed: cls.passed.length, skipped: cls.skipped.length },
      pendingNames: cls.pending.map((check) => check.name),
      cancelledNames: cls.cancelled.map((check) => check.name),
      optionalFailed: look.optionalFailed,
    });
  }

  let dir;
  try {
    dir = logsDir(root, sha);
  } catch (e) {
    return earlyResult(w.started, cfg, root, { verdict: 'ERROR', pr: change.number, sha, message: `cannot write under .cikit: ${reasonOf(e)}` });
  }
  if (verdict === 'RED') Object.assign(result, await describeFailures(look.cls.failed, { root, cfg, provider, change, dir }));

  try {
    remember(root, result, look);
  } catch (e) {
    result.notes.push(`could not record the verdict in the state: ${reasonOf(e)}`);
  }
  result.elapsedMs = Date.now() - w.started;
  result.text = renderWait(result, cfg, root);
  try {
    writeFileAtomic(path.join(dir, 'summary.txt'), `${result.text}\n`);
  } catch {
    // The text is printed all the same.
  }
  return result;
}

/**
 * Wait for the CI of a change request. Arguments: root (the work tree), cfg, provider, number (the change request; the
 * one of the branch when left out), timeoutMs (default: wait.timeout_minutes), failFast (default: checks.fail_fast),
 * scope ('auto', 'required' or 'all'; default: checks.required_only), kind (what the lock calls this wait), progress
 * (print progress lines on standard error), pause(ms) (for tests: the pause between looks for a push to show and between
 * tries for the lock; the sleeps between polls are real).
 *
 * Returns the result: verdict, message, pr, sha, url, scope, counts, failures, moreFailed, pendingNames, cancelledNames,
 * optionalFailed, elapsedMs, notes, and `text`, the answer for an agent (see renderWait). It never throws for what a
 * provider does: a provider that throws, rejects or answers nonsense gives ERROR with its message.
 */
export async function waitCI({ root, cfg, provider, number, timeoutMs, failFast, scope, kind = 'wait', progress = true, pause = sleep }) {
  const started = Date.now();
  const clocks = clocksOf(cfg);
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : clocks.limitMs;
  const early = (fields) => earlyResult(started, cfg, root, fields);

  const found = await lookUpChange(provider, root, number);
  if (!found.change) return early(noChange(found.error));
  if (!hasHead(found.change)) return early({ verdict: 'ERROR', pr: found.change.number, message: 'cannot read the pull request: the provider gave a change with no head commit' });
  const change = await awaitPushedHead({ root, provider, change: found.change, pollMs: clocks.pollMs, pause });
  const sha = change.headSha;

  // A signal that ends the process (the terminal, a closed terminal, a kill) must not leave the lock behind, so the handlers are
  // in place before the lock is written. Until this process holds it they release nothing: clearLock removes only its own lock.
  const leaveOn = (signal, code) => {
    const leave = () => {
      clearLock(root);
      process.exit(code);
    };
    process.once(signal, leave);
    return () => process.removeListener(signal, leave);
  };
  const stopListening = [leaveOn('SIGINT', 130), leaveOn('SIGHUP', 129), leaveOn('SIGTERM', 143)];
  try {
    const lock = await takeLock({ root, sha, change, kind, limitMs, pause });
    if (lock.held) return early({ verdict: 'ALREADY_WAITING', pr: change.number, sha, message: otherWaiter(lock.held) });
    if (lock.problem) return early({ verdict: 'ERROR', pr: change.number, sha, message: lock.problem });

    const lastPush = loadState(root).pushes.findLast((push) => push.sha === sha);
    const w = {
      root,
      cfg,
      provider,
      change,
      sha,
      started,
      deadline: started + limitMs,
      clocks,
      failFast: failFast ?? cfg?.checks?.fail_fast !== false,
      scope,
      progress,
      pushedAt: Date.parse(lastPush?.at) || 0,
    };
    const ending = await watchChecks(w);
    if (ending.verdict === 'ERROR' || ending.verdict === 'HEAD_MOVED') {
      return early({ verdict: ending.verdict, pr: ending.change.number, sha, message: ending.message });
    }
    // The loop took its last picture some time ago: a head that moved since then makes that picture the old commit's.
    const last = await lookUpChange(provider, root, ending.change.number);
    if (last.change && hasHead(last.change) && last.change.headSha !== sha) {
      return early({ verdict: 'HEAD_MOVED', pr: ending.change.number, sha, message: movedMessage(last.change.headSha) });
    }
    return await concludeWith(w, ending);
  } finally {
    for (const stop of stopListening) stop();
    clearLock(root);
  }
}

// ======================================================================================== the text

/** Up to `limit` names, each one line, joined; the rest are counted. */
function nameList(names, limit) {
  const shown = names.slice(0, limit).map((name) => oneLine(name, NAME_WIDTH)).join(', ');
  return names.length > limit ? `${shown} (and ${names.length - limit} more)` : shown;
}

/** The first line: the verdict and what is known of the change, the commit, the time and the checks. */
function headerOf(r) {
  const parts = [`CI_VERDICT=${r.verdict}`];
  if (r.pr !== null && r.pr !== undefined) parts.push(`pr=#${oneLine(r.pr, 20)}`);
  if (r.sha) parts.push(`sha=${tag(r.sha)}`);
  parts.push(`waited=${fmtDuration(r.elapsedMs)}`);
  const c = r.counts;
  if (c) {
    const more = `${c.cancelled ? `, ${c.cancelled} cancelled` : ''}${c.skipped ? `, ${c.skipped} skipped` : ''}`;
    parts.push(`checks: ${c.failed} failed, ${c.pending} pending, ${c.passed} passed${more} (${r.scope === 'required' ? 'required checks only' : 'all checks'})`);
  }
  return parts.join(' ');
}

/** The lines of one failure. What others wrote (the log, annotations, a description, a link) stands inside a fence. */
function failureLines(f, position, total, root) {
  const lines = [`FAILED ${position}/${total}: ${oneLine(f.name, NAME_WIDTH + 40)} [${oneLine(f.kind, 40)}] sig=${oneLine(f.signature, 40)}`];
  if (f.logFile) lines.push(`  full log: ${oneLine(rel(root, f.logFile), 300)}`);
  const others = [];
  if (!f.logFile && f.link) others.push(`link: ${f.link}`);
  if (f.failedTasks.length > 0) others.push(`nx failed tasks: ${f.failedTasks.slice(0, TASKS_SHOWN).join(', ')}`);
  others.push(...f.annotations, ...f.excerpt, ...f.notes.map((note) => `note: ${note}`));
  lines.push(...fenced(others, `check ${oneLine(f.name, 60)} (${oneLine(f.kind, 30)})`, { indent: '  ' }));
  return lines;
}

/**
 * The text of a result, for an agent: the first line (see headerOf), the message, then by verdict what is known, as plain
 * lines that begin with a fixed word. It holds at most `digest.max_chars` characters (3600 by default), cut on a
 * line, with a fence that the cut falls in closed. Every value that others wrote is made one line, so none can add a
 * line or begin one with a key of cikit.
 */
export function renderWait(r, cfg, root) {
  const lines = [headerOf(r)];
  if (r.message) lines.push(oneLine(r.message, 400));
  for (const note of r.notes ?? []) lines.push(`note: ${oneLine(note, 400)}`);

  if (r.verdict === 'RED') {
    const total = r.failures.length + r.moreFailed.length;
    r.failures.forEach((failure, i) => lines.push(...failureLines(failure, i + 1, total, root)));
    if (r.moreFailed.length > 0) lines.push(`ALSO FAILED (not expanded): ${nameList(r.moreFailed, NAMES_PER_LINE)}`);
    if (r.pendingNames.length > 0) lines.push(`STILL RUNNING (stopped at first failure): ${nameList(r.pendingNames, NAMES_PER_LINE)}`);
  }
  if (r.verdict === 'CANCELLED') lines.push(`cancelled: ${nameList(r.cancelledNames, NAMES_PER_LINE)}. Usually superseded or stopped by hand: run \`cikit rerun\` once.`);
  if (r.verdict === 'TIMEOUT' && r.pendingNames.length > 0) lines.push(`still pending: ${nameList(r.pendingNames, NAMES_PER_LINE)}`);
  if (r.optionalFailed.length > 0) lines.push(`optional checks failing (not gating, do not chase): ${nameList(r.optionalFailed, 8)}`);

  const max = wholeNumber(cfg?.digest?.max_chars, DEFAULT_MAX_CHARS);
  const where = r.sha ? `.cikit/logs/${short(r.sha).replace(/[^A-Za-z0-9]/g, '_')}/` : '.cikit/logs/'; // the folder logsDir makes
  return capLines(lines, max, `… (cut at ${max} characters; the full logs are in ${where})`).join('\n');
}
