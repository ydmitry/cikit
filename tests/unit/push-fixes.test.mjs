// `cikit push`, hardening round: where a branch is pushed to, attributes that hide a diff, state written while a push
// runs, an unreachable remote, merge commits with changes of their own, no provider, boolean flags, and names that begin
// with a dash. Real git repositories, the fake provider, bin/cikit.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { statePath } from '../../lib/state.mjs';
import * as sync from '../../lib/sync.mjs';
import fake from '../support/fake-provider.mjs';
import { chk, cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { printed, remoteRef } from '../support/push-world.mjs';

useWorld();

/** guardedPush of the world, through the library. */
const pushed = (w, flags = {}, extra = {}) => sync.guardedPush({ root: w.root, cfg: w.cfg, provider: fake, flags, ...extra });
/** The real git, found the way the shell finds it. */
const realGit = () => execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
/** A folder with a `git` in front of the real one: `script` is the sh text that runs before the real git does. */
function gitShim(w, script) {
  const dir = path.join(w.repo.dir, 'shim');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\n${script}\nexec '${realGit()}' "$@"\n`, { mode: 0o755 });
  return `${dir}${path.delimiter}${process.env.PATH}`;
}

// ============================================================================ where a branch is pushed to

test('push: a branch made from origin/main is not pushed to main: FAILED, naming git push -u <remote> HEAD:<branch>', async (t) => {
  const w = ownWorld(t);
  w.repo.git(['switch', '-q', '--create', 'fix', 'origin/main']); // it now tracks origin/main
  w.repo.commit('fix.txt', 'f\n');
  const main = remoteRef(w, 'main');
  const r = await pushed(w);
  assert.equal(r.result, 'FAILED', r.text);
  assert.equal(r.text.split('\n')[0], 'PUSH_RESULT=FAILED');
  assert.match(r.text, /git push -u origin HEAD:fix/);
  assert.equal(remoteRef(w, 'main'), main, 'main is as it was');
  assert.equal(w.repo.git(['ls-remote', '--heads', 'origin', 'fix']), '');
  const run = cikit(w, ['push']);
  assert.equal(run.status, 0);
  assert.equal(printed(run)[0], 'PUSH_RESULT=FAILED');
  assert.equal(remoteRef(w, 'main'), main);
});

test('push: a branch that tracks another name goes there when the change request is that branch, and not otherwise', async (t) => {
  const w = ownWorld(t);
  w.repo.git(['switch', '-q', '--create', 'local-work', 'origin/feat']); // tracks origin/feat; the change request is `feat`
  const head = w.repo.commit('x.txt', 'x\n');
  const r = await pushed(w);
  assert.equal(r.result, 'OK', r.text);
  assert.match(r.text.split('\n')[0], /to=origin\/feat$/);
  assert.equal(remoteRef(w), head);

  const other = ownWorld(t, (world) => ({ change: world.change({ headBranch: 'some-other-branch' }) }));
  other.repo.git(['switch', '-q', '--create', 'local-work', 'origin/feat']);
  other.repo.commit('x.txt', 'x\n');
  assert.equal((await pushed(other)).result, 'FAILED', 'the change request is another branch');
  const bare = ownWorld(t, { change: null });
  bare.repo.git(['switch', '-q', '--create', 'local-work', 'origin/feat']);
  bare.repo.commit('x.txt', 'x\n');
  assert.equal((await pushed(bare)).result, 'FAILED', 'no change request to say it');
});

test('pushTarget: the branch name is the default, and a tracked name that differs is reported, not used', (t) => {
  const w = ownWorld(t);
  assert.deepEqual(sync.pushTarget(w.root, 'feat'), { remote: 'origin', remoteBranch: 'feat', elsewhere: null });
  w.repo.git(['switch', '-q', '--create', 'fix', 'origin/main']);
  assert.deepEqual(sync.pushTarget(w.root, 'fix'), { remote: 'origin', remoteBranch: 'fix', elsewhere: 'main' });
  assert.deepEqual(sync.pushTarget(w.root, 'fix', 'main'), { remote: 'origin', remoteBranch: 'main', elsewhere: null });
  assert.deepEqual(sync.pushTarget(w.root, 'fix', 'other'), { remote: 'origin', remoteBranch: 'fix', elsewhere: 'main' });
});

// ====================================================================== attributes that hide a diff

test('push: an attribute that turns the diff off does not hide an added skip: committed, binary, or local', async (t) => {
  const cases = [
    ['a committed .gitattributes with -diff', (w) => w.repo.commit('.gitattributes', '*.test.ts -diff\n')],
    ['a committed .gitattributes with binary', (w) => w.repo.commit('.gitattributes', '*.test.ts binary\n')],
    ['.git/info/attributes', (w) => fs.writeFileSync(path.join(w.root, '.git', 'info', 'attributes'), '*.test.ts -diff\n')],
  ];
  for (const [name, hide] of cases) {
    const w = ownWorld(t);
    hide(w);
    w.repo.commit('a.test.ts', "it.skip('x', () => {});\n");
    const r = await pushed(w);
    assert.equal(r.reason, 'WEAKENS_CHECKS', `${name}: ${r.text}`);
    assert.match(r.text, /skips a test/);
  }
});

// ================================================================================ globs and newlines

test('push: a protected path with a line break in its name is still protected', async (t) => {
  const w = ownWorld(t);
  w.repo.commit('.github/workflows/a\nb.yml', 'on: push\n');
  const r = await pushed(w);
  assert.equal(r.reason, 'PROTECTED_PATHS', r.text);
  assert.equal(r.text.split('\n').filter((line) => line.startsWith('PUSH_RESULT=')).length, 1);
});

// ============================================================================ state while a push runs

test('push: state that another command wrote during the push is kept', async (t) => {
  const w = ownWorld(t);
  const head = w.repo.commit('src/more.txt', 'more\n');
  w.patchState({}); // the file exists before the push, as it does in a loop
  const writer = path.join(w.repo.dir, 'write-state.cjs');
  fs.writeFileSync(writer, `const fs = require('fs'); const f = process.argv[2]; const s = JSON.parse(fs.readFileSync(f, 'utf8')); s.timeouts = 7; fs.writeFileSync(f, JSON.stringify(s));\n`);
  fs.writeFileSync(path.join(w.root, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n'${process.execPath}' '${writer}' '${statePath(w.root, 'feat')}'\n`, { mode: 0o755 });
  const r = await pushed(w);
  assert.equal(r.result, 'OK', r.text);
  const st = w.state();
  assert.equal(st.timeouts, 7, 'what the other command wrote');
  assert.equal(st.last_pushed_sha, head, 'and what this push recorded');
  assert.equal(st.pushes.length, 1);
});

