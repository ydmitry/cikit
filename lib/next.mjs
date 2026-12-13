// `cikit next`: one snapshot of the change request, one answer to "what should happen now?".
// The agent never has to work that out from raw provider output, and a script can read the answer.
//
// The decision is a list of rules, STAGES below, tried in order; the first one that has an answer wins.
// A stage gets the context of the run and returns [decision, reason], or nothing to let the next one look.
import fs from 'node:fs';
import path from 'node:path';
import { classify, isCheck, readSnapshot, selectRelevant } from './checks.mjs';
import { maxIterations, positiveWhole } from './config.mjs';
import { askProvider, providerRecord, reasonOf } from './provider.mjs';
import { ensureExcluded, escalatePath, isActive, kitDir, loadState, redAttempts, redEntries, repeatFailure, saveState } from './state.mjs';
import { branchHeld, localStatus, lookUpChange, worktreeSnapshot } from './sync.mjs';
import { git, isPlainObject, nowIso, oneLine, rel, runnerWaits, short, sleep, tag, writeFileAtomic } from './util.mjs';

/** A push this recent may not be on the host yet. */
const RECENT_PUSH_MS = 2 * 60 * 1000;
/** A green picture whose newest push or check result is younger than this may not show all of CI yet (`cikit wait` asks the same). */
const QUIET_BEFORE_DONE_MS = 2 * 60 * 1000;
/** A mergeable state of UNKNOWN (the host is still working it out) is asked for again this often, this far apart. */
const MERGEABLE_LOOKS = 3;
const MERGEABLE_PAUSE_MS = 1500;
/** The head of the change that is not the head just pushed is asked for again this often, this far apart. */
const HEAD_LOOKS = 6;
const HEAD_PAUSE_MS = 2000;
/** How many check names, files and the like a reason spells out. */
const NAMED = 5;
/** The longest reason of an escalation that is printed on one line of the block or of a command's answer. */
const ESCALATION_LIMIT = 600;
/** What a commit id from the provider must look like before it is handed to git. */
const COMMIT_ID = /^[0-9a-f]{4,64}$/i;

/** The command of `local_check` for the DO line, as one line (it comes from a settings file), or nothing. */
const localCheck = (d) => (d.cfg?.local_check ? ` (\`${oneLine(d.cfg.local_check)}\`)` : '');

/** Where the agent gets the failure digest. With a runner that waits for CI `cikit wait` only answers that the runner waits, so the digest is in the summary file. */
function digestPointer(d) {
  if (d.afterWait) return 'The digest is above.';
  if (runnerWaits()) return d.summary ? `The failure digest is in ${d.summary}.` : 'The failure digest is in the last result of the runner; the full logs are under .cikit/logs/.';
  return `Get the failure digest: \`cikit wait\` returns at once when CI is final${d.summary ? ` (last digest: ${d.summary})` : ''}.`;
}

/**
 * What the agent is told to do for each decision. A function gets the decision (see `decide`).
 * The commands named here are cikit's own; the provider's tools are never named.
 * Where the text sends the agent to `cikit wait`, a runner that waits for CI in its place (CIKIT_RUNNER_WAITS=1) has another text.
 */
