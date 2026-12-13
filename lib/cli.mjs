// The command line: routing and exit codes.
// A command handler takes its arguments and returns an exit code (or a promise of one).
// Exit codes: whatever the handler returns, 2 for a UsageError, 70 for anything unexpected.

import path from 'node:path';
import { loadConfig } from './config.mjs';
import { digestFile } from './digest.mjs';
import { doctor } from './doctor.mjs';
import { guardCommand, guardEdit } from './guard.mjs';
import { runHook } from './hook.mjs';
import { loopSettings, runLoop } from './loop.mjs';
import { decide, escalate, escalationLine, exitCodeOf, markDone, renderDecision, start, stop } from './next.mjs';
import { loadProvider } from './provider.mjs';
import { isActive, loadState, statePath } from './state.mjs';
import { guardedPush, lookUpChange, renderSync, rerun, syncApply, syncStatus, syncStrategy } from './sync.mjs';
import { fenced } from './text.mjs';
import { ackReviews, listThreads, renderThreads, replyThread, resolveThread, threadIdProblem, threadReaderOf } from './threads.mjs';
import { UsageError, VERSION, isPlainObject, oneLine, out, parseArgs, parseDuration, readStdin, rel, repoRoot, runnerWaits, short } from './util.mjs';
import { RUNNER_TEXT, RUNNER_VERDICT, waitCI } from './wait.mjs';

const HELP = `cikit ${VERSION} - wait for a change request's CI without running a model, then say what to do next.

Loop
  cikit start [--pr N] [--max N]     arm the loop for this branch and turn the guards on
  cikit next [--json] [--exit-code]  one snapshot of the change request: print the next decision
  cikit wait [--timeout 120m] [--scope auto|required|all] [--no-fail-fast] [--quiet] [--json] [--no-next] [--exit-code]
                                     block until CI is final, then print the verdict, a digest and the decision
  cikit escalate "<reason>"          stop the loop and write .cikit/ESCALATE.md for a person
  cikit stop                         disarm the loop and turn the guards off; the state stays
  cikit loop --agent claude|opencode|omp | --agent-cmd '...' [--agent-args=...] [--max-turns 12] [--fresh] [--resume] [--pr N] [--max N]
                                     unattended driver: waits here, runs the agent once per decision (the task is in $CIKIT_PROMPT);
                                     an escalated loop starts again only with --resume

Pieces
  cikit digest <log> [--name X] [--lines N] [--json]
                                     boil a log down to its error lines and a failure signature
  cikit threads [--all] [--json]     review threads waiting on you
  cikit threads reply <threadId> "<text>" | resolve <threadId> [--force] | ack <reviewId...>
  cikit sync [--apply]               report whether the branch needs its base; --apply brings it in
  cikit push [--now] [--allow-protected] [--allow-weakening]
                                     guarded push: no overwriting of commits that someone else pushed
  cikit rerun                        rerun failed or cancelled checks, once per failure signature

Plumbing
  cikit state [--json]               show the loop state of this branch
  cikit guard                        read one request as JSON on standard input, print allow, ask or deny
  cikit hook pretooluse|stop|autowatch
                                     adapters for coding agents that call hooks (hook JSON on standard input)
  cikit doctor                       check the tools, the repository, the provider and the settings
  cikit version                      print the version
  cikit help                         print this text

Settings: built-in defaults, then ~/.config/cikit/config.json, then <repo>/.cikitrc.json, then CIKIT_* environment variables.
Runner mode: with CIKIT_RUNNER_WAITS=1 a runner waits for CI, so cikit wait answers CI_VERDICT=RUNNER_WAITS at once (exit 3 with --exit-code).
Provider calls: each may take 300 seconds, then it counts as failed (CIKIT_PROVIDER_TIMEOUT_SECONDS changes that; cikit doctor waits 30).
Exit codes: 0 whatever CI says (--exit-code changes that), 2 for a usage error, 70 for an unexpected error.
  cikit wait --exit-code: 0 green, 1 red, 2 escalate or escalated, 3 anything else (a decision to escalate wins over the verdict; a green whose decision is FIX is 1, and one whose decision is WAIT, RERUN, NO_CHECKS or ERROR is 3)
  cikit next --exit-code: 0 done, 2 escalate or escalated, 3 wait, 1 anything else (there is something to do, or the pull request was closed without a merge)`;

