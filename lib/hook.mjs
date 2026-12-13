// The adapter for Claude Code: its hooks call `cikit hook pretooluse|stop|autowatch` with a JSON payload on standard input.
//
// A hook is run inside somebody's session, so it may not disturb it: every failure here, and every payload that is not what
// was expected, means no opinion. Nothing goes to standard output or standard error and the exit code is 0. The one exit
// code that is not 0 is on purpose: autowatch exits 2, which is how Claude Code wakes the agent with what was written to
// standard error.
//
// A handler gets the payload and answers null (no opinion) or a reply: {json} for standard output, {stderr, code} for the
// exit that wakes the agent. `runHook` turns a reply into the text and the exit code.
import { armedLoop, guardCommand, guardEdit, isDryRun, loopProvider } from './guard.mjs';
import { decide, markDone, renderDecision } from './next.mjs';
import { withDeadline } from './provider.mjs';
import { cikitCall, gitCall, invocation, parseCommandLine } from './shell.mjs';
import { threadReaderOf } from './threads.mjs';
import { isPlainObject, oneLine, runnerWaits } from './util.mjs';
import { waitCI } from './wait.mjs';

/** The tools of Claude Code that change a file. */
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

const isOn = (name) => /^(?:1|true|yes|on)$/i.test(process.env[name] ?? '');
const text = (value) => (typeof value === 'string' ? value : '');
const folderOf = (input) => (typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd());

// ================================================================================== pretooluse

/** The reply that carries a guard's answer: the permission the tool call is given, with the reason. */
const permission = (found) => ({ json: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: found.decision, permissionDecisionReason: `cikit: ${found.reason}` } } });

// The options of `cikit wait` that may stand on a line which is started in the background without asking anyone: they only
// say how long or how to wait, or how to print.
const WAIT_FLAGS = new Set(['--fail-fast', '--no-fail-fast', '--json', '--exit-code', '--no-next', '--quiet']);
const WAIT_VALUED = new Set(['--pr', '--scope', '--timeout']);
const WAIT_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:]*$/;

/** True for exactly `cikit wait` and the options above: one command, no operator, no quote, no substitution. */
function isPlainWait(command) {
  const words = command.trim().split(/[ \t]+/);
  if (words[0] !== 'cikit' || words[1] !== 'wait') return false;
  for (let i = 2; i < words.length; i += 1) {
    const [flag, ...inline] = words[i].split('=');
    if (WAIT_FLAGS.has(words[i])) continue;
    if (!WAIT_VALUED.has(flag)) return false;
    const value = inline.length > 0 ? inline.join('=') : words[++i];
    if (typeof value !== 'string' || !WAIT_VALUE.test(value)) return false;
  }
  return true;
}

/**
 * The reply that has a plain `cikit wait` start as a background task instead of a foreground call. A background task takes no
 * turns while CI runs, and the agent gets a notification when it ends. The timeout the agent gave the foreground call is
 * left out, since it would cut the wait short.
 */
function wakeInBackground(toolInput) {
  const { timeout: _foreground, ...rest } = toolInput;
  return {
    json: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'a plain `cikit wait` is read-only, so cikit started it in the background',
        updatedInput: { ...rest, run_in_background: true },
        additionalContext: 'cikit: this `cikit wait` was started in the background for you. Stop for now: a notification brings the result when CI has ended, so there is nothing to poll or to sleep on.',
      },
    },
  };
}

/** The file and the old and new text of a call of a file tool, or null when the call names no file. */
function editOf(tool, toolInput) {
  const file = typeof toolInput.file_path === 'string' ? toolInput.file_path : toolInput.notebook_path;
  if (typeof file !== 'string' || file === '') return null;
  if (tool === 'Write') return { file, oldText: undefined, newText: text(toolInput.content) };
  if (tool === 'NotebookEdit') return { file, oldText: undefined, newText: text(toolInput.new_source) };
  if (tool === 'MultiEdit') {
    const edits = Array.isArray(toolInput.edits) ? toolInput.edits.filter(isPlainObject) : [];
    return { file, oldText: edits.map((edit) => text(edit.old_string)).join('\n'), newText: edits.map((edit) => text(edit.new_string)).join('\n') };
  }
  return { file, oldText: text(toolInput.old_string), newText: text(toolInput.new_string) };
}

/** Before a tool runs: a deny or an ask from the guards, or the move of a plain `cikit wait` to the background. */
export async function preToolUse(input) {
  const toolInput = isPlainObject(input.tool_input) ? input.tool_input : null;
  if (typeof input.tool_name !== 'string' || !toolInput) return null;
  const loop = armedLoop(folderOf(input));
  if (!loop) return null;

  if (input.tool_name === 'Bash') {
    if (typeof toolInput.command !== 'string') return null;
    const found = await guardCommand(toolInput.command, folderOf(input), { loop });
    if (found) return permission(found);
    const mayMove = !toolInput.run_in_background && !isOn('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS') && !isOn('CIKIT_NO_BACKGROUND_REWRITE') && !runnerWaits();
    return mayMove && isPlainWait(toolInput.command) ? wakeInBackground(toolInput) : null;
  }
  if (!EDIT_TOOLS.has(input.tool_name)) return null;
  const edit = editOf(input.tool_name, toolInput);
  const found = edit ? guardEdit({ ...edit, cwd: folderOf(input), loop }) : null;
  return found ? permission(found) : null;
}

