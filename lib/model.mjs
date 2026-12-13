// The shapes the core and a provider exchange. A provider is a module whose default export is an object with
// the members below; the core never asks which code host or CI system stands behind it.
//
// Every member that is a function also finds `deadline` in its arguments (for `failure`, in the second one): the time, in
// epoch milliseconds, its call must end by. A member that blocks (a spawnSync) cannot be interrupted by the core's timer, so
// it stops its own work there.
//
// Only `id`, `change` and `checks` are required. Every other member may be left out, and the core degrades:
//
//   id                                         a short name of the provider
//   detect({cwd})                              true when this provider serves the repository; without it `auto` never picks it
//   change({cwd, number})                      a Change, or {error: {kind, message}}
//   checks({cwd, change})                      {ok: true, all, required} or {ok: false, error}
//   failure(check, {cwd, change, dir, digest}) a Failure, or null to describe the check from its name and description
//   rerun({cwd, change, checks})               {ok, lines}; without it a rerun fails with "this provider cannot rerun checks"
//   threads({cwd, change})                     {ok: true, viewer, threads, reviews} or {ok: false, error}; without it there are no THREADS
//   reply({cwd, change, threadId, body})       {ok, url?} or {ok: false, error}
//   resolve({cwd, change, threadId})           {ok, url?} or {ok: false, error}
//   access({cwd, change, login})               'write', 'read' or 'unknown' (the default)
//   baseChecks({cwd, change})                  {ok: true, checks} for the newest commit of the base branch; without it the base rule is off
//   doctor({cwd})                              [{ok: true | false | null, text}] lines for `cikit doctor`
//   waitCommands                               [RegExp, ...] matching commands that watch this provider's CI itself; data, not a function.
//                                              Anything else is ignored; without it the guard knows only the generic polling forms

/** Members every provider must have, as functions (and `id`, as text). */
export const REQUIRED_MEMBERS = Object.freeze(['change', 'checks']);

/** Members a provider may leave out. When present they must be functions. */
export const OPTIONAL_MEMBERS = Object.freeze(['detect', 'failure', 'rerun', 'threads', 'reply', 'resolve', 'access', 'baseChecks', 'doctor']);

/**
 * A change request (a pull or merge request) as the core sees it. Some of its words are the model's own vocabulary, which
 * the core decides on; a provider maps its host's words onto them (any other word is only shown):
 *   state           OPEN is worked on; any other state ends the decision at DONE
 *   mergeable       CONFLICTING gives SYNC (RESOLVE_CONFLICTS); UNKNOWN is asked for again
 *   mergeState      BEHIND gives SYNC once CI is green, and UPDATE_REQUIRED in `cikit sync`; CLEAN and HAS_HOOKS ("ready to
 *                   merge"), BLOCKED, UNSTABLE and DRAFT choose the reason of DONE
 *   reviewDecision  CHANGES_REQUESTED, with BLOCKED, makes the reason of DONE "waiting for the reviewer"
 * @typedef {object} Change
 * @property {number} number
 * @property {string} url
 * @property {'OPEN'|'CLOSED'|'MERGED'} state
 * @property {boolean} draft
 * @property {string} headSha the newest commit of the change; checks() answers for this commit
 * @property {string} headBranch
 * @property {string} baseBranch
 * @property {'MERGEABLE'|'CONFLICTING'|'UNKNOWN'} mergeable
 * @property {string} mergeState what blocks the merge, in the words above (BEHIND, CLEAN, HAS_HOOKS, BLOCKED, UNSTABLE, DRAFT)
 * @property {string|null} reviewDecision CHANGES_REQUESTED when a reviewer asked for changes
 */

/**
 * What a provider says when it cannot give a Change.
 * @typedef {object} ChangeError
 * @property {{kind: 'no_change'|'auth'|'missing'|'error', message: string}} error
 */

