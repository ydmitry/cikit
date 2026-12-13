// Review threads: which of them wait on the author of the change, what the agent may do about them
// (reply, resolve within the policy `threads.resolve`, acknowledge a review summary), and the text that lists them.
//
// Everything a reviewer wrote is text of someone else, and an agent reads what is printed here. So every body stands
// inside a fence (lib/text.mjs), and every other value of the provider is made one line before it is printed.
// Who may be believed is a question of access: a thread or review counts unless its first author is on
// `threads.ignore_authors` or the provider says the author can only read the repository. Such an author is listed, and
// not counted; an author whose access the provider cannot tell counts, with a note, and so do a bot and the viewer.
// Whose turn a thread is looks only at comments of the viewer and of authors who count, so a reader or an ignored
// author cannot hand a thread back by commenting.
import { DEFAULTS } from './config.mjs';
import { askProvider, reasonOf } from './provider.mjs';
import { loadState, saveState } from './state.mjs';
import { fenced } from './text.mjs';
import { UsageError, isPlainObject, oneLine, truncate } from './util.mjs';

/** Said of an author whose access the provider could not tell (and of one it did not name at all). */
const ACCESS_UNKNOWN = "author's access unknown";
const READ_ONLY = 'the author has read access only, so this is not counted';
const NO_COMMENTS = 'the thread has no comments';
/** The states of a review that ask something of the author of the change; the others (an approval and the like) do not. */
const ASKING_STATES = new Set(['changes_requested', 'commented']);
/** What is printed for an account that has no name in the answer. */
const NAMELESS = 'unknown';
/** The default of `threads.body_chars`, and the longest piece of a body that is put on one line of the fence. */
const BODY_CHARS = 400;
const WRAP_AT = 200;
/** How many comments of one thread are printed (the first and the last two when there are more). */
const COMMENTS_SHOWN = 3;
/** How many acknowledged reviews are remembered, the newest ones; a provider reads only its latest reviews anyway. */
const SEEN_LIMIT = 200;
const ID_MAX = 200;

const isObject = (value) => value !== null && typeof value === 'object';
const asText = (value) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value));

// ====================================================================================== ids from the agent

// One word: no whitespace, no control, invisible or unassigned character, and not an option (no leading dash).
const ID_SHAPE = /^[^\s\p{C}-][^\s\p{C}]*$/u;

/**
 * Why `id` cannot be the id of a thread or review, or null when it can. An id comes from the agent's command line and goes to
 * the provider and onto a line of output, so it is one word that does not begin with a dash. `kind` names it in the message.
 */
export function threadIdProblem(id, kind = 'thread id') {
  if (typeof id === 'string' && id.length <= ID_MAX && ID_SHAPE.test(id)) return null;
  return `not a ${kind}: ${JSON.stringify(oneLine(typeof id === 'string' ? id : String(id), 40))} (one word of at most ${ID_MAX} characters that does not begin with a dash)`;
}

// ======================================================================================== the settings

/** The logins of a list setting, lower case; a value that is no list gives the default list, and an entry that is no text is skipped. */
const loginsOf = (value, fallback) => new Set((Array.isArray(value) ? value : fallback).filter((name) => typeof name === 'string').map((name) => name.toLowerCase()));

/** The settings of `threads` as the rules this file works by; a value of the wrong type leaves the default. */
function rulesOf(cfg) {
  const section = isPlainObject(cfg?.threads) ? cfg.threads : {};
  return {
    policy: section.resolve,
    bots: loginsOf(section.bots, DEFAULTS.threads.bots),
    ignored: loginsOf(section.ignore_authors, DEFAULTS.threads.ignore_authors),
    bodyChars: Number.isInteger(section.body_chars) && section.body_chars > 0 ? section.body_chars : BODY_CHARS,
  };
}

const sameLogin = (a, b) => a !== '' && b !== '' && a.toLowerCase() === b.toLowerCase();

/** True when the login is named in `threads.bots`, with or without the suffix that an app account carries. */
function namedAsBot(login, rules) {
  const lower = login.toLowerCase();
  return rules.bots.has(lower) || rules.bots.has(lower.replace(/\[bot\]$/, ''));
}

// ============================================================================= reading the provider

/** `authorIsBot` as the provider gave it: true, false, or undefined when it did not say. */
const botFlag = (raw) => (typeof raw.authorIsBot === 'boolean' ? raw.authorIsBot : undefined);

/** One comment as the core uses it; whatever the provider left out becomes an empty text. */
const readComment = (raw) => ({ author: asText(raw.author), authorIsBot: botFlag(raw), body: asText(raw.body), at: asText(raw.at) });

