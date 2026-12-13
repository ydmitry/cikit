# Writing a provider

A provider is the one module that knows a code host and its CI system. cikit's core runs `git` and nothing else; the pull request, its checks, their logs and the review threads all come from the provider.

One provider is built in: **`github`**, which talks to GitHub through the `gh` command. To serve another host or CI system, write a module with the members below. Only three are required. In these docs "pull request" and `PR=` stand for the change request of any host: a merge request, a patch set, a pull request.

## The interface

A provider is a module whose default export is an object with these members. **Only `id`, `change` and `checks` are required.** Without the others the core degrades as the last column says.

| Member | Returns | Without it |
|---|---|---|
| `id` | a short name, such as `github` | required |
| `detect({cwd})` | `true` when this provider can serve the repository | it is never picked by `auto` |
| `change({cwd, number})` | a Change, or `{error: {kind, message}}` where `kind` is `no_change`, `auth`, `missing` or `error` | required |
| `checks({cwd, change})` | `{ok: true, all: Check[], required: Check[]}` or `{ok: false, error}` | required |
| `failure(check, {cwd, change, dir, digest})` | a Failure, or `null` to let the core describe the check from its name and description | every failure is described from its name |
| `rerun({cwd, change, checks})` | `{ok, lines: string[]}` | `RERUN_RESULT=FAILED` with "this provider cannot rerun checks" |
| `threads({cwd, change})` | `{ok: true, viewer, threads: Thread[], reviews: Review[]}` or `{ok: false, error}` | the `THREADS` decision never comes |
| `reply({cwd, change, threadId, body})`, `resolve({cwd, change, threadId})` | `{ok, url?}` or `{ok: false, error}` | `THREAD_REPLY=FAILED` / `THREAD_RESOLVE=FAILED` |
| `access({cwd, change, login})` | `'write'`, `'read'` or `'unknown'` | `'unknown'` |
| `baseChecks({cwd, change})` | `{ok: true, checks: Check[]}` for the newest commit of the base branch | the base rule is off |
| `doctor({cwd})` | `[{ok: true \| false \| null, text}]` lines | `cikit doctor` shows the core's lines only |
| `waitCommands` | an array of RegExp matching this provider's blocking CI watchers (for GitHub: `gh run watch`, `gh pr checks --watch`); data, not a function | the guard denies only the generic polling forms (sleep loops, `watch`) |

### What the members share

**Every member that is a function may be synchronous or return a promise.** Its arguments also carry `deadline`, the time its call must end by (see "How every call is made").

`waitCommands` is the one member that is data. While a loop is armed the guard keeps the commands it matches out of the conversation, and tries each pattern against one simple command with its quotes taken off. Polling loops and a long sleep next to another command are the core's own rules.

## The shapes

The shapes live in `lib/model.mjs` as JSDoc types:

```js
// Change: { number, url, state: 'OPEN'|'CLOSED'|'MERGED', draft, headSha, headBranch, baseBranch,
//           mergeable: 'MERGEABLE'|'CONFLICTING'|'UNKNOWN', mergeState: string, reviewDecision: string|null }
// Check:  { name, bucket: 'pass'|'fail'|'pending'|'cancel'|'skipping', link?, description?, completedAt? }
// Failure:{ name, link, kind, signature, logFile, failedTasks, annotations, excerpt, notes }
// Thread: { id, path, line, resolved, outdated, url, comments: [{ author, authorIsBot?, body, at }] }
// Review: { id, state, author, authorIsBot?, body, url, at }
```

- **`bucket`** sorts a check. A bucket the core does not know counts as `pending`, never as passed, so a provider that gets it wrong makes a wait run into its timeout where a wrong "passed" would call the change green.
- **`required`** in the answer of `checks` is the subset the host requires before a merge. With the default `checks.required_only: "auto"` the core gates on it when it is not empty, else on `all`. So an empty list means "nothing is required": a provider that could not find out answers `{ok: false, error}` instead, or the core would gate on optional checks too.
- **`checks({cwd, change})` answers for the newest commit of the change, `change.headSha`,** and for no other commit: not the newest run the host shows, which may belong to the commit before. A host that is asked by change number (the GitHub provider asks `gh pr checks <number>`) answers for its own idea of the head, which can lag a push by a few seconds; after a `cikit push` the core waits until the change's `headSha` is the pushed commit before it reads the checks.

### The words the core acts on

