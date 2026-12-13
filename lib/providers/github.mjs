// The GitHub provider: every member of the provider interface, answered through the `gh` command, so that
// logins, tokens and enterprise hosts stay gh's business. This is the one file that may run `gh` or name GitHub.
//
// The address of a change (https://<host>/<owner>/<repo>/pull/<number>) says which host and repository the
// calls that go through `gh api` are for; calls of `gh pr` and `gh run` find them from the working folder.
//
// Every gh call has a time limit, so that a call that hangs cannot stop the wait loop from reaching its own
// deadline: 90 seconds (log downloads included), and 15 for the quick checks of detect and doctor.
// CIKIT_GH_TIMEOUT_SECONDS replaces the 90 (and caps the 15) when it holds a positive number. And no gh call
// runs past the deadline the core gave the member it belongs to (`deadline` in its arguments): the members block
// while gh runs, so the core's own timer cannot end them, and a guard's 10 seconds must hold all the same.
import fs from 'node:fs';
import path from 'node:path';
import { digestFile } from '../digest.mjs';
import { git, isPlainObject, oneLine, run, runToFile, sha1, truncate } from '../util.mjs';

const DEFAULT_HOST = 'github.com';

// ==================================================================================== running gh

const CALL_LIMIT_SECONDS = 90;
const QUICK_LIMIT_SECONDS = 15;
const LIMIT_VARIABLE = 'CIKIT_GH_TIMEOUT_SECONDS';

/** The time one gh call may take, in whole milliseconds, never fewer than 1: spawn refuses a fraction of a millisecond. */
function callLimit() {
  const wanted = Number(process.env[LIMIT_VARIABLE]); // "" is 0, "soon" is NaN: neither is a limit
  const seconds = wanted > 0 && Number.isFinite(wanted) ? wanted : CALL_LIMIT_SECONDS;
  return Math.min(Math.max(1, Math.round(seconds * 1000)), Number.MAX_SAFE_INTEGER);
}

const quickLimit = () => Math.min(QUICK_LIMIT_SECONDS * 1000, callLimit());

/**
 * The deadline (epoch milliseconds) of the member call in progress, or null when it was given none. Every member runs to its
 * end without giving way (each gh call is a spawnSync), so one runs at a time and the deadline of that one can live here.
 */
let memberDeadline = null;

/** `limitMs`, cut to what is left before the deadline of the member call in progress; never below 1 ms (a call past it ends at once). */
const withinDeadline = (limitMs) => (memberDeadline === null ? limitMs : Math.max(1, Math.min(limitMs, Math.floor(memberDeadline - Date.now()))));

/**
 * `member` with the deadline of each call kept in `memberDeadline` while it runs: `deadline` of the argument that `contextOf`
 * picks (the first one; for `failure`, the second). A call with no deadline leaves only the limits of each gh call.
 */
function honouringDeadline(member, contextOf = (first) => first) {
  return (...given) => {
    const outer = memberDeadline;
    const deadline = contextOf(...given)?.deadline;
    memberDeadline = Number.isFinite(deadline) ? deadline : null;
    try {
      return member(...given);
    } finally {
      memberDeadline = outer;
    }
  };
}

const gh = (args, cwd, timeout = callLimit()) => run('gh', args, { cwd, timeout: withinDeadline(timeout) });

/** `--hostname <host>` for a `gh api` call to any host but the default one. */
const hostFlags = (host) => (host && host.toLowerCase() !== DEFAULT_HOST ? ['--hostname', host] : []);

const firstLine = (text) => String(text ?? '').trim().split('\n')[0].trim();