/**
 * One check, as one line of the CI report.
 * @typedef {object} Check
 * @property {string} name
 * @property {'pass'|'fail'|'pending'|'cancel'|'skipping'} bucket
 * @property {string} [link]
 * @property {string} [description]
 * @property {string} [completedAt] an ISO time: when the check finished. A picture in which every check is final counts as green
 *   at once only when the newest of these (and the newest push of `cikit push`) is two minutes old; without it a green is
 *   taken on the first look for a commit `cikit push` did not push
 */

/**
 * One snapshot of the checks of the change's head commit (`change.headSha`): every check, and the subset the host requires
 * before a merge. An empty `required` means none is required; a provider that could not find out answers {ok: false}.
 * @typedef {{ok: true, all: Check[], required: Check[]} | {ok: false, error: string}} ChecksResult
 */

/**
 * Why a check failed, as far as the provider could tell.
 * @typedef {object} Failure
 * @property {string} name
 * @property {string} link
 * @property {string} kind the provider's word for the source of the detail, such as a job log
 * @property {string|null} signature ten hex digits that stay the same while the error stays the same
 * @property {string|null} logFile
 * @property {string[]} failedTasks
 * @property {string[]} annotations
 * @property {string[]} excerpt
 * @property {string[]} notes
 */

/**
 * A review thread on the change. `comments[0]` is the opener (the comment that began the thread), even when the
 * provider reads only the newest comments of a long thread; the rest follow in order, the newest last. Whether a
 * thread counts is decided by its opener, and whose turn it is by the newest comment of someone who counts.
 * `authorIsBot` says whether the account is a bot; a provider that cannot tell leaves it out.
 * @typedef {object} Thread
 * @property {string} id
 * @property {string|null} path
 * @property {number|null} line
 * @property {boolean} resolved
 * @property {boolean} outdated
 * @property {string} url
 * @property {{author: string, authorIsBot?: boolean, body: string, at: string}[]} comments
 */

/**
 * A review of the change as a whole. The core keeps the reviews whose `state` is CHANGES_REQUESTED or COMMENTED (any
 * case) and drops the others (an approval, a dismissal, a pending review), so a provider gives its own states those names.
 * @typedef {object} Review
 * @property {string} id
 * @property {string} state
 * @property {string} author
 * @property {boolean} [authorIsBot]
 * @property {string} body
 * @property {string} url
 * @property {string} at
 */

/**
 * The object a provider module exports by default.
 * @typedef {object} Provider
 * @property {string} id
 * @property {(arg: {cwd: string}) => boolean | Promise<boolean>} [detect]
 * @property {(arg: {cwd: string, number?: number}) => Change | ChangeError | Promise<Change | ChangeError>} change
 * @property {(arg: {cwd: string, change: Change}) => ChecksResult | Promise<ChecksResult>} checks
 * @property {(check: Check, arg: {cwd: string, change: Change, dir: string, digest: Function}) => Failure | null | Promise<Failure | null>} [failure]
 * @property {(arg: {cwd: string, change: Change, checks: Check[]}) => {ok: boolean, lines: string[]} | Promise<{ok: boolean, lines: string[]}>} [rerun]
 * @property {(arg: {cwd: string, change: Change}) => object | Promise<object>} [threads]
 * @property {(arg: {cwd: string, change: Change, threadId: string, body: string}) => object | Promise<object>} [reply]
 * @property {(arg: {cwd: string, change: Change, threadId: string}) => object | Promise<object>} [resolve]
 * @property {(arg: {cwd: string, change: Change, login: string}) => 'write' | 'read' | 'unknown' | Promise<string>} [access]
 * @property {(arg: {cwd: string, change: Change}) => {ok: true, checks: Check[]} | {ok: false, error: string} | Promise<object>} [baseChecks]
 * @property {(arg: {cwd: string}) => {ok: boolean | null, text: string}[] | Promise<{ok: boolean | null, text: string}[]>} [doctor]
 * @property {RegExp[]} [waitCommands] commands that watch this provider's CI themselves, tried against each simple command (`acme-ci watch 5`): the guard refuses them while a loop is armed
 */