const DO = {
  WAIT: () =>
    runnerWaits()
      ? 'The runner waits for CI: end your turn; its result arrives on its own. Do not poll or sleep.'
      : 'Start `cikit wait` in the background and end your turn; its result arrives on its own. Do not poll or sleep.',
  FIX: (d) => `${digestPointer(d)} Reproduce locally, fix the cause, run the local checks${localCheck(d)}, commit, then \`cikit push\`.`,
  PULL: () => 'Get those commits first (`git pull --rebase`, or `git fetch`, look at them and merge or rebase onto them), then run `cikit next` again. Never push over them.',
  PUSH: (d) => `Run the local checks${localCheck(d)}, commit, then \`cikit push\`. One push for everything you have.`,
  THREADS: () => '`cikit threads` lists them. Fix or answer every one, batch all fixes into one push, reply after the fix is pushed.',
  SYNC: () => '`cikit sync` explains; `cikit sync --apply` updates the branch.',
  RERUN: () => (runnerWaits() ? '`cikit rerun` (bounded), then end your turn; the runner waits for CI.' : '`cikit rerun` (bounded), then `cikit wait` in the background.'),
  ESCALATE: () => 'Stop changing code. Run: cikit escalate "<what fails, what you tried, what you need from the human>"',
  ESCALATED: () => 'The loop is stopped. The human decides; see .cikit/ESCALATE.md.',
  DONE: () => 'Nothing is left for you to do. Report this state to the human and stop.',
  NO_PR: (d) =>
    d.detached
      ? 'Check out the branch of the pull request (`git switch <branch>`), then run `cikit next` again; or name it: `cikit next --pr N`.'
      : 'Open a pull request for this branch first, then run `cikit start`.',
  NO_CHECKS: () => 'No CI ran for this commit. Find out why CI did not start for it; do not push empty commits to poke CI.',
  ERROR: () => "Fix the access problem above (the provider's login, the network), then run `cikit next` again.",
};

/**
 * What `cikit next --exit-code` exits with: 0 for DONE, 2 where a person must step in, 3 for WAIT, 1 for the rest. A DONE
 * for a change request that was closed without a merge is 1: the work did not land.
 */
export function exitCodeOf(decision) {
  if (decision.next === 'DONE') {
    const state = String(decision.change?.state ?? 'OPEN').toUpperCase();
    return state === 'OPEN' || state === 'MERGED' ? 0 : 1;
  }
  if (decision.next === 'ESCALATE' || decision.next === 'ESCALATED') return 2;
  return decision.next === 'WAIT' ? 3 : 1;
}

// ====================================================================== talking to the provider

/** The reason of an escalation as one line. It is text written by an agent or a person, and often has several lines. */
export const escalationLine = (reason) => oneLine(reason, ESCALATION_LIMIT);

/** The change as {change}, or {failure: [decision, reason]} when the provider has none (NO_PR) or fails (ERROR). */
async function askChange(provider, root, number) {
  const found = await lookUpChange(provider, root, number);
  if (found.change) return { change: found.change };
  return { failure: [found.error.kind === 'no_change' ? 'NO_PR' : 'ERROR', found.error.message] };
}

/** The change, or null for any failure; for the commands that can do without it. */
async function changeOrNull(provider, root, number) {
  return (await lookUpChange(provider, root, number)).change ?? null;
}

// ============================================================================= the stages

/** Rule 1: the loop was escalated, and stays so until `cikit start`. */
function escalated({ d }) {
  if (d.st.escalated) return ['ESCALATED', escalationLine(d.st.escalated.reason ?? 'the loop was escalated')];
  return null;
}

/** Rule 2: find the change request, then stop at one that is closed. */
async function findChange(ctx) {
  const { d, root, provider, number, pause } = ctx;
  ctx.local = localStatus(root, d.st);
  if (ctx.local.detached && number === undefined) {
    // No branch means no way to find its change request; the provider is not asked.
    d.detached = true;
    return ['NO_PR', 'HEAD is detached, so there is no branch to find a pull request for; check out the branch (git switch <branch>) or name the pull request with --pr N'];
  }

  const first = await askChange(provider, root, number);
  if (first.failure) return first.failure;
  let change = first.change;
  for (let look = 0; look < MERGEABLE_LOOKS && change.mergeable === 'UNKNOWN'; look += 1) {
    await pause(MERGEABLE_PAUSE_MS);
    change = (await askChange(provider, root, change.number)).change ?? change;
  }
  d.change = change;
  ctx.onBranch = ctx.local.branch === change.headBranch;
  if (change.state && String(change.state).toUpperCase() !== 'OPEN') return ['DONE', `the pull request is ${oneLine(change.state).toLowerCase()}`];
  return null;
}