// =================================================================================== the remote is down

test('push: NOTHING_TO_PUSH is said only when the remote was read; an unreachable remote is FAILED and says so', async (t) => {
  const w = ownWorld(t);
  const read = await pushed(w);
  assert.equal(read.result, 'NOTHING_TO_PUSH');
  assert.match(read.text, /already at this commit/);
  w.repo.git(['remote', 'set-url', 'origin', path.join(w.repo.dir, 'gone.git')]); // the clone still remembers origin/feat at its head
  const down = await pushed(w);
  assert.equal(down.result, 'FAILED', down.text);
  assert.equal(down.text.split('\n')[0], 'PUSH_RESULT=FAILED');
  assert.match(down.text, /could not be read/);
  assert.match(down.text, /could not be read \(fatal: .*does not appear to be a git repository\)/, 'the reason is the fatal line, not the last line of the advice that follows it');
  assert.doesNotMatch(down.text, /NOTHING_TO_PUSH/);
});

test('push: the reason a remote could not be read is the first "fatal:" line of git, else its last two lines', (t) => {
  const reasonWhen = (said) => {
    const w = ownWorld(t); // the clone remembers origin/feat at its head, so a remote that cannot be asked ends as FAILED
    const PATH = gitShim(w, `if [ "$1" = ls-remote ]; then printf '${said}' >&2; exit 128; fi`);
    const lines = printed(cikit(w, ['push'], { env: { PATH } }));
    assert.equal(lines[0], 'PUSH_RESULT=FAILED', lines.join('\n'));
    return /could not be read \((.*)\), so it is not known/.exec(lines.join('\n'))?.[1];
  };
  assert.equal(reasonWhen('ssh: no route\\nfatal: first\\nfatal: second\\nhint: advice\\n'), 'fatal: first');
  assert.equal(reasonWhen('warning: one\\nerror: two\\nerror: three\\n'), 'error: two; error: three');
  assert.equal(reasonWhen('only one line\\n'), 'only one line');
  assert.equal(reasonWhen('fatal: first\\n\\nPlease make sure\\nand the repository exists.\\n'), 'fatal: first');
});

