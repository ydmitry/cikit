# Changelog

## 0.2.0: the first public release

cikit waits for a pull request's CI while no model runs, digests what failed, and prints one decision for a coding agent.

- **One decision at a time.** `cikit next` takes one snapshot and prints one of thirteen decisions (`FIX`, `PUSH`, `PULL`, `WAIT`, `DONE`, `ESCALATE` and the others) with a `DO:` line. `cikit wait` blocks with no model running until CI is final, then prints the verdict, a digest of each failure and the decision.
- **Providers.** The core runs `git` and nothing else; the code host and the CI system sit behind a provider module ([docs/providers.md](docs/providers.md)). `github`, which uses `gh`, is built in. The setting `provider` (and `CIKIT_PROVIDER`) takes `auto`, a built-in name or a module path. Every provider call has a deadline.
- **A guarded push.** `cikit push` reads every commit it adds and refuses a change to a protected path or a line that weakens a check, unless a person passes `--allow-protected` or `--allow-weakening`. A branch that is not a fast-forward goes out with `--force-with-lease` pinned to the commit the remote branch is at, and only when that commit was once on the branch; a commit someone else pushed is refused with `REMOTE_MOVED`.
- **The base and reruns.** `cikit sync` says whether the branch needs its base and `--apply` brings it in (`merge` by default, or `rebase`). `cikit rerun` reruns failed or cancelled checks once for each failure signature.
- **Review threads.** `cikit threads` lists the threads and review summaries that wait on the author, and answers, resolves or acknowledges them. A thread is not counted when its first author can only read the repository or is on `threads.ignore_authors`; an author whose access is unknown counts, with a note.
- **Escalation.** The same failure twice, `loop.max_iterations` red results, two wait timeouts, or a base branch that fails the same checks stop the loop and write `.cikit/ESCALATE.md` for a person.
- **An unattended loop.** `cikit loop` waits for CI itself and runs a coding agent (`claude`, `opencode`, `omp`, or any command line) once for each decision, with a time limit for each turn. In runner mode (`CIKIT_RUNNER_WAITS=1`) a runner of your own does the waiting.
- **Guards and hooks.** `cikit guard` judges a command or an edit while a loop is armed, and `cikit hook` carries the answers to Claude Code; `examples/claude-code` is a plugin with three hooks.
- **Exit codes for scripts.** `--exit-code` on `cikit wait` and `cikit next`; a usage error exits 2, and a command that ends before it finished exits 70, never 0.
- **Text of others is data.** Logs, annotations and review comments are printed between fence lines that say so; every other value from a provider is one line, with credentials in URLs hidden.
- **Install.** `install.sh` links the command and copies the five skills (`ci-wait`, `ci-fix`, `pr-threads`, `pr-sync`, `pr-babysit`). Node 20.11 or newer; no npm dependency.
