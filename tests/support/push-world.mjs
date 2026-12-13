// What the tests of `cikit push`, `cikit sync` and `cikit rerun` share: a teammate's clone of the remote, and a few
// small checks on the lines a command printed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** The lines a command printed. */
export const printed = (run) => run.stdout.replace(/\n$/, '').split('\n');

/** The commit the remote has for a branch. */
export const remoteRef = (w, branch = 'feat') => w.repo.git(['rev-parse', `refs/heads/${branch}`], { cwd: w.repo.origin });

/** A copy of the settings of the world with some of them replaced. */
export const settings = (w, over) => ({ ...w.cfg, ...over });

/** A second clone of the remote, as a teammate's. */
export function teammate(w) {
  const dir = path.join(w.repo.dir, 'mate');
  const git = (args, cwd = dir) => execFileSync('git', args, { cwd, env: w.repo.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['clone', '-q', w.repo.origin, dir], { env: w.repo.env, stdio: 'ignore' });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
    git(['add', '--all']);
  };
  return {
    dir,
    git,
    /** Commit on `branch` (already there, or made from the remote's) and push it. Gives the commit. */
    commit(branch, file, text, message = 'teammate') {
      if (git(['branch', '--list', branch]) === '') git(['checkout', '-q', '-b', branch, `origin/${branch}`]);
      else git(['checkout', '-q', branch]);
      write(file, text);
      git(['commit', '-q', '-m', message]);
      git(['push', '-q', 'origin', `${branch}:${branch}`]);
      return git(['rev-parse', 'HEAD']);
    },
    /** Commit on top of the remote's `branch` and keep it to this clone. */
    prepare(branch, file, text) {
      git(['checkout', '-q', '-B', branch, `origin/${branch}`]);
      write(file, text);
      git(['commit', '-q', '-m', 'teammate']);
    },
  };
}

/** No line of the output but the first may begin with a key of the answer: nothing printed can add one. */
export function assertNoForgedKey(lines, keys) {
  for (const [i, line] of lines.entries()) {
    if (i === 0) continue;
    for (const key of keys) assert.ok(!line.startsWith(key), `line ${i + 1} begins with ${key}: ${line}`);
  }
}
