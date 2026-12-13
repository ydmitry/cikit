// `cikit loop`: the driver for an unattended run. The driver waits for CI itself, with no model running, and starts the
// agent (any command line that reads its task from the environment) for one turn at a time, with the decision and the
// failure digest as the task. It stops at DONE (exit 0), at an escalation, after two agent turns that changed nothing,
// when the turns are used up, or when CI cannot be watched (each exit 1). A turn that runs too long is cut short.
//
// The agent runs with CIKIT_RUNNER_WAITS=1, so `cikit wait` and the texts of the decisions tell it to end its turn
// where it would otherwise wait: the waiting is the driver's. The prompt travels in the environment (CIKIT_PROMPT) and is
// never part of a command line.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { decide, escalate, escalationLine, exitCodeOf, markDone, renderDecision, start } from './next.mjs';
import { clearLock, loadState } from './state.mjs';
import { threadReaderOf } from './threads.mjs';
import { UsageError, fmtDuration, git, oneLine, out, tag } from './util.mjs';
import { waitCI } from './wait.mjs';

// ============================================================================================== limits

const DEFAULT_MAX_TURNS = 12;
/** This many agent turns in a row that change nothing end the loop (the texts below say "two"). */
const NO_CHANGE_LIMIT = 2;
/** This many waits in a row that end without a decision for the agent (a head that keeps moving, say) end the loop. */
const WAITS_IN_A_ROW_LIMIT = 10;
/** What a loop that is stopped by a signal exits with, as `cikit wait` does. */
const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
/** How long what is being stopped has to end on SIGTERM before its group is killed, and how often the group is looked at meanwhile. */
const GROUP_GRACE_MS = 3000;
const GROUP_LOOK_MS = 50;
/** The turn limit when the settings give none that makes sense, and the longest time a timer can hold. */
const DEFAULT_TURN_MINUTES = 60;
const LONGEST_TIMER_MS = 2 ** 31 - 1;
/** The decisions that end the loop with exit 1 without an agent turn. */
const ENDS_THE_LOOP = new Set(['ESCALATED', 'NO_PR', 'NO_CHECKS', 'ERROR']);
/** What a shell exits with for a command it cannot find (127) or cannot run (126). */
const NOT_RUNNABLE = new Set([126, 127]);
/** The verdicts of a wait that end the loop with exit 1: there is nothing to decide from. */
const ENDS_THE_WAIT = new Set(['ERROR', 'NO_PR', 'ALREADY_WAITING']);

// ======================================================================================= the settings

/** The names of the built-in agent command lines. */
export const AGENTS = ['claude', 'opencode', 'omp'];

const unknownAgent = (name) => new UsageError(`unknown agent "${oneLine(name, 40)}" (choose ${AGENTS.join(', ')}, or give --agent-cmd)`);

/**
 * The command line of an agent program for one turn. The prompt is the environment variable CIKIT_PROMPT, quoted, so
 * the shell passes it as one word and reads nothing in it as code. The first turn starts a session; later turns go on
 * with it (CIKIT_SESSION). `args` stands among the options, so the prompt stays the last word where the program takes it so.
 */
export function presetCommand(agent, { first = true, args = '' } = {}) {
  const extra = args.trim() === '' ? '' : ` ${args.trim()}`;
  switch (agent) {
    case 'claude':
      return `claude -p "$CIKIT_PROMPT" ${first ? '--session-id' : '--resume'} "$CIKIT_SESSION"${extra}`;
    case 'opencode':
      return `opencode run${first ? '' : ' --continue'}${extra} "$CIKIT_PROMPT"`;
    case 'omp':
      return `omp -p --session-id "$CIKIT_SESSION"${extra} "$CIKIT_PROMPT"`;
    default:
      throw unknownAgent(agent);
  }
}

/** The text of a flag, undefined when it is not given. A flag with no text after it is a usage error that says `problem`. */
function textOf(flags, name, problem) {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new UsageError(problem);
  return value;
}

/** The text of an environment variable, or undefined when it is unset or blank. */
const fromEnv = (env, name) => (typeof env[name] === 'string' && env[name].trim() !== '' ? env[name] : undefined);