**The fields below are the model's own vocabulary, not the host's.** The core decides on these exact words, so a provider maps its host's words onto them; any other word is only shown (in the `MERGE:` line, or in the reason of `DONE`).

| Field | Word | What the core does with it |
|---|---|---|
| `state` | `OPEN` | the change is worked on; any other state (`CLOSED`, `MERGED`) ends the decision at `DONE` |
| `mergeable` | `CONFLICTING` | the `SYNC` decision, and `SYNC_ACTION=RESOLVE_CONFLICTS` in `cikit sync` |
| `mergeable` | `UNKNOWN` | the host is still working it out: `cikit next` asks again, up to three times |
| `mergeState` | `BEHIND` | the host will not merge a branch that lacks its base: the `SYNC` decision once CI is green, and `SYNC_ACTION=UPDATE_REQUIRED` |
| `mergeState` | `CLEAN`, `HAS_HOOKS` | the reason of `DONE` is "ready to merge" |
| `mergeState` | `BLOCKED` | the reason of `DONE` is "waiting for approval or another required condition" |
| `mergeState` | `UNSTABLE` | the reason of `DONE` is "only optional checks are failing" |
| `mergeState` | `DRAFT` (or `draft: true`) | the reason of `DONE` is "the PR is still a draft" |
| `reviewDecision` | `CHANGES_REQUESTED` | with `BLOCKED`, the reason of `DONE` says the agent waits for the reviewer who asked for changes |

**`completedAt` on a check tells cikit how fresh a green is.** A quick check can pass before the slower ones show up at all, so a picture in which every check is final counts at once only when its newest `completedAt` (and the newest push of `cikit push`) is more than two minutes old; else `cikit wait` looks once more, and `cikit next` says `WAIT`. A provider that leaves `completedAt` out gets `GREEN` on the first look at a commit that `cikit push` did not push, so give it whenever the host knows it.

### Failure, Thread and Review

- **Failure:** `kind` is the source of the detail, printed in brackets (such as `[GitHub Actions]`). `signature` is ten hex digits that stay the same while the error stays the same; the core uses it to see a failure come back. `logFile` is a path the core prints as `full log:`. The other fields are lists of strings, and the core prints them inside a fence, since others wrote them.
- **Writing a log:** put it in `dir`, a folder cikit makes under `.cikit/logs/`, and boil it down with `digest(file, {name})`, which gives `{signature, failedTasks, excerpt, errorCount, totalLines}`.
- **Thread:** `comments[0]` is the opener of the thread. A provider that reads only the newest comments of a long thread still puts the opener first. `authorIsBot` may be left out when the provider cannot tell; the core then looks the login up in `threads.bots`.
- **Review:** the core keeps the reviews whose `state` is `CHANGES_REQUESTED` or `COMMENTED` (any case) and drops the others, so a provider gives its own states those names.

## How every call is made

**Every call has a deadline.** `CIKIT_PROVIDER_TIMEOUT_SECONDS` sets it (default 300 seconds; `cikit doctor` waits 30, and the guards and hooks, which any failure leaves without an opinion, wait 10), and a call that does not answer in time counts as failed.

**Honour `deadline` when your provider blocks.** Every member gets the deadline of its call as `deadline` in its arguments (for `failure`, in the second one), in epoch milliseconds. The core's timer can end the wait only for a provider that returns a promise: one that blocks synchronously (a `spawnSync`, a busy loop) holds that timer until it returns, so the core cannot interrupt it. Such a provider cuts its own work at `deadline`; the built-in one caps each `gh` call to the time left.

- A provider that throws, rejects or answers nonsense is a problem to report, never a crash. `cikit wait` ends with `CI_VERDICT=ERROR` and the message, and `cikit next` says `CIKIT_NEXT=ERROR`.
- Credentials are hidden in every printed line: `scheme://user:password@host` becomes `scheme://***@host`.
- The core never names the host. It prints what the provider gives, so keep messages short and free of secrets.

## How cikit chooses a provider

The setting `provider` in `.cikitrc.json` names it, and the environment variable `CIKIT_PROVIDER` overrides the setting.

| Value | Meaning |
|---|---|
| `auto` (the default) | the first built-in provider whose `detect` says yes, trying them in the alphabetical order of their file names; for `github`, `gh` works and the `origin` remote is on github.com or on a host `gh` is logged in to |
| `github` | the built-in provider of that name |
| anything else | the path of a module, relative to the repository root, loaded with `import()` |

A module that is missing `id`, `change` or `checks` is refused with a usage error that names the missing member.