/** One thread of the provider's answer, or null for an entry that cannot be told apart or answered (it has no id). */
function readThread(raw) {
  if (!isObject(raw) || asText(raw.id) === '') return null;
  return {
    id: asText(raw.id),
    path: asText(raw.path) || null,
    line: Number.isInteger(raw.line) ? raw.line : null,
    resolved: raw.resolved === true,
    outdated: raw.outdated === true,
    url: asText(raw.url),
    comments: (Array.isArray(raw.comments) ? raw.comments : []).filter(isObject).map(readComment),
  };
}

/** One review of the provider's answer, or null for an entry with no id. */
function readReview(raw) {
  if (!isObject(raw) || asText(raw.id) === '') return null;
  return { id: asText(raw.id), state: asText(raw.state), author: asText(raw.author), authorIsBot: botFlag(raw), body: asText(raw.body), url: asText(raw.url), at: asText(raw.at) };
}

/** What the provider says about the threads of a change: {ok: true, viewer, threads, reviews} (cleaned up), or {ok: false, error}. */
async function readFromProvider({ root, provider, change }) {
  if (typeof provider?.threads !== 'function') return { ok: false, error: 'this provider cannot list review threads' };
  const called = await askProvider(provider, 'threads', { cwd: root, change });
  if (called.thrown) return { ok: false, error: called.thrown };
  const answer = called.value;
  if (!isObject(answer)) return { ok: false, error: `provider ${oneLine(provider.id)} gave no answer in threads()` };
  if (answer.ok !== true) return { ok: false, error: reasonOf(answer.error ?? 'the provider could not read the threads') };
  if (!Array.isArray(answer.threads)) return { ok: false, error: `provider ${oneLine(provider.id)} gave no list of threads in threads()` };
  return {
    ok: true,
    viewer: asText(answer.viewer),
    threads: answer.threads.map(readThread).filter(Boolean),
    reviews: (Array.isArray(answer.reviews) ? answer.reviews : []).map(readReview).filter(Boolean),
  };
}

/**
 * A function that gives the access of a login ('write', 'read' or 'unknown'). The provider is asked once for each login
 * for as long as the function lives, which is one command; a provider without `access`, a call that fails and an
 * answer that is neither 'write' nor 'read' all give 'unknown'.
 */
function accessAsker({ root, provider, change }) {
  const answers = new Map();
  return async (login) => {
    if (answers.has(login)) return answers.get(login);
    let access = 'unknown';
    if (typeof provider?.access === 'function') {
      const called = await askProvider(provider, 'access', { cwd: root, change, login });
      if (called.thrown === undefined && (called.value === 'write' || called.value === 'read')) access = called.value;
    }
    answers.set(login, access);
    return access;
  };
}

// ============================================================================ who wrote it, who counts

/**
 * True when the author of a comment or review, `{author, authorIsBot}`, is a bot: the provider says so, or says
 * nothing either way and the login is in `threads.bots`. A person who picked a login of that list is not a bot.
 */
const isBot = ({ author: login, authorIsBot: flag }, rules) => flag === true || (flag === undefined && login !== '' && namedAsBot(login, rules));

/**
 * What is known of the author of a comment or review: {bot, ignored, self, access}. `self` is the viewer. `access` is asked only of a person who is not
 * ignored and not the viewer (whose own threads count whatever its access, as for the author of a fork), and only when
 * `needed`; it is null for everyone else.
 */
async function authorOf(person, needed, { rules, viewer, askAccess }) {
  const login = person.author;
  const named = login !== '';
  const self = sameLogin(login, viewer);
  const bot = isBot(person, rules);
  const ignored = named && rules.ignored.has(login.toLowerCase());
  let access = null;
  if (!bot && !ignored && !self && needed) access = named ? await askAccess(login) : 'unknown';
  return { bot, ignored, self, access };
}

/** True when what an author writes counts: not ignored, and not a person who can only read. */
const counts = (who) => !who.ignored && who.access !== 'read';

/**
 * Whose turn a thread is, by its newest comment of someone who matters: the viewer's own, or an author who counts. The
 * viewer's gives 'viewer' (the reviewer's turn), another's 'author'; no comment of either gives 'nobody'. A comment of
 * a reader or of an ignored author is passed over, so one cannot hand a thread back by writing under it. Access is asked
 * only of the authors met on the way, newest first.
 */
async function turnOf(comments, context) {
  for (let at = comments.length - 1; at >= 0; at -= 1) {
    if (sameLogin(comments[at].author, context.viewer)) return 'viewer';
    if (counts(await authorOf(comments[at], true, context))) return 'author';
  }
  return 'nobody';
}