// ========================================================================================= stop

/** Decisions that leave work for the agent. */
const WORK_LEFT = new Set(['FIX', 'PUSH', 'PULL', 'THREADS', 'SYNC', 'RERUN', 'ESCALATE']);

/** True when one of the background tasks of the session is a `cikit wait` that is still running. */
const isWaiting = (tasks) => Array.isArray(tasks) && tasks.some((task) => isPlainObject(task) && task.status === 'running' && /cikit\s+wait/.test(text(task.command)));

/**
 * Opt-in (`guard.stop_gate`): keep the turn from ending when work is left for the agent and nothing is waiting for CI. It
 * blocks once at most: Claude Code sets `stop_hook_active` on the turn that follows a block.
 */
export async function stopGate(input) {
  if (input.stop_hook_active) return null;
  const loop = armedLoop(folderOf(input));
  if (!loop || loop.cfg.guard.stop_gate !== true || isWaiting(input.background_tasks)) return null;
  const loaded = await loopProvider(loop);
  if (!loaded) return null;
  // An error here is no opinion, and the turn is held up while the provider is asked: so a short deadline on every call.
  const provider = withDeadline(loaded);
  const d = await decide({ root: loop.root, cfg: loop.cfg, provider, readThreads: threadReaderOf(provider) });
  if (WORK_LEFT.has(d.next)) {
    return { json: { decision: 'block', reason: `cikit: this loop is not done (CIKIT_NEXT=${d.next}: ${oneLine(d.reason, 300)}). Carry on with it, or end the loop deliberately with \`cikit escalate "<why>"\`.` } };
  }
  if (d.next === 'WAIT' && !runnerWaits()) {
    return { json: { decision: 'block', reason: 'cikit: CI has not finished and no `cikit wait` is running to watch it; start one in the background, then end your turn.' } };
  }
  return null;
}

// =================================================================================== autowatch

/** True when the command pushes: `git push` (not a dry run) or `cikit push`. */
function pushes(command) {
  return parseCommandLine(command).commands.some(({ words }) => {
    const run = invocation(words);
    const git = gitCall(run);
    if (git?.sub === 'push') return !isDryRun(git.args);
    return cikitCall(run)?.sub === 'push';
  });
}

/**
 * Opt-in (`guard.auto_watch`), for a hook that runs after a tool call and may wake the agent: once a push has been made it
 * waits for CI, then wakes the agent with the verdict and the next decision (exit code 2, the text on standard error).
 * Finding no change request, or another wait already running, wakes nobody. When a runner waits for CI it does nothing.
 */
export async function autoWatch(input) {
  const toolInput = isPlainObject(input.tool_input) ? input.tool_input : null;
  if (input.tool_name !== 'Bash' || typeof toolInput?.command !== 'string' || !pushes(toolInput.command)) return null;
  const loop = armedLoop(folderOf(input));
  if (!loop || loop.cfg.guard.auto_watch !== true || runnerWaits()) return null;
  const provider = await loopProvider(loop);
  if (!provider) return null;

  const { root, cfg } = loop;
  const result = await waitCI({ root, cfg, provider, kind: 'autowatch', progress: false });
  if (result.verdict === 'ALREADY_WAITING' || result.verdict === 'NO_PR') return null;
  const d = await decide({ root, cfg, provider, afterWait: true, readThreads: threadReaderOf(provider) });
  if (d.next === 'DONE') markDone({ root, d });
  const said = result.text || `CI_VERDICT=${result.verdict} ${oneLine(result.message ?? '')}`;
  return { stderr: `${said}\n---\n${renderDecision(d)}\n`, code: 2 };
}

// ======================================================================================== the run

export const HANDLERS = { pretooluse: preToolUse, stop: stopGate, autowatch: autoWatch };

/**
 * Run the hook `event` on `payload` (the text of standard input): {stdout, stderr, code}. Whatever goes wrong (a payload that
 * is no JSON object, an event nobody knows, a handler that throws or answers with something that cannot be written) the result
 * is no opinion: nothing printed, exit code 0. `handlers` is for tests.
 */
export async function runHook(event, payload, handlers = HANDLERS) {
  const none = { stdout: '', stderr: '', code: 0 };
  try {
    const name = typeof event === 'string' ? event.toLowerCase() : '';
    if (!Object.hasOwn(handlers, name)) return none;
    const input = JSON.parse(payload);
    if (!isPlainObject(input)) return none;
    const reply = await handlers[name](input);
    if (!isPlainObject(reply)) return none;
    const stdout = reply.json === undefined ? '' : `${JSON.stringify(reply.json)}\n`;
    return { stdout, stderr: typeof reply.stderr === 'string' ? reply.stderr : '', code: Number.isInteger(reply.code) ? reply.code : 0 };
  } catch {
    return none;
  }
}