// ================================================================ what the commands share

/** The top folder of the work tree, or a usage error outside a repository. */
function needRoot() {
  const root = repoRoot();
  if (!root) throw new UsageError('not inside a git repository');
  return root;
}

/** The change request number of `--pr N`, or undefined when the flag is absent. */
function changeNumber(flags) {
  if (flags.pr === undefined) return undefined;
  if (typeof flags.pr !== 'string' || !/^[1-9]\d*$/.test(flags.pr)) {
    throw new UsageError(`--pr takes the number of the pull request, not "${flags.pr === true ? '' : flags.pr}"`);
  }
  return Number(flags.pr);
}

/** The number of `--max N`, or undefined when the flag is absent. */
function maxResults(flags) {
  if (flags.max === undefined) return undefined;
  if (typeof flags.max !== 'string' || !/^[1-9]\d*$/.test(flags.max)) {
    throw new UsageError(`--max takes a whole number above 0, not "${flags.max === true ? '' : flags.max}"`);
  }
  return Number(flags.max);
}

/**
 * The change request that `sync`, `rerun` and `threads` work on (`--pr N`, else the one of this branch): {change}, or {failed}
 * with the reason as one line when the provider failed (the command prints it as its FAILED result and exits 0, as `next`,
 * `wait` and `push` do). No change request at all is a usage error: there is nothing to work on.
 */
async function needChange(provider, root, number) {
  const found = await lookUpChange(provider, root, number);
  if (found.change) return { change: found.change };
  const { kind, message } = found.error;
  if (kind === 'no_change') throw new UsageError('no pull request found for this branch (open one first, or name it with --pr N)');
  return { failed: `cannot read the pull request: ${message}` };
}

/** The decision for the change request, with the review threads of the provider (a provider that cannot list them gives no THREADS). */
const decideNow = (args) => decide({ ...args, readThreads: threadReaderOf(args.provider) });

// ===================================================================== the loop commands

async function cmdNext(argv) {
  const { flags } = parseArgs(argv, { bool: ['json', 'exit_code'] });
  const number = changeNumber(flags);
  const root = needRoot();
  const cfg = loadConfig(root);
  const provider = await loadProvider(cfg, root);
  const d = await decideNow({ root, cfg, provider, number });
  if (d.next === 'DONE') markDone({ root, d });
  if (flags.json) {
    const { change } = d;
    out(JSON.stringify({ next: d.next, reason: d.reason, pr: change ? change.number : null, sha: change ? change.headSha : null, local: d.local, threads: d.threads, mergeState: change ? change.mergeState : null }, null, 2));
  } else out(renderDecision(d));
  return flags.exit_code ? exitCodeOf(d) : 0;
}