/** The note that goes with an author's access: what a reader must know before believing this. */
const noteOf = (access) => (access === 'unknown' ? ACCESS_UNKNOWN : access === 'read' ? READ_ONLY : null);

/**
 * One thread with what the core decides about it. It counts when its opener (the first comment) counts. `waiting`: it
 * waits on the author of the change (unresolved, not outdated, the opener not ignored, and the turn is not the viewer's;
 * a thread nobody who matters has spoken in is listed too). `actionable`: it is waiting and it counts. `awaitingReviewer`:
 * it counts and the turn is the viewer's. A thread with no comments is listed with a note and counts for nothing.
 */
async function describeThread(thread, context) {
  const empty = thread.comments.length === 0;
  const first = thread.comments[0];
  const opener = empty ? { bot: false, ignored: false, self: false, access: null } : await authorOf(first, !thread.resolved, context);
  const turn = thread.resolved || empty || opener.ignored ? 'nobody' : await turnOf(thread.comments, context);
  const countable = !empty && counts(opener);
  const waiting = !thread.resolved && !thread.outdated && !opener.ignored && turn !== 'viewer';
  return {
    id: thread.id,
    path: thread.path,
    line: thread.line,
    resolved: thread.resolved,
    outdated: thread.outdated,
    author: first?.author || NAMELESS,
    bot: opener.bot,
    ignored: opener.ignored,
    access: opener.access,
    note: empty ? NO_COMMENTS : noteOf(opener.access),
    url: thread.url,
    commentCount: thread.comments.length,
    waiting,
    actionable: waiting && countable,
    awaitingReviewer: !thread.resolved && turn === 'viewer' && countable,
    comments: thread.comments.map(({ author: by, body, at }) => ({ author: by || NAMELESS, body, at })),
  };
}

/** One review with what the core decides about it. One that is acknowledged is `seen`; a bot's is never counted. */
async function describeReview(review, context) {
  const seen = context.seen.has(review.id);
  const author = await authorOf(review, !seen, context);
  const waiting = !seen && !author.bot;
  return {
    id: review.id,
    state: review.state,
    author: review.author,
    bot: author.bot,
    access: author.access,
    note: noteOf(author.access),
    body: review.body,
    url: review.url,
    at: review.at,
    seen,
    waiting,
    actionable: waiting && author.access !== 'read',
  };
}

/** The counts that `cikit next` and the first line of the list use. A thread or review that is not counted is in `notCounted`. */
function countsOf(threads, reviews) {
  const tally = (list, test) => list.filter(test).length;
  const actionableThreads = tally(threads, (t) => t.actionable);
  const summaries = tally(reviews, (r) => r.actionable);
  return {
    actionable: actionableThreads + summaries,
    actionableThreads,
    human: tally(threads, (t) => t.actionable && !t.bot),
    bot: tally(threads, (t) => t.actionable && t.bot),
    awaitingReviewer: tally(threads, (t) => t.awaitingReviewer),
    outdatedUnresolved: tally(threads, (t) => !t.resolved && t.outdated),
    resolved: tally(threads, (t) => t.resolved),
    summaries,
    notCounted: tally(threads, (t) => t.waiting && !t.actionable && t.commentCount > 0) + tally(reviews, (r) => r.waiting && !r.actionable),
  };
}

/**
 * The threads and reviews of a change, with what waits on its author.
 * `{root, cfg, provider, change, st}` -> `{ok: true, viewer, threads, reviews, counts}` or `{ok: false, error}`.
 * `st` is the state of the branch: the reviews acknowledged in it (`reviews_seen`) are not asked about again.
 * This is the function `cikit next` takes as its `readThreads`; its `counts` carry the fields that decision reads.
 */
export async function listThreads({ root, cfg, provider, change, st }) {
  const read = await readFromProvider({ root, provider, change });
  if (!read.ok) return read;
  const rules = rulesOf(cfg);
  const context = { rules, viewer: read.viewer, seen: new Set((Array.isArray(st?.reviews_seen) ? st.reviews_seen : []).map(String)), askAccess: accessAsker({ root, provider, change }) };

  const threads = [];
  for (const thread of read.threads) threads.push(await describeThread(thread, context));
  const reviews = [];
  for (const review of read.reviews) {
    // A review needs a state that asks something, a body and an author who is not the viewer; one of an ignored author is not wanted at all.
    const worthy = ASKING_STATES.has(review.state.trim().toLowerCase()) && review.body.trim() !== '' && review.author !== '' && !sameLogin(review.author, read.viewer) && !rules.ignored.has(review.author.toLowerCase());
    if (worthy) reviews.push(await describeReview(review, context));
  }
  return { ok: true, viewer: read.viewer, threads, reviews, counts: countsOf(threads, reviews) };
}