// ================================================================================== merge commits

/** A branch `side` with a commit, merged into `feat` with changes of the merge's own: a protected file and a skipped test. */
function evilMerge(w) {
  w.repo.git(['switch', '-q', '--create', 'side', 'feat']);
  w.repo.commit('side.txt', 's\n');
  w.repo.git(['switch', '-q', 'feat']);
  w.repo.commit('own.txt', 'o\n');
  w.repo.git(['merge', '--no-ff', '--no-commit', 'side']);
  fs.mkdirSync(path.join(w.root, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(w.root, '.github', 'workflows', 'ci.yml'), 'on: push\n');
  fs.writeFileSync(path.join(w.root, 'evil.test.ts'), "it.skip('x', () => {});\n");
  w.repo.git(['add', '--all']);
  w.repo.git(['commit', '-q', '-m', 'merge side']);
}

test('push: a merge commit with changes of its own is read: an evil merge is refused, a pure merge is not', async (t) => {
  const w = ownWorld(t);
  evilMerge(w);
  const before = remoteRef(w);
  const protectedPaths = await pushed(w);
  assert.equal(protectedPaths.reason, 'PROTECTED_PATHS', protectedPaths.text);
  assert.match(protectedPaths.text, /\.github\/workflows\/ci\.yml/);
  assert.equal((await pushed(w, { allow_protected: true })).reason, 'WEAKENS_CHECKS');
  assert.equal(remoteRef(w), before);
  assert.equal((await pushed(w, { allow_protected: true, allow_weakening: true })).result, 'OK');

  // A merge that only joins two histories has nothing of its own.
  const pure = ownWorld(t);
  pure.repo.git(['switch', '-q', '--create', 'side', 'feat']);
  pure.repo.commit('side.txt', 's\n');
  pure.repo.git(['switch', '-q', 'feat']);
  pure.repo.commit('own.txt', 'o\n');
  pure.repo.git(['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
  assert.equal((await pushed(pure)).result, 'OK');
});

test('push: with a git older than 2.36 merge commits are not read, and one Note line says so', (t) => {
  const w = ownWorld(t);
  evilMerge(w);
  const PATH = gitShim(w, 'if [ "$1" = --version ]; then echo "git version 2.30.1"; exit 0; fi');
  const lines = printed(cikit(w, ['push'], { env: { PATH } }));
  assert.match(lines[0], /^PUSH_RESULT=OK /, lines.join('\n'));
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^Note: merge commits were not read/);
  assert.match(lines[2], /^Next: /);
  // With no merge commit in the push there is nothing to say.
  const plain = ownWorld(t);
  plain.repo.commit('src/more.txt', 'more\n');
  const quiet = printed(cikit(plain, ['push'], { env: { PATH: gitShim(plain, 'if [ "$1" = --version ]; then echo "git version 2.30.1"; exit 0; fi') } }));
  assert.equal(quiet.length, 2);
});

/** An octopus merge (three parents) of two side branches into `feat`, with changes of the merge's own: `files` is {path: text}. */
function octopusMerge(w, files = {}) {
  for (const side of ['side1', 'side2']) {
    w.repo.git(['switch', '-q', '--create', side, 'feat']);
    w.repo.commit(`${side}.txt`, `${side}\n`);
    w.repo.git(['switch', '-q', 'feat']);
  }
  w.repo.commit('own.txt', 'o\n');
  w.repo.git(['merge', '--no-commit', 'side1', 'side2']);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(w.root, file)), { recursive: true });
    fs.writeFileSync(path.join(w.root, file), text);
  }
  w.repo.git(['add', '--all']);
  w.repo.git(['commit', '-q', '-m', 'octopus']);
  assert.equal(w.repo.git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length, 4, 'a merge of three parents');
}