/** The JSON in `text`, or undefined when it is not JSON (JSON that says null gives null). */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// What gh printed on standard error, and the kind of error it makes. The first pattern that fits wins; an
// error that fits none is a plain `error`. (A gh that is not installed never gets this far: run() reports it
// with exit code 127.)
const ERROR_KINDS = [
  ['no_change', /no pull requests? found|no open pull requests|could not determine current branch|not on any branch/i],
  ['auth', /gh auth login|authentication|HTTP 401|bad credentials|token .* invalid/i],
];
const GAVE_UP = /ETIMEDOUT/; // how run() reports a call that outlived its limit

/** {kind, message} for a gh call that failed. */
function trouble(result) {
  const text = (result.stderr || '').trim();
  const fitting = ERROR_KINDS.find(([, pattern]) => pattern.test(text));
  const kind = result.code === 127 ? 'missing' : (fitting ? fitting[0] : 'error');
  if (GAVE_UP.test(text)) return { kind, message: 'gh did not answer in time' };
  return { kind, message: firstLine(text) || `gh exited with code ${result.code}` };
}

/** A gh call that answers with one JSON document: {ok: true, data}, or {ok: false, error}. */
function askJson(args, cwd) {
  const result = gh(args, cwd);
  if (result.code !== 0) return { ok: false, error: trouble(result).message };
  const data = parseJson(result.stdout);
  return data === undefined ? { ok: false, error: `gh ${args[0]} gave an answer that is not JSON` } : { ok: true, data };
}

/**
 * Read a list that comes in pages. `askPage(cursor)` gives {error}, or a page with a `next` cursor that is
 * falsy on the last page; the first call gets null. Stops after the last page, after `limit` pages, or at
 * the first error: {pages}, or {error}.
 */
function readPages(askPage, limit) {
  const pages = [];
  let cursor = null;
  do {
    const page = askPage(cursor);
    if (page.error !== undefined) return { error: page.error };
    pages.push(page);
    cursor = page.next;
  } while (cursor && pages.length < limit);
  return { pages };
}

// ==================================================================================== addresses

// Owner and repository names as GitHub allows them; a name made only of dots is a folder, not a name.
const isRepoName = (name) => /^[A-Za-z0-9._-]+$/.test(name) && !/^\.+$/.test(name);

const CHANGE_ADDRESS = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+/;

/** {host, owner, repo} from the address of a change, or null when it names no repository. */
function repositoryOf(change) {
  const found = CHANGE_ADDRESS.exec(change?.url ?? '');
  return found && isRepoName(found[2]) && isRepoName(found[3]) ? { host: found[1], owner: found[2], repo: found[3] } : null;
}

const noRepository = (change) => `cannot tell the repository from the address of the change: ${change?.url ?? '(none)'}`;

/** The path of a repository in the REST API of GitHub. */
const repoPath = (where) => `repos/${where.owner}/${where.repo}`;