async function cmdStart(argv) {
  const { flags } = parseArgs(argv);
  const number = changeNumber(flags);
  const max = maxResults(flags);
  const root = needRoot();
  const cfg = loadConfig(root);
  const provider = await loadProvider(cfg, root); // before anything is armed: a provider that cannot be chosen leaves no half-armed loop
  const st = await start({ root, cfg, provider, number, max });
  out(`cikit: loop armed for branch ${st.branch}${st.pr ? ` (PR #${st.pr})` : ''}; up to ${st.max_iterations} red results before escalation; guards on.`);
  out(renderDecision(await decideNow({ root, cfg, provider, number })));
  return 0;
}

function cmdStop() {
  const st = stop({ root: needRoot() });
  out(`cikit: loop disarmed for ${st.branch}; guards off.`);
  return 0;
}

async function cmdEscalate(argv) {
  // The reason is the arguments, else standard input; a terminal is never waited on.
  const reason = argv.join(' ').trim() || (process.stdin.isTTY ? '' : readStdin().trim());
  if (!reason) throw new UsageError('usage: cikit escalate "<what fails, what you tried, what you need>"');
  const root = needRoot();
  const cfg = loadConfig(root);
  let provider = null;
  try {
    provider = await loadProvider(cfg, root);
  } catch {
    // Stopping the loop must not depend on a provider that cannot be chosen; the file just names no change request then.
  }
  await escalate({ root, provider, reason });
  out(`CIKIT_NEXT=ESCALATED\nreason: ${escalationLine(reason)}\nWritten to .cikit/ESCALATE.md. Stop here and report to the human.`);
  return 0;
}

function cmdState(argv) {
  const { flags } = parseArgs(argv, { bool: ['json'] });
  const root = needRoot();
  const st = loadState(root);
  if (flags.json) {
    out(JSON.stringify(st, null, 2));
    return 0;
  }
  // The state file may hold anything (checks and reasons come from outside), so each value is made one line.
  out(`branch=${oneLine(st.branch)} pr=${oneLine(st.pr ?? 'none')} guards=${isActive(st) ? 'on' : 'off'} file=${rel(root, statePath(root, st.branch))}`);
  const ending = `${st.escalated ? ` ESCALATED: ${oneLine(st.escalated.reason, 300)}` : ''}${st.done ? ` DONE: ${oneLine(st.done.reason, 300)}` : ''}`;
  out(`last_pushed=${st.last_pushed_sha ? oneLine(short(st.last_pushed_sha), 12) : 'none'} pushes=${st.pushes.length} timeouts=${oneLine(st.timeouts || 0, 12)}${ending}`);
  for (const entry of st.history) {
    const failed = Array.isArray(entry.failed) && entry.failed.length ? ` ${entry.failed.map((name) => oneLine(name, 80)).join(', ')}` : '';
    const signatures = Array.isArray(entry.signatures) && entry.signatures.length ? ` sig=${entry.signatures.map((signature) => oneLine(signature, 40)).join(',')}` : '';
    out(`  ${oneLine(short(entry.sha), 12)} ${oneLine(entry.verdict, 20)}${failed}${signatures}`);
  }
  return 0;
}

// ============================================================================================== loop

async function cmdLoop(argv) {
  const { flags } = parseArgs(argv, { bool: ['fresh', 'resume'] });
  const number = changeNumber(flags);
  const max = maxResults(flags);
  loopSettings(flags); // a flag that is wrong is a usage error before the repository, the provider or the loop is touched
  const root = needRoot();
  const cfg = loadConfig(root);
  const provider = await loadProvider(cfg, root);
  return runLoop({ root, cfg, provider, flags, number, max });
}

// ============================================================================================== wait

/** The scope of `--scope`, or undefined when the flag is absent; a usage error for anything but the three. */
function waitScope(flags) {
  if (flags.scope === undefined) return undefined;
  if (['auto', 'required', 'all'].includes(flags.scope)) return flags.scope;
  throw new UsageError(`--scope takes auto, required or all, not "${flags.scope === true ? '' : oneLine(flags.scope, 40)}"`);
}

/** The wait time of `--timeout` in milliseconds, or undefined when the flag is absent; a usage error for a time that is not above 0. */
function waitTimeout(flags) {
  if (flags.timeout === undefined) return undefined;
  const ms = typeof flags.timeout === 'string' ? parseDuration(flags.timeout, undefined) : undefined;
  if (ms === undefined || !(ms > 0)) {
    throw new UsageError(`--timeout takes a time above 0 such as 90m, 2h, 45s or 250ms (a bare number is minutes), not "${flags.timeout === true ? '' : oneLine(flags.timeout, 40)}"`);
  }
  return ms;
}

/** Decisions that say a green verdict is not final yet: CI is still moving, was cancelled, is gone or could not be read. */
const NOT_GREEN_YET = new Set(['WAIT', 'RERUN', 'NO_CHECKS', 'ERROR']);

/**
 * The exit code of `cikit wait --exit-code`: 2 when the decision after the wait is ESCALATE or ESCALATED (a person must
 * step in, as for `cikit next --exit-code`), else 0 for green, 1 for red and 3 for anything else. A green verdict whose
 * decision found a check that failed meanwhile is 1, and one whose decision is WAIT, RERUN, NO_CHECKS or ERROR is 3: a late
 * check, or a host that still showed the old head, can turn up between the verdict and the decision. Without a decision
 * (--no-next, or a verdict that takes none) the decision does not count.
 */
function waitExitCode(verdict, decision) {
  if (decision?.next === 'ESCALATE' || decision?.next === 'ESCALATED') return 2;
  if (verdict === 'GREEN') {
    if (decision?.next === 'FIX') return 1;
    return NOT_GREEN_YET.has(decision?.next) ? 3 : 0;
  }
  return verdict === 'RED' ? 1 : 3;
}

/** The answer of a wait in runner mode: a runner waits for CI, so nothing is read and nothing is locked. */
function runnerWait(flags) {
  if (flags.json) out(JSON.stringify({ verdict: RUNNER_VERDICT, message: RUNNER_TEXT }, null, 2));
  else out(`CI_VERDICT=${RUNNER_VERDICT}\n${RUNNER_TEXT}`);
  return flags.exit_code ? 3 : 0;
}

/** The decision that follows a wait, or null when this verdict takes none (or --no-next is given). */
async function decisionAfterWait({ result, flags, root, cfg, provider, number }) {
  if (flags.no_next || ['NO_PR', 'HEAD_MOVED', 'ALREADY_WAITING'].includes(result.verdict)) return null;
  const decision = await decideNow({ root, cfg, provider, number, afterWait: true });
  if (decision.next === 'DONE') markDone({ root, d: decision });
  return decision;
}

async function cmdWait(argv) {
  const { flags } = parseArgs(argv, { bool: ['fail_fast', 'json', 'exit_code', 'no_next', 'quiet'] });
  const number = changeNumber(flags);
  const scope = waitScope(flags);
  const timeoutMs = waitTimeout(flags);
  if (runnerWaits()) return runnerWait(flags);

  const root = needRoot();
  const cfg = loadConfig(root);
  const provider = await loadProvider(cfg, root);
  const result = await waitCI({ root, cfg, provider, number, timeoutMs, failFast: flags.fail_fast, scope, progress: !flags.quiet });
  const decision = await decisionAfterWait({ result, flags, root, cfg, provider, number });

  if (flags.json) {
    const { text, ...rest } = result;
    out(JSON.stringify({ ...rest, decision: decision ? { next: decision.next, reason: decision.reason } : null }, null, 2));
  } else {
    out(result.text);
    if (result.verdict === 'ALREADY_WAITING') out('End your turn; that waiter will report.');
    else if (result.verdict === 'HEAD_MOVED') out('DO: run `cikit wait` again for the new head.');
    else if (decision) {
      out('---');
      out(renderDecision(decision));
    }
  }
  return flags.exit_code ? waitExitCode(result.verdict, decision) : 0;
}

// ================================================================ the branch and its remote

async function cmdSync(argv) {
  const { flags } = parseArgs(argv, { bool: ['apply'] });
  const number = changeNumber(flags);
  const root = needRoot();
  const cfg = loadConfig(root);
  syncStrategy(cfg); // a strategy that is neither merge nor rebase is refused, for the report as well
  const provider = await loadProvider(cfg, root);
  const { change, failed } = await needChange(provider, root, number);
  if (failed) out(`SYNC_RESULT=FAILED\n  ${failed}`);
  else out(flags.apply ? syncApply({ root, cfg, change }).text : renderSync(syncStatus({ root, cfg, change }), change));
  return 0;
}

async function cmdPush(argv) {
  const { flags } = parseArgs(argv, { bool: ['now', 'allow_protected', 'allow_weakening'] });
  const number = changeNumber(flags);
  const root = needRoot();
  const cfg = loadConfig(root);
  // A push is git's work; a provider that cannot be chosen only means nobody can say whether CI still runs. It goes on, with a note.
  let provider = null;
  let providerProblem = null;
  try {
    provider = await loadProvider(cfg, root);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    providerProblem = oneLine(e.message);
  }
  out((await guardedPush({ root, cfg, provider, providerProblem, number, flags })).text);
  return 0;
}

async function cmdRerun(argv) {
  const { flags } = parseArgs(argv);
  const number = changeNumber(flags);
  const root = needRoot();
  const cfg = loadConfig(root);
  const provider = await loadProvider(cfg, root);
  const { change, failed } = await needChange(provider, root, number);
  out(failed ? `RERUN_RESULT=FAILED\n  ${failed}` : (await rerun({ root, cfg, provider, change })).text);
  return 0;
}

// ================================================================================ review threads

const REPLY_USAGE = 'usage: cikit threads reply <threadId> "<text>"   (or pipe the text on standard input)';
const RESOLVE_USAGE = 'usage: cikit threads resolve <threadId> [--force]';
const ACK_USAGE = 'usage: cikit threads ack <reviewId> [<reviewId> ...]';

/** The id as given on the command line (`usage` is said when there is none), or a usage error: it is checked before anything is asked of the provider. */
function needThreadId(id, usage, kind = 'thread id') {
  if (id === undefined) throw new UsageError(usage);
  const problem = threadIdProblem(id, kind);
  if (problem) throw new UsageError(problem);
  return id;
}

/** The text of a reply: the words after the id, else standard input (a terminal is never waited on). */
function replyText(words) {
  const given = words.join(' ').trim();
  const text = given === '' || given === '-' ? (process.stdin.isTTY ? '' : readStdin().trim()) : given;
  if (text === '') throw new UsageError(REPLY_USAGE);
  return text;
}

/** What `threads`, `reply` and `resolve` work with: the folder, the settings, the provider and the change request (or why it could not be read, see needChange). */
async function threadsTarget(number) {
  const root = needRoot();
  const cfg = loadConfig(root);
  const provider = await loadProvider(cfg, root);
  return { root, cfg, provider, ...(await needChange(provider, root, number)) };
}

/** The answer of `cikit threads` when the threads cannot be read: the line the decision block shows for it, or the JSON of the failure. */
const threadsUnread = (error, json) => (json ? JSON.stringify({ ok: false, error: oneLine(error, 400) }, null, 2) : `THREADS: could not be read (${oneLine(error, 400)})`);

async function cmdThreads(argv) {
  const { flags, pos } = parseArgs(argv, { bool: ['all', 'json', 'force'] });
  const [sub = 'list', ...rest] = pos;
  const number = changeNumber(flags);

  if (sub === 'list') {
    const root = needRoot();
    const cfg = loadConfig(root);
    const provider = await loadProvider(cfg, root);
    if (!threadReaderOf(provider)) throw new UsageError('this provider cannot list review threads');
    const { change, failed } = await needChange(provider, root, number);
    const res = failed ? { ok: false, error: failed } : await listThreads({ root, cfg, provider, change, st: loadState(root) });
    if (!res.ok) out(threadsUnread(res.error, flags.json));
    else out(flags.json ? JSON.stringify(res, null, 2) : renderThreads(res, cfg, change, { all: flags.all === true }));
    return 0;
  }
  if (sub === 'reply') {
    const threadId = needThreadId(rest[0], REPLY_USAGE);
    const body = replyText(rest.slice(1));
    const { root, provider, change, failed } = await threadsTarget(number);
    const done = failed ? { ok: false, error: failed } : await replyThread({ root, provider, change, threadId, body });
    out(done.ok ? `THREAD_REPLY=OK${done.url ? ` ${done.url}` : ''}` : `THREAD_REPLY=FAILED ${oneLine(done.error, 400)}`);
    return 0;
  }
  if (sub === 'resolve') {
    const threadId = needThreadId(rest[0], RESOLVE_USAGE);
    const { root, cfg, provider, change, failed } = await threadsTarget(number);
    const done = failed ? { ok: false, error: failed } : await resolveThread({ root, cfg, provider, change, threadId, force: flags.force === true });
    out(done.ok ? `THREAD_RESOLVE=OK ${threadId}` : `THREAD_RESOLVE=${done.refused ? 'REFUSED' : 'FAILED'} ${oneLine(done.error, 400)}`);
    return 0;
  }
  if (sub === 'ack') {
    if (rest.length === 0) throw new UsageError(ACK_USAGE);
    for (const id of rest) needThreadId(id, ACK_USAGE, 'review id');
    ackReviews({ root: needRoot(), ids: rest });
    out(`REVIEW_ACK=OK ${rest.join(' ')}`);
    return 0;
  }
  throw new UsageError(`unknown subcommand of threads: ${JSON.stringify(oneLine(sub, 40))}`);
}

// ===================================================================== the guards for any agent

const GUARD_USAGE = 'usage: send the request as JSON on standard input ({"kind":"command","command":"<command>"} or {"kind":"edit","file":"<path>","old":"<text>","new":"<text>"}, plus "cwd" for another folder), or use the short forms `cikit guard command <words>` and `cikit guard path <file>`';

/** The text of an optional field of a request: the text itself, or undefined when it is anything else. */
const optionalText = (value) => (typeof value === 'string' ? value : undefined);

/** The request of `cikit guard`: the short forms on the command line (every word after `command` is the command, so its own options stay in it), else the JSON on standard input. */
function guardRequest(argv) {
  if (argv[0] === 'command') {
    const command = argv.slice(1).join(' ');
    if (command.trim() === '') throw new UsageError(`cikit guard: no command given. ${GUARD_USAGE}`);
    return { kind: 'command', command };
  }
  if (argv[0] === 'path') {
    if (typeof argv[1] !== 'string' || argv[1] === '') throw new UsageError(`cikit guard: no file given. ${GUARD_USAGE}`);
    return { kind: 'edit', file: argv[1] };
  }
  let request;
  try {
    request = JSON.parse(process.stdin.isTTY ? '' : readStdin());
  } catch {
    throw new UsageError(`cikit guard: standard input holds no JSON. ${GUARD_USAGE}`);
  }
  if (!isPlainObject(request)) throw new UsageError(`cikit guard: the request must be a JSON object. ${GUARD_USAGE}`);
  if (request.kind === 'command' && typeof request.command !== 'string') throw new UsageError(`cikit guard: "command" must be text. ${GUARD_USAGE}`);
  if (request.kind === 'edit' && (typeof request.file !== 'string' || request.file === '')) throw new UsageError(`cikit guard: "file" must be the name of a file. ${GUARD_USAGE}`);
  if (request.kind !== 'command' && request.kind !== 'edit') throw new UsageError(`cikit guard: "kind" must be "command" or "edit". ${GUARD_USAGE}`);
  return request;
}

async function cmdGuard(argv) {
  const request = guardRequest(argv);
  const cwd = typeof request.cwd === 'string' && request.cwd !== '' ? request.cwd : process.cwd();
  const found = request.kind === 'command' ? await guardCommand(request.command, cwd) : guardEdit({ file: request.file, oldText: optionalText(request.old), newText: optionalText(request.new), cwd });
  out(JSON.stringify(found ?? { decision: 'allow' }));
  return 0;
}

/** `cikit hook <event>`: the Claude Code adapter. It cannot fail the session around it: an error of any kind is no opinion (lib/hook.mjs says how). */
async function cmdHook(argv) {
  let payload = '';
  try {
    payload = process.stdin.isTTY ? '' : readStdin();
  } catch {
    // No input is no payload.
  }
  const done = await runHook(argv[0], payload);
  if (done.stdout) process.stdout.write(done.stdout);
  if (done.stderr) process.stderr.write(done.stderr);
  return done.code;
}

// ========================================================================== a log, and the setup

const DIGEST_USAGE = 'usage: cikit digest <log> [--name <check name>] [--lines N] [--json]';
/** The most failed tasks the first lines name; the rest are counted. */
const TASKS_NAMED = 12;

/** The number of `--lines N`, or undefined when the flag is absent; a usage error for anything but a whole number above 0. */
function digestLines(flags) {
  if (flags.lines === undefined) return undefined;
  if (typeof flags.lines !== 'string' || !/^[1-9]\d*$/.test(flags.lines)) {
    throw new UsageError(`--lines takes a whole number above 0, not "${flags.lines === true ? '' : oneLine(flags.lines, 40)}"`);
  }
  return Number(flags.lines);
}

/** The name that goes into the signature: `--name`, else the name of the log file. */
function digestName(flags, file) {
  if (flags.name === undefined) return path.basename(file);
  if (typeof flags.name !== 'string' || flags.name.trim() === '') throw new UsageError(`--name takes the name of the check the log belongs to. ${DIGEST_USAGE}`);
  return flags.name;
}

/**
 * `cikit digest <log>`: the log boiled down to a failure signature, the failed tasks and the lines that show the error.
 * A log is text that others wrote, so the excerpt stands inside a fence, and the names that come out of it are one line each.
 */
function cmdDigest(argv) {
  const { flags, pos } = parseArgs(argv, { bool: ['json'] });
  if (pos.length === 0) throw new UsageError(DIGEST_USAGE);
  if (pos.length > 1) throw new UsageError(`cikit digest reads one log, not ${pos.length}. ${DIGEST_USAGE}`);
  const [file] = pos;
  const lines = digestLines(flags);
  const name = digestName(flags, file);
  const { digest } = loadConfig(repoRoot()); // a log can be digested anywhere; inside a repository its settings apply
  const d = digestFile(file, { name, maxLines: lines ?? digest.max_lines_per_failure, extraPatterns: digest.extra_patterns });
  if (flags.json) {
    out(JSON.stringify(d, null, 2));
    return 0;
  }
  out(`DIGEST ${oneLine(file, 300)} sig=${d.signature} error_lines=${d.errorCount} of ${d.totalLines}`);
  if (d.failedTasks.length > 0) {
    const named = d.failedTasks.slice(0, TASKS_NAMED).map((task) => oneLine(task, 120));
    const more = d.failedTasks.length - named.length;
    out(`nx failed tasks: ${named.join(', ')}${more > 0 ? ` (and ${more} more)` : ''}`);
  }
  for (const line of fenced(d.excerpt, `log ${oneLine(path.basename(file), 60)}`)) out(line);
  return 0;
}

async function cmdDoctor(argv) {
  if (argv.length > 0) throw new UsageError(`doctor takes no arguments, not "${oneLine(argv[0], 40)}". Try: cikit help`);
  await doctor({ emit: out });
  return 0;
}

/** Every command of the tool. */
export const commands = {
  wait: cmdWait,
  next: cmdNext,
  start: cmdStart,
  stop: cmdStop,
  escalate: cmdEscalate,
  loop: cmdLoop,
  threads: cmdThreads,
  sync: cmdSync,
  push: cmdPush,
  rerun: cmdRerun,
  digest: cmdDigest,
  state: cmdState,
  guard: cmdGuard,
  hook: cmdHook,
  doctor: cmdDoctor,
  version() {
    out(VERSION);
    return 0;
  },
  help() {
    out(HELP);
    return 0;
  },
};

// Spellings that mean a command. No argument at all means help.
const ALIASES = { '--help': 'help', '-h': 'help', '--version': 'version', '-v': 'version' };

/**
 * Run the command named by argv[0] and give its exit code.
 * `table` is for tests: it replaces the command table.
 */
export async function main(argv, table = commands) {
  const [given, ...rest] = argv;
  const name = given === undefined ? 'help' : Object.hasOwn(ALIASES, given) ? ALIASES[given] : given;
  try {
    // hasOwn, here and above: "constructor" and "toString" are not commands.
    if (!Object.hasOwn(table, name)) throw new UsageError(`unknown command "${given}". Try: cikit help`);
    const code = await table[name](rest);
    return typeof code === 'number' ? code : 0;
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`cikit: ${e.message}\n`);
      return 2;
    }
    process.stderr.write(`cikit: unexpected error: ${(e && e.stack) || e}\n`);
    return 70;
  }
}
