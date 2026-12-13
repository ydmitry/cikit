# cikit hooks for Claude Code

This folder is a small Claude Code plugin with three hooks that call `cikit hook`. They keep a session from polling for CI or weakening a check while cikit tends a pull request, and they can wake the agent when CI ends. The five skills are not part of the plugin; `install.sh --skills` copies them.

**All three hooks do nothing until a loop is armed** in the repository with `cikit start`, and `cikit stop` turns them off again.

## Install

1. **Put `cikit` on your `PATH`,** because the hooks run it by name: `./install.sh` in the root of this repository, then `cikit doctor` inside a repository with a pull request.
2. Copy the skills where Claude Code reads them: `./install.sh --skills ~/.claude/skills`.
3. Load the hooks. For one session, run Claude Code with the folder as a plugin:

   ```
   claude --plugin-dir /path/to/cikit/examples/claude-code
   ```

   To keep them in every session, copy the `hooks` object of [hooks/hooks.json](hooks/hooks.json) into the `hooks` key of `~/.claude/settings.json`.
4. In the repository, ask Claude to use the `pr-babysit` skill, or run `cikit start` yourself.

## What each hook does

**Two of the three hooks are opt-ins,** and all three stay silent while no loop is armed.

| Hook | When it runs | What it does |
|---|---|---|
| `cikit hook pretooluse` | before `Bash`, `Edit`, `Write`, `MultiEdit` and `NotebookEdit` | Asks the guards. A command or an edit that is not allowed gets `deny` or `ask` with the reason. A plain `cikit wait` is started in the background. |
| `cikit hook stop` | when Claude is about to stop | Opt-in. Holds the turn once when work is left, or when CI is running and no `cikit wait` watches it. |
| `cikit hook autowatch` | after a `git push` or `cikit push` | Opt-in. Waits for CI with no model running, then wakes Claude with the verdict and the next decision. |

### pretooluse

The reply is JSON on standard output. A refusal looks like this (shortened):

```json
{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"cikit: A force push without a lease can wipe out commits that someone else pushed, ..."}}
```

`ask` has the same shape and makes Claude Code ask you.

**A plain `cikit wait` is started in the background.** That means the command with options such as `--timeout`, `--scope` or `--json`, and no pipe, quote or substitution. The reply is `allow` with `updatedInput` set to `run_in_background: true`, and the foreground timeout is dropped so that it cannot cut the wait short.

Set `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` or `CIKIT_NO_BACKGROUND_REWRITE` to `1`, `true`, `yes` or `on` (any case) to turn the move off. In runner mode (`CIKIT_RUNNER_WAITS=1`) it never happens.

What the guards deny and ask is listed in the [README](../../README.md#what-the-guards-deny-and-ask).

### stop

Set `"guard": { "stop_gate": true }` in `.cikitrc.json`; **the value must be the boolean `true`.**

When the decision is `FIX`, `PUSH`, `PULL`, `THREADS`, `SYNC`, `RERUN` or `ESCALATE`, or is `WAIT` with no `cikit wait` among the running background tasks, the hook answers `{"decision":"block","reason":"cikit: ..."}` and Claude carries on. It blocks once for each stop: when Claude Code sets `stop_hook_active`, the hook stays silent.

### autowatch

Set `"guard": { "auto_watch": true }` in `.cikitrc.json`; **the value must be the boolean `true`.**

After a push the hook waits for CI itself. When CI is final it prints the verdict, a line `---` and the decision on standard error and exits 2. Claude Code runs the hook with `asyncRewake`, so exit code 2 wakes the agent with that text.

With no pull request, or when another `cikit wait` already watches the commit, it stays silent.

## Limits and timeouts

- **A hook that hits its timeout gives no answer,** and Claude Code goes ahead. The guard has 30 seconds and the stop gate 60. Both load the provider, so a slow code host can make them silent, never wrong.
- **The autowatch timeout is 9000 seconds,** longer than the default wait of 120 minutes. Raise it if you raise `wait.timeout_minutes` above 150.
- **Any error inside a hook means no opinion:** no output and exit 0, so a broken payload or a missing provider never stops the session.
- **`cikit` must be on the `PATH` that Claude Code sees.** If it is not, the hook fails with a message in the transcript and the session goes on unguarded.

To see what a guard would say about a command without Claude Code, run `cikit guard command "<the command>"` inside an armed repository.