// The link of a check into the CI of GitHub: <host>/<owner>/<repo>/actions/runs/<run>, with an attempt and a job
// after it when it has them, or the page of a check run, <host>/<owner>/<repo>/runs/<id> (that id is a job; such
// a link names no run). The pattern is anchored at both ends of the path, so that a query string or a fragment
// cannot pose as a path.
const CHECK_LINK = /^https?:\/\/([^/?#]+)\/([^/?#]+)\/([^/?#]+)\/(?:actions\/runs\/(\d+)(?:\/attempts\/\d+)?(?:\/jobs?\/(\d+))?|runs\/(\d+))(?=[/?#]|$)/;

/** {host, owner, repo, runId, jobId} as a check's link writes them (runId and jobId may be null), or null. */
function readCheckLink(link) {
  const found = CHECK_LINK.exec(link ?? '');
  if (!found) return null;
  const [, host, owner, repo, runNumber, jobNumber, pageNumber] = found;
  return { host, owner, repo, runId: runNumber ?? null, jobId: jobNumber ?? pageNumber ?? null };
}

/** The host of a remote URL: https://, ssh:// and git:// forms, and the scp form (git@host:owner/repo). A path has none. */
function hostOfRemote(remote) {
  const withScheme = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(remote);
  if (withScheme) {
    if (withScheme[1].toLowerCase() === 'file') return null;
    const authority = /^(?:[^/@]*@)?([^/:]+)/.exec(withScheme[2]);
    return authority ? authority[1].toLowerCase() : null;
  }
  const scp = /^(?:[^@/\\:]+@)?([^@/\\:]{2,}):/.exec(remote); // one letter before the colon is a drive, not a host
  return scp ? scp[1].toLowerCase() : null;
}

/** The host of the `origin` remote of the repository in `cwd`, or null. */
function originHost(cwd) {
  const result = git(['remote', 'get-url', 'origin'], { cwd });
  return result.code === 0 ? hostOfRemote(result.stdout.trim()) : null;
}

// ======================================================================================= change

const CHANGE_FIELDS = 'number,url,state,isDraft,headRefOid,headRefName,baseRefName,mergeable,mergeStateStatus,reviewDecision';
const MERGEABLE_WORDS = new Set(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']);

function toChange(pull) {
  return {
    number: pull.number,
    url: pull.url,
    state: pull.state,
    draft: pull.isDraft === true,
    headSha: pull.headRefOid,
    headBranch: pull.headRefName,
    baseBranch: pull.baseRefName,
    mergeable: MERGEABLE_WORDS.has(pull.mergeable) ? pull.mergeable : 'UNKNOWN',
    mergeState: pull.mergeStateStatus || 'UNKNOWN',
    reviewDecision: pull.reviewDecision || null, // gh says "" when no review is required
  };
}

/** The number of a change as the words gh is given: nothing for the current branch's change, else digits only. */
function numberWords(number) {
  if (number === undefined || number === null) return { words: [] };
  const text = String(number);
  if (/^\d+$/.test(text)) return { words: [text] };
  // Anything else could be taken for a flag of gh, or name a branch or an address; it is no number.
  return { error: { kind: 'error', message: `the number of a change is digits only, not "${truncate(text, 40)}"` } };
}

function askPull(cwd, number) {
  const asked = numberWords(number);
  if (asked.error) return { error: asked.error };
  const result = gh(['pr', 'view', ...asked.words, '--json', CHANGE_FIELDS], cwd);
  if (result.code !== 0) return { error: trouble(result) };
  const pull = parseJson(result.stdout);
  if (!isPlainObject(pull)) return { error: { kind: 'error', message: 'gh pr view gave an answer that is not JSON (unparsable)' } };
  return { pull };
}

function change({ cwd, number } = {}) {
  const asked = askPull(cwd, number);
  return asked.error ? { error: asked.error } : toChange(asked.pull);
}

// ======================================================================================= checks

const CHECK_FIELDS = 'name,state,bucket,link,description,completedAt';
const BUCKETS = new Set(['pass', 'fail', 'pending', 'cancel', 'skipping']);

// How GitHub names the outcome of a check, and the bucket each name falls in. Anything not listed (QUEUED,
// IN_PROGRESS, WAITING, a state invented tomorrow) is still pending: a wait that stays too long is safer than a
// green that was never earned.
const BUCKET_OF_STATE = new Map([
  ['SUCCESS', 'pass'],
  ['NEUTRAL', 'pass'],
  ['SKIPPED', 'skipping'],
  ['CANCELLED', 'cancel'],
  ['FAILURE', 'fail'],
  ['ERROR', 'fail'],
  ['TIMED_OUT', 'fail'],
  ['ACTION_REQUIRED', 'fail'],
  ['STARTUP_FAILURE', 'fail'],
]);

/** The bucket gh gave when it is one of the five; else the one of the state. */
function bucketOf(given, state) {
  if (BUCKETS.has(given)) return given;
  return BUCKET_OF_STATE.get(String(state ?? '').toUpperCase()) ?? 'pending';
}

const NEVER_COMPLETED = /^0001-01-01/; // what gh prints as the completion time of a check that has not finished

/** A Check from the pieces GitHub gives; empty pieces are left out. */
function toCheck({ name, state, bucket, link, description, completedAt }) {
  const check = { name, bucket: bucketOf(bucket, state) };
  if (link) check.link = link;
  if (description) check.description = description;
  if (completedAt && !NEVER_COMPLETED.test(completedAt)) check.completedAt = completedAt;
  return check;
}

const NO_CHECKS = /no (?:required )?checks reported/i;

/** The checks in what gh printed, or null when that is no JSON list. gh exits 1 or 8 for failed or pending checks and prints the list all the same. */
function readCheckList(printed) {
  const text = printed.trim();
  const list = text.startsWith('[') ? parseJson(text) : undefined;
  return Array.isArray(list) ? list.filter(isPlainObject).map(toCheck) : null;
}

/** One `gh pr checks` call, as {checks}, or {error}. */
function askChecks(cwd, number, requiredOnly) {
  const args = ['pr', 'checks', String(number), '--json', CHECK_FIELDS, ...(requiredOnly ? ['--required'] : [])];
  const result = gh(args, cwd);
  const listed = readCheckList(result.stdout);
  if (listed) return { checks: listed };
  if (NO_CHECKS.test(result.stderr)) return { checks: [] };
  return { error: result.code === 0 ? 'gh pr checks gave an answer that is not a list' : trouble(result).message };
}

function checks({ cwd, change: pull }) {
  const all = askChecks(cwd, pull.number, false);
  if (all.error !== undefined) return { ok: false, error: all.error };
  // Of no checks none is required. A lookup of the required ones that fails (other than "no required checks reported",
  // which askChecks reads as none) is no snapshot: an empty list would make the core gate on every check, optional ones too.
  if (all.checks.length === 0) return { ok: true, all: [], required: [] };
  const required = askChecks(cwd, pull.number, true);
  if (required.error !== undefined) return { ok: false, error: `the required checks could not be read: ${required.error}` };
  return { ok: true, all: all.checks, required: required.checks };
}

// ====================================================================================== failure

const FAILURE_KIND = 'GitHub Actions';
const NO_LOG_NOTE = 'log not available yet; open the link';
const ANNOTATION_LIMIT = 6;
const ANNOTATION_WIDTH = 180;
const EXIT_CODE_ANNOTATION = /^Process completed with exit code/; // every failed step says it, and it says nothing

/**
 * Where the log of a check is fetched from: the host of the change, and the repository its link names. A link
 * is set by whoever may post a status, so it is believed only when it names the host of the change and a
 * repository with a plain name; otherwise null, and nothing is fetched.
 */
function logPlace(link, change) {
  const home = repositoryOf(change);
  if (!home || link.host.toLowerCase() !== home.host.toLowerCase()) return null;
  return isRepoName(link.owner) && isRepoName(link.repo) ? { host: home.host, owner: link.owner, repo: link.repo } : null;
}

/** Write the log of a job (or, with no job, the failed jobs of a run) to `file`; false when there is none. */
function fetchLog({ cwd, place, link, file }) {
  const attempts = [];
  if (link.jobId) attempts.push(['api', ...hostFlags(place.host), `${repoPath(place)}/actions/jobs/${link.jobId}/logs`]);
  if (link.runId) attempts.push(['run', 'view', link.runId, '--log-failed', ...(link.jobId ? ['--job', link.jobId] : [])]);
  for (const args of attempts) {
    const result = runToFile('gh', args, file, { cwd, timeout: withinDeadline(callLimit()) });
    if (result.code === 0 && fs.statSync(file).size > 0) return true;
  }
  fs.rmSync(file, { force: true }); // an error body or nothing at all: not a log
  return false;
}

/** The failure annotations of a check run as "path:line message" texts: the cheapest precise signal there is. */
function failureAnnotations({ cwd, place, checkRunId }) {
  const asked = askJson(['api', ...hostFlags(place.host), `${repoPath(place)}/check-runs/${checkRunId}/annotations?per_page=50`], cwd);
  if (!asked.ok || !Array.isArray(asked.data)) return [];
  return asked.data
    .filter((note) => note.annotation_level === 'failure' && !EXIT_CODE_ANNOTATION.test(note.message || ''))
    .slice(0, ANNOTATION_LIMIT)
    .map((note) => `${note.path}${note.start_line ? `:${note.start_line}` : ''} ${truncate(firstLine(note.message), ANNOTATION_WIDTH)}`);
}

function failure(check, { cwd, change: pull, dir, digest } = {}) {
  const link = readCheckLink(check.link);
  const place = link && logPlace(link, pull);
  if (!place) return null; // not a link we may follow: the core describes the check from its name and description

  const file = path.join(dir, link.jobId ? `actions-job-${link.jobId}.log` : `actions-run-${link.runId}.log`);
  const fetched = fetchLog({ cwd, place, link, file });
  const digested = fetched ? (digest ?? digestFile)(file, { name: check.name }) : null;
  return {
    name: check.name,
    link: check.link,
    kind: FAILURE_KIND,
    signature: digested ? digested.signature : sha1(`${check.name}\n${check.description ?? ''}`).slice(0, 10),
    logFile: fetched ? file : null,
    failedTasks: digested?.failedTasks ?? [],
    annotations: link.jobId ? failureAnnotations({ cwd, place, checkRunId: link.jobId }) : [],
    excerpt: digested?.excerpt ?? [],
    notes: fetched ? [] : [NO_LOG_NOTE],
  };
}

// ======================================================================================== rerun

const sameText = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * What a rerun may do with a check: {runId} when its link names a run of the repository of the change, else
 * {reason} it is left alone. A link is set by whoever may post a status, and `gh run rerun <id>` acts on the
 * repository of the working folder, so a run number from a link into another host or repository is not taken.
 * (The names in the address of the change were checked when it was read; names equal to them are plain names.)
 */
function runOfCheck(check, home) {
  const link = readCheckLink(check.link);
  if (!link) return { reason: 'its link is not a GitHub Actions run' };
  if (!link.runId) return { reason: 'its link names a job and no run' };
  if (!home) return { reason: 'the address of the change names no repository' };
  const ours = sameText(link.host, home.host) && sameText(link.owner, home.owner) && sameText(link.repo, home.repo);
  return ours ? { runId: link.runId } : { reason: 'its link names another host or repository than the change' };
}

function rerun({ cwd, change: pull, checks: given = [] }) {
  if (given.length === 0) return { ok: false, lines: ['no checks to rerun'] };
  const home = repositoryOf(pull);
  const runIds = new Set();
  const left = new Set(); // one line for each check that is not rerun
  for (const check of given) {
    const verdict = runOfCheck(check, home);
    if (verdict.runId) runIds.add(verdict.runId);
    else left.add(`  ${oneLine(check.name, 80)}: not rerun, ${verdict.reason}`);
  }
  const lines = [];
  let asked = 0;
  for (const id of runIds) {
    const result = gh(['run', 'rerun', id, '--failed'], cwd);
    if (result.code === 0) asked++;
    lines.push(`  run ${id}: ${result.code === 0 ? 'rerun requested' : trouble(result).message}`);
  }
  return { ok: asked > 0, lines: [...lines, ...left] };
}

// ======================================================================================= GraphQL

/** The arguments for GraphQL variables: text goes raw (-f), a number typed (-F); a variable that is not set is left out. */
const fieldArgs = (variables) =>
  Object.entries(variables)
    .filter(([, value]) => value !== undefined && value !== null)
    .flatMap(([name, value]) => [typeof value === 'number' ? '-F' : '-f', `${name}=${value}`]);

/** Why a GraphQL call gave no data, as a sentence; null when it gave some. `answer` is the JSON object it printed, or undefined. */
function graphqlProblem(result, answer) {
  const reasons = Array.isArray(answer?.errors) ? answer.errors.map((e) => e?.message ?? String(e)) : [];
  if (reasons.length > 0) return reasons.join('; ');
  if (answer === undefined) return result.code === 0 ? 'gh api graphql gave an answer that is not JSON' : trouble(result).message;
  return result.code === 0 ? null : trouble(result).message;
}

/** One GraphQL call: {ok: true, data}, or {ok: false, error}. */
function graphql({ cwd, host, query, variables = {} }) {
  const result = gh(['api', 'graphql', ...hostFlags(host), '-f', `query=${query}`, ...fieldArgs(variables)], cwd);
  const printed = parseJson(result.stdout);
  const answer = isPlainObject(printed) ? printed : undefined;
  const problem = graphqlProblem(result, answer);
  return problem === null ? { ok: true, data: answer.data } : { ok: false, error: problem };
}

// A long thread is read from its newest comments (`last`), because the core decides whose turn it is. Its opener, who
// decides whether the thread counts at all, may not be among them, so it is asked for on its own (the alias `opener`).
const THREADS_QUERY = `
query ($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviews(last: 30) {
        nodes { databaseId state body submittedAt url author { login __typename } }
      }
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine
          comments(last: 50) {
            nodes { url body createdAt author { login __typename } }
          }
          opener: comments(first: 1) {
            nodes { url body createdAt author { login __typename } }
          }
        }
      }
    }
  }
}`;

const REPLY_MUTATION = `
mutation ($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $thread, body: $body}) {
    comment { url }
  }
}`;

const RESOLVE_MUTATION = `
mutation ($thread: ID!) {
  resolveReviewThread(input: {threadId: $thread}) { thread { id isResolved } }
}`;

// Threads come 100 to a page and the reading stops at 10 pages: a change with more than 1000 threads shows its first 1000.
const THREAD_PAGE_LIMIT = 10;
const GHOST = 'ghost'; // what GitHub shows for an account that no longer exists
const REVIEW_STATES_THAT_ASK = new Set(['CHANGES_REQUESTED', 'COMMENTED']); // the others (APPROVED, DISMISSED, PENDING) ask for nothing

const isBot = (account) => Boolean(account) && (account.__typename === 'Bot' || /\[bot\]$/i.test(account.login ?? ''));

/** True when two nodes are one comment: the same address, or (when one has none) the same author, time and text. */
const sameComment = (a, b) => (a.url && b.url ? a.url === b.url : a.createdAt === b.createdAt && a.body === b.body && a.author?.login === b.author?.login);

/**
 * The comments of a thread, the opener first. The newest comments (the window) hold the opener only in a thread
 * of up to fifty; an answer that came without the opener (no alias) keeps the first comment it has.
 */
function commentsOf(node) {
  const window = node.comments?.nodes ?? [];
  const opener = node.opener?.nodes?.[0];
  if (!opener) return window;
  return [opener, ...window.filter((c) => !sameComment(c, opener))];
}

function toThread(node) {
  const comments = commentsOf(node);
  return {
    id: node.id,
    path: node.path ?? null,
    line: node.line || node.originalLine || null,
    resolved: node.isResolved === true,
    outdated: node.isOutdated === true,
    url: comments[0]?.url ?? '',
    comments: comments.map((c) => ({ author: c.author?.login ?? GHOST, authorIsBot: isBot(c.author), body: c.body ?? '', at: c.createdAt })),
  };
}

/** The reviews that say something and ask for something, from other people than the viewer. */
function reviewsThatAsk(nodes, viewer) {
  return nodes
    .filter((r) => REVIEW_STATES_THAT_ASK.has(r.state) && (r.body ?? '').trim() !== '' && r.author && r.author.login !== viewer)
    .map((r) => ({ id: String(r.databaseId), state: r.state, author: r.author.login, authorIsBot: isBot(r.author), body: r.body, url: r.url, at: r.submittedAt }));
}

/** One page of the threads of a change: {viewer, reviews, threads, next}, or {error}. */
function askThreadPage(cwd, where, number, cursor) {
  const asked = graphql({ cwd, host: where.host, query: THREADS_QUERY, variables: { owner: where.owner, repo: where.repo, number, cursor } });
  if (!asked.ok) return { error: asked.error };
  const pullRequest = asked.data?.repository?.pullRequest;
  if (!pullRequest) return { error: `change #${number} not found in ${where.owner}/${where.repo}` };
  const more = pullRequest.reviewThreads?.pageInfo;
  return {
    viewer: asked.data.viewer?.login ?? null,
    reviews: pullRequest.reviews?.nodes ?? [],
    threads: pullRequest.reviewThreads?.nodes ?? [],
    next: more?.hasNextPage ? more.endCursor : null,
  };
}

function threads({ cwd, change: pull }) {
  const where = repositoryOf(pull);
  if (!where) return { ok: false, error: noRepository(pull) };
  const read = readPages((cursor) => askThreadPage(cwd, where, pull.number, cursor), THREAD_PAGE_LIMIT);
  if (read.error !== undefined) return { ok: false, error: read.error };
  const [first] = read.pages; // the reviews and the viewer are the same on every page: take them from the first
  return {
    ok: true,
    viewer: first.viewer,
    threads: read.pages.flatMap((page) => page.threads).map(toThread),
    reviews: reviewsThatAsk(first.reviews, first.viewer),
  };
}

function reply({ cwd, change: pull, threadId, body }) {
  const where = repositoryOf(pull);
  if (!where) return { ok: false, error: noRepository(pull) };
  const asked = graphql({ cwd, host: where.host, query: REPLY_MUTATION, variables: { thread: threadId, body } });
  if (!asked.ok) return asked;
  return { ok: true, url: asked.data?.addPullRequestReviewThreadReply?.comment?.url };
}

function resolve({ cwd, change: pull, threadId }) {
  const where = repositoryOf(pull);
  if (!where) return { ok: false, error: noRepository(pull) };
  const asked = graphql({ cwd, host: where.host, query: RESOLVE_MUTATION, variables: { thread: threadId } });
  return asked.ok ? { ok: true } : asked;
}

// ======================================================================================== access

const WRITE_ROLES = new Set(['admin', 'maintain', 'write']);
const READ_ROLES = new Set(['read', 'triage', 'none']);

function access({ cwd, change: pull, login }) {
  const where = repositoryOf(pull);
  if (!where) return 'unknown';
  const asked = askJson(['api', ...hostFlags(where.host), `${repoPath(where)}/collaborators/${encodeURIComponent(login)}/permission`], cwd);
  if (!asked.ok) return 'unknown';
  // `permission` is the coarse level, `role_name` the finer one (maintain and triage show only there).
  const roles = [asked.data?.permission, asked.data?.role_name].map((role) => (typeof role === 'string' ? role.toLowerCase() : ''));
  if (roles.some((role) => WRITE_ROLES.has(role))) return 'write';
  if (roles.some((role) => READ_ROLES.has(role))) return 'read';
  return 'unknown';
}

// =================================================================================== baseChecks

const RUNS_PER_PAGE = 100;
const RUN_PAGE_LIMIT = 10;
const STATUSES_PER_PAGE = 100;

const encodeBranch = (branch) => branch.split('/').map(encodeURIComponent).join('/');

/** One page of the check runs of a commit: {runs, next}, or {error}. The cursor is the number of the page; null is the first. */
function askCheckRunPage(cwd, where, commit, cursor) {
  const number = cursor ?? 1;
  const paging = `per_page=${RUNS_PER_PAGE}${number > 1 ? `&page=${number}` : ''}`;
  const asked = askJson(['api', ...hostFlags(where.host), `${repoPath(where)}/commits/${commit}/check-runs?${paging}`], cwd);
  if (!asked.ok) return { error: asked.error };
  const runs = asked.data?.check_runs ?? [];
  const moreToCome = runs.length === RUNS_PER_PAGE && number * RUNS_PER_PAGE < (asked.data.total_count ?? 0);
  return { runs, next: moreToCome ? number + 1 : null };
}

const checkOfRun = (checkRun) =>
  toCheck({
    name: checkRun.name,
    state: checkRun.status === 'completed' ? checkRun.conclusion : 'IN_PROGRESS',
    link: checkRun.html_url ?? checkRun.details_url,
    description: checkRun.output?.title,
    completedAt: checkRun.completed_at,
  });

const checkOfStatus = (status) => toCheck({ name: status.context, state: status.state, link: status.target_url, description: status.description });

function baseChecks({ cwd, change: pull }) {
  const where = repositoryOf(pull);
  if (!where) return { ok: false, error: noRepository(pull) };
  const commit = encodeBranch(pull.baseBranch);
  const runPages = readPages((cursor) => askCheckRunPage(cwd, where, commit, cursor), RUN_PAGE_LIMIT);
  if (runPages.error !== undefined) return { ok: false, error: runPages.error };
  const statuses = askJson(['api', ...hostFlags(where.host), `${repoPath(where)}/commits/${commit}/status?per_page=${STATUSES_PER_PAGE}`], cwd);
  if (!statuses.ok) return statuses;
  return {
    ok: true,
    checks: [...runPages.pages.flatMap((page) => page.runs).map(checkOfRun), ...(statuses.data?.statuses ?? []).map(checkOfStatus)],
  };
}

// ======================================================================================== detect

/** True when gh works and the origin of the repository is on github.com, or on a host that gh is logged in to. */
function detect({ cwd } = {}) {
  if (gh(['--version'], cwd, quickLimit()).code !== 0) return false;
  const host = originHost(cwd);
  if (!host) return false; // no origin, or one that is a folder: no host to ask about
  if (host === DEFAULT_HOST) return true;
  return gh(['auth', 'status', '--hostname', host], cwd, quickLimit()).code === 0;
}

function doctor({ cwd } = {}) {
  const version = gh(['--version'], cwd, quickLimit());
  if (version.code !== 0) return [{ ok: false, text: 'gh is not installed or not on PATH (see https://cli.github.com)' }];
  const host = originHost(cwd) ?? DEFAULT_HOST;
  // Always for one host: a bare `gh auth status` fails when the login of any other host has gone stale.
  const auth = gh(['auth', 'status', '--hostname', host], cwd, quickLimit());
  return [
    { ok: true, text: `gh on PATH: ${firstLine(version.stdout)}` },
    auth.code === 0 ? { ok: true, text: `gh is logged in to ${host}` } : { ok: false, text: `gh auth status: ${firstLine(auth.stderr) || firstLine(auth.stdout)}` },
  ];
}

// ============================================================================ commands that watch CI

/**
 * The gh commands that hold the conversation until CI ends: the guard keeps them out of an armed loop, which waits with
 * `cikit wait` instead. Each is tried against one simple command, past any `VAR=value` in front. A one-off read such as
 * `gh run view 7 --log-failed` is not here; a loop or a sleep around any command is the guard's own rule.
 */
const waitCommands = [/^gh\s+run\s+watch\b/, /^gh\s+pr\s+checks\b.*\s--watch\b/];

const members = { detect, change, checks, rerun, threads, reply, resolve, access, baseChecks, doctor };
const bounded = Object.fromEntries(Object.entries(members).map(([name, member]) => [name, honouringDeadline(member)]));

export default { id: 'github', ...bounded, failure: honouringDeadline(failure, (check, context) => context), waitCommands };