/** Rule 3a: a push of the last two minutes that the host has not registered yet; wait for it. */
async function pushRegistered(ctx) {
  const { d, pause, local } = ctx;
  const lastPush = d.st.pushes.at(-1);
  const justPushed = ctx.onBranch && lastPush && lastPush.sha === local.head && Date.now() - Date.parse(lastPush.at) < RECENT_PUSH_MS;
  if (!justPushed) return null;

  for (let look = 0; look < HEAD_LOOKS && d.change.headSha !== local.head; look += 1) {
    await pause(HEAD_PAUSE_MS);
    d.change = (await askChange(ctx.provider, ctx.root, d.change.number)).change ?? d.change;
  }
  if (d.change.headSha !== local.head) return ['WAIT', `the host has not registered your push of ${short(local.head)} yet`];
  return null;
}

/** The sentence for the LOCAL line: how the work tree stands against the head of the change. */
function describeLocal({ onBranch, local, sameHead, ahead, behind, foreign }) {
  if (!onBranch) return `on branch ${oneLine(local.branch)}, not the PR branch; local state not compared`;
  let text;
  if (local.dirty) text = `uncommitted changes from this loop in ${local.dirtyFiles.length} file(s): ${local.dirtyFiles.slice(0, NAMED).map((file) => oneLine(file)).join(', ')}`;
  else if (sameHead) text = 'clean, same commit as the PR head';
  else if (ahead) text = 'commits not pushed yet';
  else if (behind) text = 'behind the PR branch';
  else if (foreign) text = 'apart from the PR head, which this branch never held';
  else text = 'rewritten relative to the PR head (rebased or amended), not pushed yet';
  if (local.preexisting) text += `; ${local.preexisting} file(s) were already changed before the loop started and are left alone`;
  return text;
}

/**
 * Rule 3b: compare the work tree with the head of the change; commits of someone else give PULL. A head that is neither
 * behind nor ahead of HEAD was rewritten here (a rebase, an amend) only when this branch once held it (see branchHeld);
 * otherwise someone else pushed it, and a fetch alone does not make it ours.
 */
function compareWithHead(ctx) {
  const { d, root, local, onBranch } = ctx;
  const theirs = d.change.headSha;
  const sameHead = !onBranch || local.head === theirs;
  // An id that is no hex digits is never handed to git (it could be an option, or a name that git resolves); it is not a commit we have.
  const haveTheirs = sameHead || (COMMIT_ID.test(String(theirs)) && git(['cat-file', '-e', `${theirs}^{commit}`], { cwd: root }).code === 0);
  const descends = (older, newer) => git(['merge-base', '--is-ancestor', older, newer], { cwd: root }).code === 0;
  const ahead = !sameHead && haveTheirs && descends(theirs, 'HEAD');
  const behind = !sameHead && (!haveTheirs || descends('HEAD', theirs));
  const foreign = !sameHead && !ahead && !behind && !branchHeld(root, d.st, local.branch, theirs);

  ctx.unpushed = onBranch && (local.dirty || !sameHead);
  d.local = describeLocal({ onBranch, local, sameHead, ahead, behind, foreign });
  if (behind) return ['PULL', `the PR branch has commits you do not have locally (${tag(theirs)}); someone else pushed`];
  if (foreign) return ['PULL', `the PR branch has commits that your branch never held (${tag(theirs)}); someone else pushed`];
  return null;
}

/** Read the checks that count; from here on the decision knows `d.cls`, `d.scope` and `d.optionalFailed`. */
async function readChecks(ctx) {
  const { d, root, cfg, provider } = ctx;
  const called = await askProvider(provider, 'checks', { cwd: root, change: d.change });
  if (called.thrown) return ['ERROR', called.thrown];
  const read = readSnapshot(called.value);
  if (!read.snapshot) return ['ERROR', read.message];
  const relevant = selectRelevant(cfg, read.snapshot);
  d.cls = classify(relevant.list);
  d.scope = relevant.scope;
  d.optionalFailed = relevant.optionalFailed;
  ctx.counted = relevant.list.length;
  ctx.checks = relevant.list;

  const recorded = d.st.history.find((entry) => entry.sha === d.change.headSha);
  if (recorded?.verdict === 'RED') d.summary = rel(root, path.join(kitDir(root), 'logs', tag(d.change.headSha).replace(/[^A-Za-z0-9]/g, '_'), 'summary.txt'));
  return null;
}