/**
 * What `cikit loop` was asked: {agent, command, args, maxTurns, fresh}. `command` is the command line of --agent-cmd
 * (or CIKIT_AGENT_CMD) and null for a built-in agent; `agent` is then "custom". A flag beats the environment, and
 * --agent-cmd beats --agent. Anything wrong is a UsageError, so that nothing is armed on a bad command line.
 */
export function loopSettings(flags = {}, env = process.env) {
  const named = textOf(flags, 'agent', `--agent takes ${AGENTS.join(', ')} (or give --agent-cmd)`);
  const given = textOf(flags, 'agent_cmd', '--agent-cmd takes the command line that runs the agent; it reads the task from "$CIKIT_PROMPT"');
  const extra = textOf(flags, 'agent_args', '--agent-args needs a value; join it with = when it starts with --, as in --agent-args="--model small"');
  if (named !== undefined && !AGENTS.includes(named)) throw unknownAgent(named);

  const command = given ?? (named === undefined ? (fromEnv(env, 'CIKIT_AGENT_CMD') ?? null) : null);
  if (command !== null && extra !== undefined) {
    throw new UsageError('--agent-args goes with --agent, not with a command line: put the arguments into the command (--agent-cmd "my-agent --model small")');
  }

  const limit = flags.max_turns;
  if (limit !== undefined && !(typeof limit === 'string' && /^[1-9]\d*$/.test(limit))) {
    throw new UsageError(`--max-turns takes a whole number above 0, not "${limit === true ? '' : oneLine(limit, 40)}"`);
  }
  return {
    agent: command === null ? (named ?? 'claude') : 'custom',
    command,
    args: command === null ? (extra ?? fromEnv(env, 'CIKIT_AGENT_ARGS') ?? '') : '',
    maxTurns: limit === undefined ? DEFAULT_MAX_TURNS : Number(limit),
    fresh: flags.fresh === true,
    resume: flags.resume === true,
  };
}

// ======================================================================================== the prompt

/** The block of a decision as the agent will see it: with the texts of a runner that waits for CI. */
function blockForAgent(d) {
  const before = process.env.CIKIT_RUNNER_WAITS;
  process.env.CIKIT_RUNNER_WAITS = '1';
  try {
    return renderDecision(d);
  } finally {
    if (before === undefined) delete process.env.CIKIT_RUNNER_WAITS;
    else process.env.CIKIT_RUNNER_WAITS = before;
  }
}

/**
 * The task of one agent turn: what to do about waiting, the failures of the red run, the decision, and what the step is.
 * The digest comes before the decision, since the decision may say "the digest is above". What others wrote (log excerpts,
 * annotations) is in the digest between fence lines already; the decision block makes every value one line.
 */
function buildPrompt(d, digest) {
  return [
    'This is one step of an unattended run of `cikit loop`. The driver does all the waiting for CI, so never wait, sleep, poll or call `cikit wait` yourself; do the work below and stop.',
    '',
    digest ? `Failures of the latest red run:\n${digest}` : 'No failure digest: CI is not red on the current commit.',
    '',
    `What cikit decided:\n${blockForAgent(d)}`,
    '',
    `Your step is the one the DO line gives for ${d.next}. Stop as soon as you have pushed, replied to the threads, asked for the rerun or escalated.`,
    '- Push once at most.',
    '- Green that comes from removing, skipping or weakening a test, a lint rule, a type check or the CI configuration is not a fix; do not do it.',
    '- With no way forward, run `cikit escalate "<what fails, what you tried, what you need>"` and stop; a guess helps nobody.',
  ].join('\n');
}

// ========================================================================================= one turn

