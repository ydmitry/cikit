// Real git for tests: a working clone with a bare remote, both inside a temporary folder.
//
//   const repo = makeRepo(t);          // t is the node:test context; the folder is removed after the test
//   repo.work                          // the working clone; its branch is `feat`, tracking origin/feat
//   repo.origin                        // the bare remote, holding `main` and `feat`
//   repo.head()                        // the commit id of HEAD in the clone
//   repo.commit(file, text, message)   // write the file, commit it (not pushed), return the new HEAD
//   repo.push()                        // push the current branch to the remote
//   repo.git(args, {cwd})              // run git in the clone (or in `cwd`); returns trimmed output, throws on failure
//   repo.env                           // the environment every git call here runs with (also for running cikit)
//
// `main` has one commit (README.md). `feat` has one more (src/feature.txt).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AUTHOR = { name: 'Fixture Author', email: 'fixture@example.invalid' };

/**
 * The environment for git calls that must touch only the folder they are given. Every GIT_* variable of the
 * running process is dropped, because a test run from inside a git hook inherits GIT_DIR, GIT_INDEX_FILE
 * and friends, which would send our commits into the repository being hooked. `home` becomes the home
 * folder, so no configuration of the person running the tests is read.
 */
export function isolatedGitEnv(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return {
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: AUTHOR.name,
    GIT_AUTHOR_EMAIL: AUTHOR.email,
    GIT_COMMITTER_NAME: AUTHOR.name,
    GIT_COMMITTER_EMAIL: AUTHOR.email,
  };
}

/** Make the repository. Without a test context `t` the caller removes `repo.dir`. */
export function makeRepo(t, { branch = 'feat' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-fixture-'));
  if (t && typeof t.after === 'function') t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = isolatedGitEnv(dir);
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');

  const git = (args, { cwd = work } = {}) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const head = () => git(['rev-parse', 'HEAD']);
  const commit = (file, text, message = 'change') => {
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), text);
    git(['add', '--all']);
    git(['commit', '-q', '-m', message]);
    return head();
  };

  // The remote first, then a clone that starts on `main` with the base commit and publishes it.
  fs.mkdirSync(work);
  git(['init', '-q', '--bare', '--initial-branch=main', origin], { cwd: dir });
  git(['init', '-q', '--initial-branch=main'], { cwd: work });
  git(['remote', 'add', 'origin', origin]);
  commit('README.md', '# fixture\n', 'base: start the repository');
  git(['push', '-q', 'origin', 'main']);

  // The feature branch, published with its upstream set.
  git(['switch', '-q', '--create', branch]);
  commit('src/feature.txt', 'feature\n', 'feature: add a file');
  git(['push', '-q', '--set-upstream', 'origin', branch]);

  return { dir, origin, work, env, git, head, commit, push: () => git(['push', '-q', 'origin', 'HEAD']) };
}