/** Rule 4: a branch that conflicts with its base needs the base first. */
function conflicts({ d }) {
  if (d.change.mergeable === 'CONFLICTING') return ['SYNC', 'the branch conflicts with its base; CI for the change may not start until that is resolved'];
  return null;
}

const namesOf = (checks) => checks.slice(0, NAMED).map((check) => oneLine(check.name, 80)).join(', ');

/**
 * The base rule: when every failed check also fails on the newest commit of the base branch, this branch
 * cannot fix them. Gives the reason, or null when the rule does not apply or cannot be checked: a provider
 * with no baseChecks, an answer that is not ok or holds anything but checks, or a call that throws all leave the
 * rule out, and so does the setting `next.base_rule: false`.
 */
async function redOnBase({ d, root, cfg, provider }) {
  if (cfg.next?.base_rule === false || typeof provider.baseChecks !== 'function') return null;
  const called = await askProvider(provider, 'baseChecks', { cwd: root, change: d.change });
  const answer = called.value;
  if (called.thrown || !answer || answer.ok !== true || !Array.isArray(answer.checks) || !answer.checks.every(isCheck)) return null;

  const failingThere = new Set(classify(answer.checks).failed.map((check) => check.name));
  if (!d.cls.failed.every((check) => failingThere.has(check.name))) return null;
  const base = oneLine(d.change.baseBranch || 'the base branch', 120);
  return `red on ${base} too: ${namesOf(d.cls.failed)} (all the failed checks also fail on the newest commit of ${base}, so this branch cannot fix them)`;
}

/** Rule 5: a check that counts failed. Give up on a base that is red too, a repeat, or the limit; else fix or push. */
async function failed(ctx) {
  const { d } = ctx;
  if (d.cls.failed.length === 0) return null;
  const head = d.change.headSha;

  const baseReason = await redOnBase(ctx);
  if (baseReason) return ['ESCALATE', baseReason];

  const newestRed = redEntries(d.st).at(-1);
  if (newestRed?.sha === head && repeatFailure(d.st)) return ['ESCALATE', 'the same failure came back after a fix was pushed (same signature twice)'];

  const alreadyCounted = d.st.history.some((entry) => entry.sha === head && entry.verdict === 'RED');
  const attempts = redAttempts(d.st) + (alreadyCounted ? 0 : 1);
  if (attempts >= d.max) return ['ESCALATE', `${attempts} red results reached the limit of ${d.max} (loop.max_iterations)`];

  if (ctx.unpushed && !ctx.local.dirty) return ['PUSH', `CI is red on ${tag(head)} and you have commits that are not pushed`];
  return ['FIX', `${d.cls.failed.length} check(s) failed on ${tag(head)}: ${namesOf(d.cls.failed)}`];
}

/** Rule 6: checks are still running. After two wait timeouts in a row, stop waiting. */
function running({ d, unpushed }) {
  const { pending } = d.cls;
  if (pending.length === 0) return null;
  const head = tag(d.change.headSha);
  if (d.st.timeouts >= 2) return ['ESCALATE', `CI did not finish within the wait timeout twice in a row on ${head}`];
  return ['WAIT', `${pending.length} check(s) still running on ${head}${unpushed ? '; hold your local changes until this run ends or fails' : ''}`];
}

/** Rule 7a: no checks at all; right after a push they may not be registered yet. */
function noChecks({ d, counted, cfg }) {
  if (counted > 0) return null;
  const head = d.change.headSha;
  const push = d.st.pushes.findLast((recorded) => recorded.sha === head);
  const graceMs = (cfg.checks?.registration_grace_seconds ?? 0) * 1000;
  if (push && Date.now() - Date.parse(push.at) < graceMs) return ['WAIT', 'checks are not registered yet for the commit you just pushed'];
  return ['NO_CHECKS', `no checks exist for ${tag(head)}`];
}