/** The function `decide` takes as its `readThreads` for this provider, or null when the provider cannot list threads. */
export const threadReaderOf = (provider) => (typeof provider?.threads === 'function' ? listThreads : null);

// ==================================================================================== the text of a list

/** The lines of a body as the fence takes them: cut at `limit` characters, split into lines, a long line wrapped. */
function bodyLines(body, limit) {
  return truncate(asText(body).trim(), limit)
    .split(/\r\n|[\n\r]/)
    .flatMap((line) => line.match(new RegExp(`.{1,${WRAP_AT}}`, 'gsu')) ?? []);
}

/** The fence of one comment; a comment with no text is said to be empty. */
function commentLines(comment, limit) {
  const who = oneLine(comment.author, 80);
  const inFence = fenced(bodyLines(comment.body, limit), `comment by @${who}`, { indent: '    ' });
  return inFence.length > 0 ? inFence : [`    @${who}: (empty)`];
}

/** One thread: its line, a note when its author's access needs one, and the first and the last two comments. */
function threadLines(thread, number, limit) {
  const where = thread.path === null ? '(no file)' : `${oneLine(thread.path, 200)}${thread.line ? `:${thread.line}` : ''}`;
  const marks = `${thread.outdated ? ' OUTDATED' : ''}${thread.awaitingReviewer ? ' AWAITING REVIEWER' : ''}${thread.ignored ? ' IGNORED' : ''}`;
  const link = thread.url ? `  ${oneLine(thread.url, 300)}` : '';
  const lines = [`[${number}] ${oneLine(thread.id, ID_MAX)}  ${where}  by @${oneLine(thread.author, 80)} (${thread.bot ? 'bot' : 'human'})${marks}${link}`];
  if (thread.note) lines.push(`    note: ${thread.note}`);
  const comments = thread.comments.length > COMMENTS_SHOWN ? [thread.comments[0], null, ...thread.comments.slice(-2)] : thread.comments;
  for (const comment of comments) {
    if (comment === null) lines.push(`    (${thread.comments.length - COMMENTS_SHOWN} more comment(s))`);
    else lines.push(...commentLines(comment, limit));
  }
  return lines;
}

/**
 * One review summary. Its line (`[R] <id> @<author> <state>: `) begins the first line of its fence, so the whole summary,
 * what a reviewer wrote and who is said to have written it, stands inside one fence.
 */
function reviewLines(review, limit) {
  const indent = '  ';
  const head = `[R] ${oneLine(review.id, ID_MAX)} @${oneLine(review.author, 80)} ${oneLine(review.state, 40)}: `;
  const inFence = fenced(bodyLines(review.body, limit), `review ${oneLine(review.id, 40)} by @${oneLine(review.author, 40)}`, { indent });
  const lines = review.note ? [`${indent}note: ${review.note}`] : [];
  if (inFence.length === 0) return [...lines, `${indent}${head}(empty)`];
  inFence[1] = `${indent}${head}${inFence[1].slice(indent.length)}`;
  return [...lines, ...inFence];
}

/**
 * The list as text: the counts and the policy, then the threads that wait on the author (with `all`: every unresolved
 * thread), then the review summaries not yet acknowledged (with `all`: a bot's too).
 */
export function renderThreads(res, cfg, change, { all = false } = {}) {
  const rules = rulesOf(cfg);
  const c = res.counts;
  const skipped = c.notCounted > 0 ? `, ${c.notCounted} not counted (author has read access only)` : '';
  const lines = [
    `THREADS pr=#${oneLine(change.number, 20)}: ${c.actionableThreads} actionable (${c.human} human, ${c.bot} bot), ${c.awaitingReviewer} awaiting reviewer, ${c.outdatedUnresolved} outdated, ${c.resolved} resolved${skipped}; resolve policy: ${oneLine(rules.policy ?? '', 40)}`,
  ];
  const threads = res.threads.filter((t) => (all ? !t.resolved : t.waiting));
  threads.forEach((thread, i) => lines.push(...threadLines(thread, i + 1, rules.bodyChars)));
  const summaries = res.reviews.filter((r) => !r.seen && (all || !r.bot));
  if (summaries.length > 0) {
    lines.push('REVIEW SUMMARIES (comments on the whole change, with no thread to resolve; once one is handled, run: cikit threads ack <id>)');
    for (const review of summaries) lines.push(...reviewLines(review, rules.bodyChars));
  }
  if (threads.length === 0 && summaries.length === 0) lines.push('no thread or review summary is waiting on you');
  return lines.join('\n');
}