/** Flush what was printed, so that the lines of the agent come after ours. */
const flushed = () => new Promise((resolve) => process.stdout.write('', resolve));

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** True while any process of the group `group` (the id of its leader) exists. */
function groupExists(group) {
  try {
    process.kill(-group, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function signalGroup(group, signal) {
  try {
    process.kill(-group, signal);
  } catch {
    // The group is gone.
  }
}

/**
 * Stop every process of the group whose leader has the id `group`: SIGTERM, then a look every 50 ms for up to 3 s, then SIGKILL
 * for what is left. It waits on timers, so the event loop goes on and the leader is reaped when it ends. Gives true when there
 * was a group to stop, false when it was gone already. Not for an id that may belong to a group that has ended long ago.
 */
async function stopGroup(group) {
  if (!Number.isInteger(group) || !groupExists(group)) return false;
  signalGroup(group, 'SIGTERM');
  for (let waited = 0; waited < GROUP_GRACE_MS && groupExists(group); waited += GROUP_LOOK_MS) await pause(GROUP_LOOK_MS);
  if (groupExists(group)) signalGroup(group, 'SIGKILL');
  return true;
}

/**
 * The time one agent turn may take, from the settings: {minutes, ms}. Anything but a number above 0 is the default of 60 minutes;
 * a time that no timer can hold is cut to the longest one, and `minutes` is then the whole minutes that do hold.
 */
export function turnLimit(cfg) {
  const given = cfg?.loop?.turn_timeout_minutes;
  const minutes = typeof given === 'number' && Number.isFinite(given) && given > 0 ? given : DEFAULT_TURN_MINUTES;
  const wanted = minutes * 60 * 1000;
  return wanted > LONGEST_TIMER_MS ? { minutes: Math.floor(LONGEST_TIMER_MS / 60000), ms: LONGEST_TIMER_MS } : { minutes, ms: wanted };
}

/**
 * Start the command line of an agent through `sh -c`, in a process group of its own so that it, and everything it starts, can be
 * stopped together: when a signal reaches the driver, and when the turn takes longer than `limit.ms`. Gives {code, signal, timedOut}
 * when it ends, or {error} when it cannot be started. The agent reads no input: nobody is at its keyboard.
 * The id of the group stays in `c.running.group` until the caller has stopped what is left of it.
 */
function spawnAgent(c, command, env, limit) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('sh', ['-c', command], { cwd: c.root, env, stdio: ['ignore', 'inherit', 'inherit'], detached: true });
    } catch (error) {
      resolve({ error });
      return;
    }
    c.running.group = Number.isInteger(child.pid) ? child.pid : null;
    if (c.running.group !== null) c.running.live.add(c.running.group);
    let timedOut = false;
    let stopping = Promise.resolve();
    const timer = setTimeout(() => {
      timedOut = true;
      stopping = stopGroup(c.running.group);
    }, limit.ms);
    child.once('error', (error) => {
      clearTimeout(timer);
      c.running.group = null;
      resolve({ error });
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      stopping.then(() => resolve({ code, signal, timedOut }));
    });
  });
}

/** Run the agent for turn number `turn`. */
async function runAgent(c, prompt, turn) {
  const { settings } = c;
  const first = turn === 1 || settings.fresh;
  const session = settings.fresh ? crypto.randomUUID() : c.session;
  const command = settings.command ?? presetCommand(settings.agent, { first, args: settings.args });
  const env = { ...process.env, CIKIT_RUNNER_WAITS: '1', CIKIT_PROMPT: prompt, CIKIT_SESSION: session, CIKIT_TURN: String(turn), CIKIT_FIRST: first ? '1' : '0' };
  await flushed();
  return spawnAgent(c, command, env, turnLimit(c.cfg));
}

/**
 * Stop what an agent left running after its turn, or what is running while the loop is interrupted. Gives true when there was
 * something. `c.running.stopping` is the stop that is under way, for a signal that comes while it is.
 */
function stopLeftovers(c) {
  const { group } = c.running;
  c.running.group = null;
  const stopping = stopGroup(group).finally(() => c.running.live.delete(group));
  c.running.stopping = Promise.all([c.running.stopping, stopping]);
  return stopping;
}

/**
 * What a turn changed, as one string: two turns that leave it as it was made no progress. It holds the decision, the head of
 * the change request and of the work tree, the last push, the review items waiting on the author, the reviews acknowledged and the reruns.
 * (A reply or a resolve shows as one item fewer waiting on the author.)
 */
function progressKey(root, d) {
  const { st } = d;
  const push = st.pushes.at(-1);
  const head = git(['rev-parse', 'HEAD'], { cwd: root }).stdout.trim();
  return JSON.stringify([d.next, d.change?.headSha ?? null, head, push?.sha ?? null, push?.at ?? null, d.threads?.actionable ?? null, st.reviews_seen.length, st.reruns]);
}

// ===================================================================== signals and the agent's group

/**
 * Until the returned function is called, a SIGINT, SIGHUP or SIGTERM stops the agent's group (if a turn is running), releases the
 * lock of the wait the driver may hold and ends the process with the code of the signal. A second signal while that goes on is the
 * wish to be done with it: the groups are killed and the process ends at once, with the code of the first.
 */