/** Rule 7b: cancelled checks are run again. */
function cancelled({ d }) {
  const { cancelled: stopped } = d.cls;
  if (stopped.length === 0) return null;
  return ['RERUN', `${stopped.length} check(s) were cancelled: ${namesOf(stopped)}`];
}

/**
 * Review items waiting on the author. `readThreads({root, cfg, provider, change, st})` answers
 * {ok: true, counts: {actionable, human, bot, summaries, awaitingReviewer}} or {ok: false, error}; without it
 * threads take no part in the decision. A failed read is shown in the block and does not stop the decision.
 */
async function reviewItems(ctx) {
  const { d, root, cfg, provider, readThreads } = ctx;
  if (typeof readThreads !== 'function') return null;
  let read;
  try {
    read = await readThreads({ root, cfg, provider, change: d.change, st: d.st });
  } catch (e) {
    d.threadsError = reasonOf(e);
    return null;
  }
  if (!read || read.ok !== true) {
    d.threadsError = reasonOf(read?.error ?? 'no answer');
    return null;
  }
  if (!isPlainObject(read.counts)) {
    d.threadsError = 'the provider gave no thread counts';
    return null;
  }
  const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0);
  const { counts } = read;
  d.threads = { actionable: count(counts.actionable), human: count(counts.human), bot: count(counts.bot), summaries: count(counts.summaries), awaitingReviewer: count(counts.awaitingReviewer) };
  const { actionable, human, bot, summaries } = d.threads;
  if (actionable > 0) return ['THREADS', `${actionable} review item(s) are waiting on you (${human} human thread(s), ${bot} bot thread(s), ${summaries} review summary(ies))`];
  return null;
}

const BLOCKED_BY_REVIEW = 'everything is answered; waiting for the reviewer who requested changes';
const MERGE_STATE_REASONS = {
  CLEAN: 'ready to merge',
  HAS_HOOKS: 'ready to merge',
  BLOCKED: 'CI is green and nothing is waiting on you; waiting for approval or another required condition',
  UNSTABLE: 'mergeable; only optional checks are failing',
  DRAFT: 'CI is green; the PR is still a draft',
};

/** Why a green change request with nothing to do is DONE, by the host's word for its merge state. */
function mergeReason(change) {
  const word = change.draft ? 'DRAFT' : change.mergeState;
  if (word === 'BLOCKED' && change.reviewDecision === 'CHANGES_REQUESTED') return BLOCKED_BY_REVIEW;
  if (Object.hasOwn(MERGE_STATE_REASONS, word)) return MERGE_STATE_REASONS[word];
  return `CI is green and nothing is waiting on you (merge state ${oneLine(word)})`;
}

/**
 * True when CI moved lately: cikit pushed the head, or a check of the picture completed, less than two minutes ago. A quick
 * check can be done before the slower ones have shown up at all, so such a green picture may not be the whole of CI.
 */
function movedLately({ d, checks }) {
  const push = d.st.pushes.findLast((recorded) => recorded.sha === d.change.headSha);
  const times = [push?.at, ...checks.map((check) => check.completedAt)].map((at) => Date.parse(at ?? '') || 0);
  return Date.now() - Math.max(...times) < QUIET_BEFORE_DONE_MS;
}

/**
 * Rule 8: CI is green. Unpushed work, review items and a branch that must be updated come before DONE; and DONE waits until CI
 * has been quiet for two minutes, unless a wait has just ended (it lets CI settle itself).
 */
async function green(ctx) {
  const { d } = ctx;
  if (ctx.unpushed) return ['PUSH', `CI is green on ${tag(d.change.headSha)}, but your local work is not on the PR yet (${d.local})`];
  const items = await reviewItems(ctx);
  if (items) return items;
  // The words of this reason are a line of the output contract that scripts match; "branch protection" stands for the host's rules for merging, whatever it calls them.
  if (d.change.mergeState === 'BEHIND') return ['SYNC', 'branch protection requires the branch to be up to date with its base'];
  if (!d.afterWait && movedLately(ctx)) {
    return ['WAIT', `every check on ${tag(d.change.headSha)} passed, but the last push or check result is under two minutes old; more checks may still appear`];
  }
  return ['DONE', mergeReason(d.change)];
}