test('push: an octopus merge (three parents) is read too: a protected file added in it is refused, a skipped test after that', async (t) => {
  const w = ownWorld(t);
  octopusMerge(w, { '.github/workflows/ci.yml': 'on: push\n', 'evil.test.ts': "it.skip('x', () => {});\n" });
  const before = remoteRef(w);
  const protectedPaths = await pushed(w);
  assert.equal(protectedPaths.reason, 'PROTECTED_PATHS', protectedPaths.text);
  assert.match(protectedPaths.text, /\.github\/workflows\/ci\.yml/);
  assert.equal((await pushed(w, { allow_protected: true })).reason, 'WEAKENS_CHECKS');
  assert.equal(remoteRef(w), before, 'nothing went out');
  assert.equal((await pushed(w, { allow_protected: true, allow_weakening: true })).result, 'OK');
});

test('push: a line added by an octopus merge counts whole, the columns of the combined diff left off', async (t) => {
  const w = ownWorld(t);
  octopusMerge(w, { 'ci/job.yml': 'steps:\n  if: false\n' });
  const refused = await pushed(w);
  assert.equal(refused.reason, 'WEAKENS_CHECKS', refused.text);
  assert.match(refused.text, /disables a CI job or step: if: false/);
});

test('push: an octopus merge with nothing of its own is not refused, and says nothing', async (t) => {
  const w = ownWorld(t);
  octopusMerge(w);
  const lines = printed(cikit(w, ['push']));
  assert.match(lines[0], /^PUSH_RESULT=OK /, lines.join('\n'));
  assert.equal(lines.length, 2, 'the result line and the Next line');
});

test('push: an octopus merge that cannot be read is refused as PROTECTED_PATHS naming the merge, unless a person allows it', (t) => {
  const w = ownWorld(t);
  octopusMerge(w);
  const merge = w.repo.head();
  const PATH = gitShim(w, 'case " $* " in *" log --min-parents=3 -c "*) echo "fatal: cannot read" >&2; exit 128;; esac');
  const refused = printed(cikit(w, ['push'], { env: { PATH } }));
  assert.equal(refused[0], 'PUSH_RESULT=REFUSED reason=PROTECTED_PATHS', refused.join('\n'));
  assert.ok(refused.join('\n').includes(merge.slice(0, 7)), 'the merge is named');
  assert.match(refused.join('\n'), /--allow-protected/);
  const allowed = printed(cikit(w, ['push', '--allow-protected'], { env: { PATH } }));
  assert.match(allowed[0], /^PUSH_RESULT=OK /, allowed.join('\n'));
});

test('push: with a git older than 2.36 an octopus merge is still read, and the note counts the other merges only', (t) => {
  const w = ownWorld(t);
  octopusMerge(w, { '.github/workflows/ci.yml': 'on: push\n' });
  const PATH = gitShim(w, 'if [ "$1" = --version ]; then echo "git version 2.30.1"; exit 0; fi');
  const lines = printed(cikit(w, ['push'], { env: { PATH } }));
  assert.equal(lines[0], 'PUSH_RESULT=REFUSED reason=PROTECTED_PATHS', lines.join('\n'));
  const calm = ownWorld(t);
  octopusMerge(calm);
  const quiet = printed(cikit(calm, ['push'], { env: { PATH: gitShim(calm, 'if [ "$1" = --version ]; then echo "git version 2.30.1"; exit 0; fi') } }));
  assert.equal(quiet.length, 2, `no merge of two parents was skipped, so no note: ${quiet.join('\n')}`);
});

// ================================================================================== no provider

