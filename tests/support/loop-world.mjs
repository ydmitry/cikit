// What the tests of `cikit loop` share: scripted agents (small shell scripts that live beside the work tree, not in it),
// stand-ins for the agent programs of the presets, a log with a known error, and a way to start the loop as a process
// that a test can signal.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BIN, FAKE_FILE } from './next-world.mjs';
import { OLD, QUICK_ENV } from './wait-world.mjs';

/** A log in which the digest finds one recognisable compiler error. */
export const BUILD_LOG = [
  '> nx run web-app:build',
  'apps/web-app/src/app/cart.component.ts:42:17 - error TS2345: Argument of type string is not assignable to parameter of type number.',
  ' NX   Running target build for 3 projects failed',
  '##[error]Process completed with exit code 1.',
].join('\n');

/** A passing check that finished long ago, so that nothing waits for it to "settle". */
export const passed = (name = 'build') => ({ name, bucket: 'pass', completedAt: OLD });

/** `text` as one word of a POSIX shell. */
export const quoted = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

/**
 * An executable shell script for an agent, in the folder of the world (outside the work tree). The script runs with `set -e`
 * and knows DIR (that folder) and `cikit` (a shell function that runs this cikit); it starts in the work tree.
 */
export function agentScript(w, body, name = 'agent.sh') {
  const file = path.join(w.repo.dir, name);
  const head = ['#!/bin/sh', 'set -e', `DIR=${quoted(w.repo.dir)}`, `cikit() { ${quoted(process.execPath)} ${quoted(BIN)} "$@"; }`];
  fs.writeFileSync(file, `${head.join('\n')}\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

/** A change that the agent makes and pushes: a new file, one commit, `cikit push`. Shell text for an agent script. */
export const COMMIT_AND_PUSH = `
printf 'turn %s\\n' "$CIKIT_TURN" > "src/turn-$CIKIT_TURN.txt"
git add --all
git commit -q -m "agent turn $CIKIT_TURN"
cikit push
`;

/** Shell text that rewrites the scenario of the fake provider: `edit` is the body of a function of the scenario `s`. */
export const rewriteScenario = (edit) =>
  `${quoted(process.execPath)} -e ${quoted(`const fs = require('node:fs'); const f = process.env.CIKIT_FAKE_SCENARIO; const s = JSON.parse(fs.readFileSync(f, 'utf8')); ${edit}; fs.writeFileSync(f + '.next', JSON.stringify(s)); fs.renameSync(f + '.next', f);`)}`;

/** The lines of a file, or none when it does not exist. */
export const linesIn = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

/** How long a test lets the loop run before it is stopped (with SIGTERM, which the loop answers by stopping its agent's group too). */
export const LOOP_DEADLINE_MS = 60_000;

/** The environment of a loop process in a world: git's, the fake provider's, quick clocks, then what the test adds. */
const loopEnv = (w, env) => ({ ...w.repo.env, CIKIT_PROVIDER: FAKE_FILE, CIKIT_FAKE_SCENARIO: w.file, ...QUICK_ENV, ...env });

/** `cikit loop <args>` on the world, with quick clocks, until it ends. A loop that does not end within the deadline fails the test. */
export function loop(w, args, env = {}) {
  const r = spawnSync(process.execPath, [BIN, 'loop', ...args], { cwd: w.root, encoding: 'utf8', env: loopEnv(w, env), timeout: LOOP_DEADLINE_MS, killSignal: 'SIGTERM' });
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`the loop did not end within ${LOOP_DEADLINE_MS / 1000} s\n${r.stdout}\n${r.stderr}`);
  return r;
}

/**
 * A stand-in for an agent program of a preset: a file called `name` in a folder for the PATH. Each call adds one line of JSON
 * to `calls.jsonl` of the world: the turn, the arguments, and what the call saw in CIKIT_PROMPT, CIKIT_FIRST and CIKIT_SESSION.
 * Gives {PATH, STUB_LOG}, the environment to run the loop with, and `calls()`.
 */
export function stubAgents(w, ...names) {
  const bin = path.join(w.repo.dir, 'stub-bin');
  fs.mkdirSync(bin, { recursive: true });
  const log = path.join(w.repo.dir, 'calls.jsonl');
  const source = [
    `#!${process.execPath}`,
    `const { appendFileSync } = require('node:fs');`,
    `const e = process.env;`,
    `appendFileSync(e.STUB_LOG, JSON.stringify({ turn: e.CIKIT_TURN, args: process.argv.slice(2), prompt: e.CIKIT_PROMPT, first: e.CIKIT_FIRST, session: e.CIKIT_SESSION }) + '\\n');`,
  ].join('\n');
  for (const name of names) {
    fs.writeFileSync(path.join(bin, name), `${source}\n`);
    fs.chmodSync(path.join(bin, name), 0o755);
  }
  return {
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, STUB_LOG: log },
    calls: () => linesIn(log).map((line) => JSON.parse(line)),
  };
}

/**
 * The loop as a process that a test can signal: {child, done}, `done` a promise of {status, signal, stdout, stderr} that ends
 * with the process, and rejects when the process is still there after `deadlineMs`; it is then killed with SIGKILL (what its
 * agent started is the test's to reap, see `reap`).
 */
export function startLoop(w, args, env = {}, deadlineMs = LOOP_DEADLINE_MS) {
  const child = spawn(process.execPath, [BIN, 'loop', ...args], { cwd: w.root, env: loopEnv(w, env) });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the loop did not end within ${deadlineMs / 1000} s\n${stdout}\n${stderr}`));
    }, deadlineMs);
    child.once('exit', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, get stdout() { return stdout; }, get stderr() { return stderr; } });
    });
  });
  return { child, done };
}

/** Resolve when `check()` is true; reject after `ms`. */
export async function until(check, what, ms = 15000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** True while a process with this id exists. */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** What a process is running, or '' when there is none with this id. */
function commandOf(pid) {
  return spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
}

/**
 * Kill what a failing test may have left behind: the processes whose ids are in these files, and their groups, when they
 * still run what the test started (a long sleep, or the agent script), so that an id that was handed to another process since
 * is left alone.
 */
export function reap(...files) {
  for (const file of files) {
    const pid = Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '');
    if (!Number.isInteger(pid) || pid <= 1 || !/sleep 30\d|agent\.sh/.test(commandOf(pid))) continue;
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch {
        // Gone already, or not a group leader.
      }
    }
  }
}