/** The rules, in the order the first one that holds wins. */
const STAGES = [escalated, findChange, pushRegistered, compareWithHead, readChecks, conflicts, failed, running, noChecks, cancelled, green];

// ======================================================================== the decision

/**
 * Take one snapshot and decide. Returns the decision `d`:
 *   next, reason   the decision (see DO for the thirteen) and why
 *   change         the Change the provider gave, or null
 *   cls, scope, optionalFailed   the relevant checks sorted by bucket, the scope that applied, optional failures left out
 *   local          the sentence of the LOCAL line, or null
 *   threads        the thread counts, when threads were read; threadsError says why they could not be
 *   summary        where the digest of the last red run of this head is, or null
 *   st, max, cfg, afterWait   the loop state, its limit of red results, the settings, and the call's own flag
 *   detached       true when the answer is NO_PR for a detached HEAD
 * Arguments: root (the work tree), cfg, provider, number (the change to look at; the branch's own when
 * left out), afterWait (a wait just ended: the digest is already on screen), pause(ms) (for tests),
 * readThreads (see reviewItems). A provider that throws gives ERROR, never an exception.
 */
export async function decide({ root, cfg, provider, number, afterWait = false, pause = sleep, readThreads = null }) {
  const st = loadState(root);
  const d = {
    next: null,
    reason: '',
    change: null,
    cls: null,
    scope: null,
    optionalFailed: [],
    local: null,
    threads: null,
    threadsError: null,
    summary: null,
    detached: false,
    st,
    max: positiveWhole(st.max_iterations) ?? maxIterations(cfg),
    cfg,
    afterWait,
  };
  const ctx = { d, root, cfg, provider, number, pause, readThreads, local: null, onBranch: false, unpushed: false, counted: 0, checks: [] };
  for (const stage of STAGES) {
    const answer = await stage(ctx);
    if (answer) {
      [d.next, d.reason] = answer;
      return d;
    }
  }
  throw new Error('the decision rules ended without an answer'); // the last rule always answers
}

/** The decision block: up to nine lines, those with no data left out. */
export function renderDecision(d) {
  const lines = [`CIKIT_NEXT=${d.next}`, `reason: ${d.reason}`];
  const change = d.change;
  if (change) {
    lines.push(`PR=#${oneLine(change.number)} sha=${tag(change.headSha)} branch=${oneLine(change.headBranch)} base=${oneLine(change.baseBranch)} ${oneLine(change.url)}`);
    if (d.cls) {
      const { failed: red, pending, passed, cancelled: stopped } = d.cls;
      const scope = d.scope === 'required' ? 'required checks only' : 'all checks';
      const optional = d.optionalFailed?.length ? `; optional failing, not gating: ${d.optionalFailed.slice(0, NAMED).map((name) => oneLine(name, 80)).join(', ')}` : '';
      lines.push(`CI: ${red.length} failed, ${pending.length} pending, ${passed.length} passed${stopped.length ? `, ${stopped.length} cancelled` : ''} (${scope})${optional}`);
    }
    lines.push(`MERGE: state=${oneLine(change.mergeState)} mergeable=${oneLine(change.mergeable)} review=${oneLine(change.reviewDecision || 'none')}${change.draft ? ' draft' : ''}`);
    if (d.threads) lines.push(`THREADS: ${d.threads.actionable} waiting on you, ${d.threads.awaitingReviewer} waiting on reviewers`);
    if (d.threadsError) lines.push(`THREADS: could not be read (${d.threadsError})`);
    if (d.local) lines.push(`LOCAL: ${d.local}`);
  }
  lines.push(`LOOP: ${redAttempts(d.st)} failed attempt(s) of ${d.max} allowed; guards ${isActive(d.st) ? 'on' : 'off (run `cikit start` to arm them)'}`);
  lines.push(`DO: ${(DO[d.next] ?? (() => ''))(d)}`);
  return lines.join('\n');
}