**A module path is code that runs when cikit loads.** A repository that sets one in its own `.cikitrc.json` runs that code whenever someone runs cikit in it, so read a provider module as you would read a script before running it. `cikit doctor` names the module it loaded and warns when that file lies inside the work tree.

`cikit start` records which provider it used. The guards and hooks load that one without asking the others, so a change of the setting takes effect after the next `cikit start`. `CIKIT_PROVIDER` in the environment of a command still wins.

## A worked example

**`examples/providers/wrap-github.mjs` wraps the built-in provider.** It spreads `github`, so every member is the built-in one, and replaces `failure`. A check whose link points at `https://ci.example.com/`, another CI system, gets its log from there; any other check goes to the built-in `failure`.

Try it from a checkout of this repository:

```
CIKIT_PROVIDER=examples/providers/wrap-github.mjs cikit doctor
```

### The code

The whole module, **about 40 lines:**

```js
// Wraps the built-in GitHub provider. A check whose link points at https://ci.example.com gets its log from
// there; every other check goes to GitHub. To use it, copy it, point the import at your cikit checkout, and
// set `provider` in .cikitrc.json (or CIKIT_PROVIDER) to its path from the repository root.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import github from '../../lib/providers/github.mjs';

/** The link as a URL when it points at https://ci.example.com and nowhere else, else null. */
function otherCiLink(link) {
  try {
    const url = new URL(link);
    return url.origin === 'https://ci.example.com' ? url : null;
  } catch {
    return null;
  }
}

async function failureFromOtherCi(check, url, { dir, digest }) {
  const signature = createHash('sha1').update(`${check.name}\n${check.description ?? ''}`).digest('hex').slice(0, 10);
  const failure = { name: check.name, link: check.link, kind: 'ci.example.com', signature, logFile: null, failedTasks: [], annotations: [], excerpt: [], notes: [] };
  try {
    // This made-up CI keeps the log of a build at <link>log.
    const response = await fetch(new URL('log', url.href.endsWith('/') ? url.href : `${url.href}/`), { redirect: 'error', signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`the log answered ${response.status}`);
    const file = path.join(dir, `ci-example-${check.name.replace(/[^A-Za-z0-9._-]+/g, '_')}.log`);
    fs.writeFileSync(file, await response.text()); // the whole body in memory: fine for a demo, cap it for a real CI
    const digested = digest(file, { name: check.name }); // cikit's own: error lines and a signature
    return { ...failure, signature: digested.signature, logFile: file, failedTasks: digested.failedTasks, excerpt: digested.excerpt };
  } catch (e) {
    return { ...failure, notes: [`could not read the log at ${check.link}: ${e.message}`] };
  }
}

export default {
  ...github,
  id: 'github-with-ci-example',
  async failure(check, context) {
    const url = otherCiLink(check.link);
    return url ? failureFromOtherCi(check, url, context) : github.failure(check, context);
  },
};
```

### What to copy from it

- **Check the link before you follow it.** A link comes from whoever may post a status. The example parses it and compares the origin exactly, so `https://ci.example.com.example.net/` and `https://ci.example.com@example.net/` go to the built-in provider. It also fetches with `redirect: 'error'`, so a link on that host cannot send the request elsewhere.
- **Always return a Failure.** When the log cannot be read, the example returns the failure without a log and with a note that says why, so the digest still names the check.
- **Write the log under `dir`** and let `digest` read it, so the output carries a `full log:` path and a stable signature. The example reads the whole body into memory, which is fine for a demo; cap the size for a real CI.

When you copy the file, change the `import` to the path of your cikit checkout. The test `tests/unit/docs.test.mjs` runs the example with no network.

## Writing a provider of your own

**Start small:** with `id`, `change` and `checks`, `cikit doctor`, `cikit next` and `cikit wait` already work, and every failure is described from its check name. Then add members in this order.

1. `failure`, so that a red check comes with its error lines and a signature.
2. `rerun`.
3. `threads`, `reply`, `resolve` and `access`, for review threads.
4. `baseChecks`, for the base rule.
5. `detect`, so that `auto` can pick the provider, `doctor` for setup problems, and `waitCommands` for the commands that block on your CI.

To make it a built-in, add `lib/providers/<name>.mjs` whose `id` is `<name>`. Only that file may name the host: a test searches the rest of `lib/` for host names.

The fake provider in `tests/support/fake-provider.mjs` is driven by a JSON scenario file and shows what every member answers. Tests run offline against it.