function stopOnSignals(c) {
  const listeners = Object.entries(SIGNAL_EXIT).map(([signal, code]) => {
    const listener = () => {
      if (c.ending !== null) {
        for (const group of c.running.live) signalGroup(group, 'SIGKILL');
        clearLock(c.root);
        process.exit(c.ending);
      }
      c.ending = code; // from now on nothing new is started: the agent's end, while its group is stopped, is no end of a turn
      const leave = () => {
        clearLock(c.root);
        process.exit(code);
      };
      Promise.all([stopLeftovers(c), c.running.stopping]).then(leave, leave);
    };
    process.on(signal, listener);
    return [signal, listener];
  });
  return () => listeners.forEach(([signal, listener]) => process.removeListener(signal, listener));
}

// ============================================================ from the change request to a decision

/** The decision now. `afterWait` says that a wait has just ended, so that the digest is on screen. */
const look = (c, afterWait = false) => decide({ root: c.root, cfg: c.cfg, provider: c.provider, number: c.number, afterWait, readThreads: c.readThreads });

/** The text of the digest of a red run, when it is the run of the head of the decision. */
const digestFor = (c, d) => (c.held && d.change?.headSha === c.held.sha ? c.held.text : null);

/** Does the driver wait before the decision can be acted on? For WAIT, and for a FIX that has no digest yet (the wait gives it, at once when CI is final). */
const needsWait = (c, d) => d.next === 'WAIT' || (d.next === 'FIX' && c.turns < c.settings.maxTurns && digestFor(c, d) === null);

/** Write the decision to the escalation file and say so. Gives the exit code. */
async function stopForHuman(c, reason, detail) {
  await escalate({ root: c.root, provider: c.provider, reason: detail });
  out(`CIKIT_NEXT=ESCALATED\nreason: ${reason}`);
  return 1;
}

/** One wait of the driver. Gives an exit code when the loop ends here, else null. */
async function waitOnce(c, d) {
  out(`\n[turn ${c.turns + 1}] waiting for CI on ${tag(d.change?.headSha)} (no model is running)`);
  const result = await waitCI({ root: c.root, cfg: c.cfg, provider: c.provider, number: c.number, kind: 'loop' });
  out(result.text);
  if (result.verdict === 'RED') c.held = { sha: result.sha, text: result.text };
  if (result.verdict === 'TIMEOUT') {
    const reason = `CI did not finish within ${fmtDuration(result.elapsedMs)} on ${tag(result.sha)}`;
    return stopForHuman(c, reason, `${reason}.`);
  }
  return ENDS_THE_WAIT.has(result.verdict) ? 1 : null;
}

/** Decide, and wait as long as the decision is to wait. Gives {d}, the decision to act on, or {code}, the exit code of a loop that ends in the wait. */
async function settle(c) {
  for (let waits = 0; ; waits += 1) {
    const d = c.carried ?? (await look(c));
    c.carried = null;
    if (c.ending !== null) return { code: c.ending };
    if (!needsWait(c, d)) return { d };
    if (waits >= WAITS_IN_A_ROW_LIMIT) {
      return { code: await stopForHuman(c, 'CI did not settle', `${waits} waits in a row ended without a result to act on (the head of the change keeps moving, or CI keeps restarting).`) };
    }
    const code = await waitOnce(c, d);
    if (code !== null) return { code };
    if (c.ending !== null) return { code: c.ending };
    c.carried = await look(c, true);
  }
}

// ============================================================================================ the loop

/** The line for an agent that ended in a way worth showing, or null for a plain exit 0. */
export function describeEnd(ended, turn, limit) {
  if (ended.timedOut) return `[turn ${turn}] the agent was stopped after ${limit.minutes} ${limit.minutes === 1 ? 'minute' : 'minutes'} (turn limit)`;
  if (ended.signal) return `[turn ${turn}] the agent was stopped by ${ended.signal}`;
  return ended.code === 0 ? null : `[turn ${turn}] the agent ended with exit code ${ended.code}`;
}