// ======================================================== arming, disarming, finishing, escalating

/**
 * Arm the loop for the branch: reset its counters, note which files were already changed (they are not the
 * loop's), remember the change, the commit that is on the remote now and which provider is in use (the guards load that one
 * without asking the others). Works without a change request.
 * Returns the saved state.
 */
export async function start({ root, cfg, provider, number, max }) {
  const st = loadState(root);
  const change = await changeOrNull(provider, root, number);
  ensureExcluded(root); // before the snapshot, so that .cikit itself is not among the files
  const baseline = Object.fromEntries(Object.entries(worktreeSnapshot(root)).map(([file, entry]) => [file, entry.fp]));
  Object.assign(st, {
    active: true,
    baseline,
    started_at: nowIso(),
    max_iterations: max || maxIterations(cfg),
    pr: change ? change.number : null,
    history: [],
    reruns: {},
    timeouts: 0,
    escalated: null,
    done: null,
    provider: providerRecord(cfg, root, provider),
  });
  // The head of the change is noted as the last push only when it is HEAD or an ancestor of HEAD: a commit someone else
  // pushed, which this clone lacks or never had on the branch, is not ours.
  const headIsOurs = change && COMMIT_ID.test(String(change.headSha)) && git(['merge-base', '--is-ancestor', change.headSha, 'HEAD'], { cwd: root }).code === 0;
  if (headIsOurs && !st.last_pushed_sha) st.last_pushed_sha = change.headSha;
  try {
    fs.renameSync(escalatePath(root), `${escalatePath(root)}.prev`);
  } catch {
    // There was no earlier escalation.
  }
  saveState(root, st);
  return st;
}

/** Disarm the loop; everything else in the state stays. */
export function stop({ root }) {
  const st = loadState(root);
  st.active = false;
  saveState(root, st);
  return st;
}

/** Record that an armed loop reached DONE, once. */
export function markDone({ root, d }) {
  const st = loadState(root);
  if (!st.active || st.done) return;
  st.done = { at: nowIso(), sha: d.change ? d.change.headSha : null, reason: d.reason };
  saveState(root, st);
}

/** One line of the attempts list of ESCALATE.md. The entry comes from a state file: its lists may be anything. */
function attemptLine(entry) {
  const failedNames = Array.isArray(entry.failed) && entry.failed.length ? `: ${entry.failed.map((name) => oneLine(name, 80)).join(', ')}` : '';
  const signatures = Array.isArray(entry.signatures) && entry.signatures.length ? ` (sig ${entry.signatures.map((signature) => oneLine(signature, 40)).join(', ')})` : '';
  return `- ${tag(entry.sha)} ${oneLine(entry.verdict, 20)}${failedNames}${signatures} — logs: .cikit/logs/${tag(entry.sha).replace(/[^A-Za-z0-9]/g, '_')}/`;
}

/**
 * Stop the loop for a person: write .cikit/ESCALATE.md (the reason, then the attempts so far), mark the
 * state escalated and disarm it. The change request is named when the provider can say which it is;
 * `provider` may be null, or fail, without stopping the escalation. Returns the saved state.
 */
export async function escalate({ root, provider, reason }) {
  const st = loadState(root);
  const change = await changeOrNull(provider, root, st.pr || undefined);
  const where = change ? `, PR #${oneLine(change.number)} ${oneLine(change.url)}, head ${tag(change.headSha)}` : '';
  const text = [
    '# cikit: escalated to a human',
    '',
    `- when: ${nowIso()}`,
    `- branch: ${st.branch}${where}`,
    '',
    '## Why the loop stopped',
    '',
    reason,
    '',
    '## Attempts',
    '',
    ...(st.history.length ? st.history.map(attemptLine) : ['- none recorded']),
    '',
    'To resume after deciding: `cikit start`.',
    '',
  ].join('\n');
  ensureExcluded(root);
  writeFileAtomic(escalatePath(root), text);
  st.escalated = { reason, at: nowIso() };
  st.active = false;
  saveState(root, st);
  return st;
}