// ========================================================================================= reply, resolve

/** The answer of a reply or resolve as {ok: true, url?} or {ok: false, error}; only `ok: true` is a success. */
function outcomeOf(called, member) {
  if (called.thrown) return { ok: false, error: called.thrown };
  const answer = called.value;
  if (isObject(answer) && answer.ok === true) return typeof answer.url === 'string' && answer.url !== '' ? { ok: true, url: oneLine(answer.url, 300) } : { ok: true };
  return { ok: false, error: reasonOf(isObject(answer) && answer.error !== undefined ? answer.error : `the provider did not confirm the ${member}`) };
}

/**
 * Reply to a thread: `{root, provider, change, threadId, body}` -> `{ok: true, url?}` or `{ok: false, error}`.
 * The id and the text reach the provider as they are; a replying is not restricted by the policy.
 */
export async function replyThread({ root, provider, change, threadId, body }) {
  const problem = threadIdProblem(threadId);
  if (problem) return { ok: false, error: problem };
  if (typeof provider?.reply !== 'function') return { ok: false, error: 'this provider cannot reply to review threads' };
  return outcomeOf(await askProvider(provider, 'reply', { cwd: root, change, threadId, body }), 'reply');
}

/**
 * What the policy `threads.resolve` says about resolving a thread: null when it is allowed, else the answer to give:
 * `{ok: false, refused: true, error}` for a refusal, `{ok: false, error}` when the thread cannot be looked at.
 * "none" refuses everything and "all" allows everything; "bots" allows the threads that a bot began, and reads them
 * to see. A value that is none of the three refuses, so that a typo never opens the door.
 */
async function policyAnswer({ root, cfg, provider, change, threadId }) {
  const rules = rulesOf(cfg);
  const { policy } = rules;
  if (policy === 'all') return null;
  if (policy === 'none') return { ok: false, refused: true, error: 'threads.resolve is "none": resolving is left to the reviewers, so only reply' };
  if (policy !== 'bots') return { ok: false, refused: true, error: `threads.resolve is "${oneLine(policy ?? '', 40)}", which is none of none, bots or all, so nothing is resolved` };

  const read = await readFromProvider({ root, provider, change });
  if (!read.ok) return read;
  const found = read.threads.find((thread) => thread.id === threadId);
  if (!found) return { ok: false, error: `thread ${oneLine(threadId, ID_MAX)} was not found on PR #${oneLine(change?.number ?? '?', 20)}` };
  const opener = found.comments[0];
  if (opener && isBot(opener, rules)) return null;
  return { ok: false, refused: true, error: `threads.resolve is "bots", and @${oneLine(opener?.author || NAMELESS, 80)} is a human reviewer: add a reply and let them resolve the thread themselves` };
}

/**
 * Resolve a thread if the policy `threads.resolve` allows it: `{root, cfg, provider, change, threadId, force}` ->
 * `{ok: true}` or `{ok: false, error}`, with `refused: true` when the policy said no. `force` passes the policy.
 */
export async function resolveThread({ root, cfg, provider, change, threadId, force = false }) {
  const problem = threadIdProblem(threadId);
  if (problem) return { ok: false, error: problem };
  if (typeof provider?.resolve !== 'function') return { ok: false, error: 'this provider cannot resolve review threads' };
  if (!force) {
    const answer = await policyAnswer({ root, cfg, provider, change, threadId });
    if (answer) return answer;
  }
  return outcomeOf(await askProvider(provider, 'resolve', { cwd: root, change, threadId }), 'resolve');
}

// ============================================================================================= ack

/**
 * Mark review summaries as handled, in the state of the branch: they are no longer listed or counted. The ids are kept in
 * the order they were acknowledged, each once (an id acknowledged again counts as the newest), and only the newest 200 are kept. Returns the saved state; a bad id is a UsageError.
 */
export function ackReviews({ root, ids }) {
  for (const id of ids) {
    const problem = threadIdProblem(id, 'review id');
    if (problem) throw new UsageError(problem);
  }
  const st = loadState(root);
  const now = [...new Set(ids)];
  // An id acknowledged again goes to the newest end, so the cut drops the oldest ones, not the ones just handled.
  st.reviews_seen = [...st.reviews_seen.map(String).filter((id) => !now.includes(id)), ...now].slice(-SEEN_LIMIT);
  return saveState(root, st);
}
