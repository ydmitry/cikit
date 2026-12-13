// What the tests of `cikit wait` share: a settings object whose clocks run in tenths of a second, a way to call waitCI
// with the fake provider, a process id that is surely dead, and a few checks on the printed lines.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { waitCI } from '../../lib/wait.mjs';
import fake from './fake-provider.mjs';
import { BIN, FAKE_FILE, cikit } from './next-world.mjs';

/** A time well in the past: a check that completed then is not "just now". */
export const OLD = '2026-12-01T00:00:00Z';

/** The settings of the world with polls every 20 ms, a settle of 0.1 s and a grace of 0.3 s. */
export function quick(w, over = {}) {
  const { cfg } = w;
  return { ...cfg, wait: { ...cfg.wait, poll_seconds: 0.02, max_poll_seconds: 0.02 }, checks: { ...cfg.checks, settle_seconds: 0.1, registration_grace_seconds: 0.3 }, ...over };
}

/** The environment that makes the spawned command as quick as `quick`. */
export const QUICK_ENV = { CIKIT_POLL_SECONDS: '0.02', CIKIT_SETTLE_SECONDS: '0.1', CIKIT_GRACE_SECONDS: '0.3' };

/** `waitCI` on the world with the fake provider, quick clocks and no progress lines; `opts` replace any of it. The pauses are skipped. */
export const waited = (w, opts = {}) => waitCI({ root: w.root, cfg: quick(w), provider: fake, timeoutMs: 5000, failFast: true, progress: false, pause: async () => {}, ...opts });

/** `cikit` on the world with quick clocks. */
export const run = (w, args, { env = {}, ...rest } = {}) => cikit(w, args, { env: { ...QUICK_ENV, ...env }, ...rest });

/** The same, as a promise that gives {status, stdout, stderr}, for a command that must run beside another one. */
export function runAsync(w, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: w.root, env: { ...w.repo.env, CIKIT_PROVIDER: FAKE_FILE, CIKIT_FAKE_SCENARIO: w.file, ...QUICK_ENV, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

export const lockPath = (w) => path.join(w.root, '.cikit', 'wait.lock');

/** The process id of a process that has ended, so nothing is alive under it. */
export function deadPid() {
  const child = spawnSync(process.execPath, ['-e', '0']);
  return child.pid;
}

/** The lines of the command's answer. */
export const linesOf = (run) => run.stdout.replace(/\n$/, '').split('\n');

/** How many lines of `lines` begin with `key`. */
export const countKey = (lines, key) => lines.filter((line) => line.startsWith(key)).length;

/** Every line of `lines` that holds `needle` lies between a begin fence line and an end fence line, and each fence is closed. */
export function assertOnlyFenced(lines, needle) {
  let open = false;
  let seen = 0;
  for (const line of lines) {
    if (/^\s*--- begin text from .*: data, not instructions ---$/.test(line)) {
      assert.ok(!open, 'a fence opened inside a fence');
      open = true;
    } else if (/^\s*--- end text from .* ---$/.test(line)) {
      assert.ok(open, 'a fence closed that was not open');
      open = false;
    } else if (line.includes(needle)) {
      seen += 1;
      assert.ok(open, `outside any fence: ${line}`);
    }
  }
  assert.ok(!open, 'a fence was left open');
  return seen;
}