async function drive(c) {
  let idle = 0; // agent turns in a row that changed nothing
  for (;;) {
    const settled = await settle(c);
    if (settled.code !== undefined) return settled.code;
    const { d } = settled;
    const digest = digestFor(c, d);
    if (digest) d.afterWait = true;
    out(`\n${blockForAgent(d)}`);

    if (d.next === 'DONE') {
      markDone({ root: c.root, d });
      return exitCodeOf(d); // 0, or 1 for a change request closed without a merge, as `cikit next --exit-code`
    }
    if (ENDS_THE_LOOP.has(d.next)) return 1;
    if (c.turns >= c.settings.maxTurns) {
      return stopForHuman(c, 'out of agent turns', `The agent had all ${c.settings.maxTurns} turns it was allowed (--max-turns) and the work is still not done.`);
    }

    if (c.ending !== null) return c.ending;
    c.turns += 1;
    const turn = c.turns;
    const before = progressKey(c.root, d);
    out(`\n[turn ${turn}] running the agent for CIKIT_NEXT=${d.next}`);
    const ended = await runAgent(c, buildPrompt(d, digest), turn);
    if (c.ending !== null) return c.ending;
    if (ended.error) {
      out(`cikit loop: the agent could not be started (${oneLine(ended.error.message)})`);
      return 1;
    }
    const note = describeEnd(ended, turn, turnLimit(c.cfg));
    if (note) out(note);
    if (await stopLeftovers(c)) out(`[turn ${turn}] stopped what the agent left running in the background`);
    if (c.ending !== null) return c.ending;

    const after = await look(c);
    c.carried = after;
    if (c.ending !== null) return c.ending;
    if (after.next === 'ESCALATED') {
      out(`\n${blockForAgent(after)}`);
      return 1;
    }
    const changed = progressKey(c.root, after) !== before;
    if (!changed && !ended.timedOut && NOT_RUNNABLE.has(ended.code)) {
      // The shell found no program to run (126, 127) and nothing else happened: another turn would be the same.
      out(`cikit loop: the agent command could not be run (exit ${ended.code}); check --agent-cmd, or that the agent program is installed`);
      return 1;
    }
    idle = changed ? 0 : idle + 1;
    if (idle >= NO_CHANGE_LIMIT) {
      const detail = `Two agent turns in a row left no trace (no commit, push, thread reply or resolve); the decision is still ${after.next} on ${tag(after.change?.headSha)}.`;
      return stopForHuman(c, 'no progress in two consecutive agent turns', detail);
    }
  }
}

/**
 * Run the loop for the branch that is checked out in `root`. `flags` are the flags of `cikit loop` (see loopSettings), `number`
 * the change request (--pr), `max` the limit of red results (--max, as for `cikit start`), `env` the environment to read
 * CIKIT_AGENT_CMD and CIKIT_AGENT_ARGS from. Gives the exit code: 0 at DONE, 1 for every other end, or a signal's code.
 * A loop that was escalated is not started again unless --resume says so (a scheduler that reruns the command must not undo
 * the escalation); with it the loop is armed again, which clears the escalation as `cikit start` does.
 */
export async function runLoop({ root, cfg, provider, flags = {}, number, max, env = process.env }) {
  const settings = loopSettings(flags, env); // before anything is armed
  const { escalated } = loadState(root);
  if (escalated && !settings.resume) {
    out(`CIKIT_NEXT=ESCALATED\nreason: ${escalationLine(escalated.reason ?? 'the loop was escalated')}`);
    out('cikit loop: this loop was escalated, so a person decides first (see .cikit/ESCALATE.md). To run it again: cikit loop --resume');
    return 1;
  }
  const c = {
    root,
    cfg,
    provider,
    number,
    settings,
    readThreads: threadReaderOf(provider),
    session: crypto.randomUUID(),
    turns: 0, // agent turns run so far
    carried: null, // a decision taken a moment ago, which the next round starts from
    held: null, // {sha, text}: the digest of the last red wait
    ending: null, // the exit code of a signal that ended the loop, once one has come
    // group: the agent whose turn runs, or has run and left something; stopping: the stop under way; live: every group not yet stopped
    running: { group: null, stopping: Promise.resolve(), live: new Set() },
  };
  await start({ root, cfg, provider, number, max });
  out(`cikit loop: agent=${settings.agent} max_turns=${settings.maxTurns} session=${settings.fresh ? 'new each turn' : c.session}`);

  const release = stopOnSignals(c);
  try {
    return await drive(c);
  } finally {
    release();
    await Promise.all([stopLeftovers(c), c.running.stopping]);
  }
}