test('push: with no provider that can be loaded the push goes on, and one Note line names why', (t) => {
  const w = ownWorld(t);
  w.repo.commit('src/more.txt', 'more\n');
  const run = cikit(w, ['push'], { env: { CIKIT_PROVIDER: path.join(w.repo.dir, 'missing.mjs') } });
  assert.equal(run.status, 0, run.stderr);
  const lines = printed(run);
  assert.match(lines[0], /^PUSH_RESULT=OK sha=[0-9a-f]{7} mode=fast-forward to=origin\/feat$/);
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^Note: could not tell whether CI is still running \(.*missing\.mjs/);
  assert.match(lines[2], /^Next: /);
  assert.equal(remoteRef(w), w.repo.head());
  // Refusals that git alone gives come first, with no note; a bad number is still a usage error.
  w.repo.git(['checkout', '-q', '--detach']);
  assert.equal(printed(cikit(w, ['push'], { env: { CIKIT_PROVIDER: path.join(w.repo.dir, 'missing.mjs') } })).length, 2);
  assert.equal(cikit(w, ['push', '--pr', 'x'], { env: { CIKIT_PROVIDER: path.join(w.repo.dir, 'missing.mjs') } }).status, 2);
});

// ================================================================================== boolean flags

test('push: a boolean flag with a value is a usage error, and only true counts for the guard', async (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  w.repo.commit('src/more.txt', 'more\n');
  for (const flag of ['--now=0', '--now=false', '--allow-protected=false', '--allow-weakening=', '--no-now=1']) {
    const run = cikit(w, ['push', flag]);
    assert.equal(run.status, 2, flag);
    assert.match(run.stderr, /takes no value/, flag);
    assert.equal(run.stdout, '', flag);
  }
  assert.equal(cikit(w, ['sync', '--apply=no']).status, 2);
  // The library does not take a text for a flag either.
  assert.equal((await pushed(w, { now: '0' })).reason, 'CI_STILL_GREEN_PENDING');
  assert.equal((await pushed(w, { now: true })).result, 'OK');
  const guarded = ownWorld(t);
  guarded.repo.commit('.github/workflows/ci.yml', "continue-on-error: true\n");
  assert.equal((await pushed(guarded, { allow_protected: 'false' })).reason, 'PROTECTED_PATHS');
  assert.equal((await pushed(guarded, { allow_protected: true, allow_weakening: 'no' })).reason, 'WEAKENS_CHECKS');
});

// ====================================================================== names that begin with a dash

test('push: a branch named -b is pushed as a branch, not read as an option', async (t) => {
  const w = ownWorld(t);
  w.repo.git(['update-ref', 'refs/heads/-b', 'HEAD']);
  w.repo.git(['symbolic-ref', 'HEAD', 'refs/heads/-b']);
  const head = w.repo.commit('dash.txt', 'd\n');
  const r = await pushed(w);
  assert.equal(r.result, 'OK', r.text);
  assert.match(r.text.split('\n')[0], /to=origin\/-b$/);
  assert.equal(remoteRef(w, '-b'), head);
  assert.equal((await pushed(w)).result, 'NOTHING_TO_PUSH');
});

test('push: a push remote that begins with a dash is a remote name, never an option', async (t) => {
  const w = ownWorld(t);
  w.repo.git(['remote', 'add', '--', '-r', w.repo.origin]);
  w.repo.git(['config', 'branch.feat.pushRemote', '-r']);
  w.repo.commit('src/more.txt', 'more\n');
  const r = await pushed(w);
  assert.equal(r.result, 'OK', r.text);
  assert.match(r.text.split('\n')[0], /to=-r\/feat$/);
  assert.equal(remoteRef(w), w.repo.head());
});

test('push: a push remote that looks like an option runs nothing', async (t) => {
  const w = ownWorld(t);
  const mark = path.join(w.repo.dir, 'ran');
  const script = path.join(w.repo.dir, 'evil.sh');
  fs.writeFileSync(script, `#!/bin/sh\n: > '${mark}'\n`, { mode: 0o755 });
  for (const option of [`--receive-pack=${script}`, `--upload-pack=${script}`, `--exec=${script}`]) {
    w.repo.git(['config', 'branch.feat.pushRemote', option]);
    w.repo.commit(`src/${path.basename(option.split('=')[0])}.txt`, 'x\n');
    const r = await pushed(w);
    assert.notEqual(r.result, 'OK', `${option}: ${r.text}`);
    assert.ok(!fs.existsSync(mark), `${option} ran a program`);
    assert.equal(r.text.split('\n')[0].startsWith('PUSH_RESULT='), true);
  }
});
