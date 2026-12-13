// The guard and the files a shell command changes: the .cikit folder wherever the command runs, protected paths, and the
// words of a command that only look like paths. (The rules about git and polling are in guard.test.mjs.)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { guardCommand, guardEdit, isDryRun } from '../../lib/guard.mjs';
import { start } from '../../lib/next.mjs';
import { loadState } from '../../lib/state.mjs';
import fake from '../support/fake-provider.mjs';
import { ownWorld, useWorld } from '../support/next-world.mjs';
import { startClock } from '../support/speed.mjs';

useWorld();

async function armed(t, scenario = {}) {
  const w = ownWorld(t, scenario);
  await start({ root: w.root, cfg: w.cfg, provider: fake });
  return w;
}

const decisionOf = (answer) => answer?.decision ?? 'allow';
const settings = (w, cfg) => fs.writeFileSync(path.join(w.root, '.cikitrc.json'), JSON.stringify(cfg));

/** {command: decision} for commands run in `cwd` (the work tree by default), with no provider to ask. */
async function decisions(w, commands, cwd = w.root) {
  const found = {};
  for (const command of commands) found[command] = decisionOf(await guardCommand(command, cwd, { provider: null }));
  return found;
}
const all = (commands, decision) => Object.fromEntries(commands.map((command) => [command, decision]));

// ------------------------------------------------------------------------------ where the command runs

test('guard paths: a command that changes .cikit after a cd is denied, whatever the folder it started in', async (t) => {
  const w = await armed(t);
  const denied = [
    'cd .cikit && rm -rf state',
    'cd .cikit; rm state/x.json',
    'cd ./.cikit/state && rm -f feat.json',
    `cd ${path.join(w.root, '.cikit')} && rm -rf state`,
    'cd src && cd ../.cikit && rm x',
    'pushd .cikit && rm x',
    'pushd .cikit >/dev/null; mv state /tmp/gone',
    'cd .cikit && echo {} > state/x.json',
    'cd .cikit && tee state/x',
    'cd .cikit && cp /tmp/x state/y',
    'cd .cikit && sed -i s/a/b/ state/x.json',
    "bash -c 'cd .cikit && rm -rf state'",
    'cd .cikit && (rm x)',
    'cd .cikit/state && rm ../ESCALATE.md',
    'cd .CIKIT && rm x',
  ];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
  const fine = [
    'cd src && rm -rf state',
    'cd .cikit && cd .. && rm -rf state',
    'cd .cikit && cd ../src && rm a.ts',
    'cd .cikit; ls state',
    'cd .cikit && cat state/x.json > /tmp/y',
    'cd .cikit && cp state/x.json /tmp/y',
    'cd src && rm .cikit-note',
    'cd .cikit && rm /tmp/other',
    'cd .cikit && rm ../src/a.ts',
  ];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
});

test('guard paths: a command that runs inside the .cikit folder changes it with relative paths too', async (t) => {
  const w = await armed(t);
  const kit = path.join(w.root, '.cikit');
  assert.equal(decisionOf(await guardCommand('rm -f state/x.json', kit, { provider: null })), 'deny');
  assert.equal(decisionOf(await guardCommand('echo x > state/x.json', kit, { provider: null })), 'deny');
  assert.equal(decisionOf(await guardCommand('rm x.json', path.join(kit, 'state'), { provider: null })), 'deny');
  assert.equal(decisionOf(await guardCommand('rm -rf .', kit, { provider: null })), 'deny');
  assert.equal(decisionOf(await guardCommand('rm ../src/a.ts', kit, { provider: null })), 'allow', 'a target outside it');
  assert.equal(decisionOf(await guardCommand('cat state/x.json', kit, { provider: null })), 'allow');
  assert.equal(decisionOf(await guardCommand('git status', kit, { provider: null })), 'allow');
  assert.equal(decisionOf(await guardCommand('rm -f state/x.json', path.join(w.root, 'src'), { provider: null })), 'allow', 'src/state is another file');
});

test('guard paths: a word that is a pattern which can match .cikit is denied under a writer, one that cannot is not', async (t) => {
  const w = await armed(t);
  const denied = ['rm -rf .cikit*', 'rm -rf .ciki?', 'rm -rf .c*', 'rm -rf .[c]ikit', 'rm -rf .ci{k,x}it', 'rm -rf .*/state', 'rm -rf ./.cik*/state/x', 'rm -rf .CIK*', 'mv .c* /tmp/gone', 'tee .cikit* < /dev/null', 'echo x > .cik*'];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
  const fine = ['rm -rf *', 'rm -rf ?cikit', 'rm -rf .git*', 'rm -rf .g*', 'rm -rf src/.c*', 'rm -rf .cikitx*', 'rm -rf .[a]ikit', 'ls .cikit*', 'cat .c*', 'rm -rf cikit*'];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
  assert.equal(decisionOf(await guardCommand('rm -rf ../.cik*', path.join(w.root, 'src'), { provider: null })), 'deny');
  assert.equal(decisionOf(await guardCommand('rm -rf .c*', path.join(w.root, 'src'), { provider: null })), 'allow');
});

test('guard paths: a writer that xargs runs on what a command that names .cikit printed is denied', async (t) => {
  const w = await armed(t);
  const denied = [
    'ls .cikit | xargs rm',
    'ls .cikit/state | xargs rm -f',
    "find .cikit -name '*.json' | xargs rm -rf",
    'find .cikit -type f -print0 | xargs -0 rm',
    'cat .cikit/ESCALATE.md | xargs -I{} mv {} /tmp',
    'ls .cikit | sudo xargs rm',
    'ls .cikit | xargs -n 1 -P 4 rm',
  ];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
  const fine = ['xargs rm < files.txt', 'ls .cikit | xargs cat', 'ls .cikit | xargs -n1 echo', 'ls src | xargs rm', 'ls .cikit | xargs', 'git ls-files | xargs rm'];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
});

test('guard paths: the .cikit folder is found by its real path as well as by the name it was reached by', async (t) => {
  const w = await armed(t);
  const alias = path.join(w.repo.dir, 'alias');
  fs.symlinkSync(w.root, alias);
  assert.equal(decisionOf(await guardCommand(`rm -rf ${path.join(alias, '.cikit', 'state')}`, w.root, { provider: null })), 'deny');
  assert.equal(decisionOf(await guardCommand('rm -rf state', path.join(alias, '.cikit'), { provider: null })), 'deny');
});

// ------------------------------------------------------------------------- words that only look like paths

test('guard paths: sed and perl are judged by their file arguments, not by their script', async (t) => {
  const w = await armed(t);
  const fine = ["sed -i '/.cikit/d' .gitignore", "sed -i -e 's/a/.cikit/' src/a.ts", "sed -i.bak 's#.cikit#x#' src/a.ts", "sed -n '/.cikit/p' .cikit/state/x.json", "sed -e 's/a/b/' .cikit/state/x.json", "perl -pi -e 's/.cikit/x/' src/a.ts", "sed -i --expression='s/.cikit/x/' src/a.ts", "sed -i -f .cikit/script.sed src/a.ts"];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
  const denied = ["sed -i 's/a/b/' .cikit/state/x.json", "sed -i.bak -e 's/x/y/' .cikit/a", "sed -i -e 's/a/b/' -e 's/c/d/' .cikit/a", "sed --in-place 's/a/b/' .cikit/a", "sed -ni '/a/p' .cikit/a", "perl -pi -e 's/x/y/' .cikit/a", "perl -i.bak -pe 's/x/y/' .cikit/a", "sed -i 's/a/b/' src/a.ts .cikit/state/x.json"];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
  const kit = path.join(w.root, '.cikit');
  assert.equal(decisionOf(await guardCommand("sed -i 's/a/b/' ../src/a.ts", kit, { provider: null })), 'allow', 'the script is not a path, even when it would be one inside .cikit');
  assert.equal(decisionOf(await guardCommand("sed -i 's/a/b/' state/x.json", kit, { provider: null })), 'deny');
});

test('guard paths: find is judged by its start paths and by what it deletes or runs, not by a name in its expression', async (t) => {
  const w = await armed(t);
  const fine = ["find . -path ./.cikit -prune -o -name '*.tmp' -delete", "find . -name '*.tmp' -delete", 'find src -name .cikit -delete', 'find .cikit -exec cat {} +', 'find .cikit -name x', 'find . -path "./.cikit/*" -prune -o -type f -print', 'find src -exec rm {} \\;', 'find . -not -path ./.cikit -delete', 'find .cikit -fprint out.txt -name x'];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
  const denied = ['find . -path "./.cikit/*" -delete', 'find .cikit -delete', 'find .cikit -type f -delete', 'find .cikit -type f -exec rm {} +', 'find src .cikit -name x -exec rm {} \\;', 'find ./.cikit -execdir mv {} /tmp \\;', 'find src -fprint .cikit/out.txt'];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
});

// ---------------------------------------------------------------------------------- protected paths

test('guard paths: a shell command that writes a protected path asks, as an edit of it does', async (t) => {
  const w = await armed(t);
  const asked = [
    'echo x > .cikitrc.json',
    'echo x >> .cikitrc.json',
    "sed -i 's/a/b/' .github/workflows/ci.yml",
    'rm .github/workflows/ci.yml',
    'mv x .github/workflows/ci.yml',
    'cp x tsconfig.json',
    'tee jest.config.ts < /dev/null',
    'echo x >> Jenkinsfile',
    'touch apps/web/tsconfig.app.json',
    'cd .github/workflows && rm ci.yml',
    "perl -pi -e 's/a/b/' codecov.yml",
    'dd if=x of=.eslintrc.json',
    'bash -c "echo x > .gitlab-ci.yml"',
    'truncate -s 0 vitest.config.ts',
  ];
  const found = await decisions(w, asked);
  assert.deepEqual(Object.values(found).filter((decision) => decision !== 'ask'), [], JSON.stringify(Object.entries(found).filter(([, d]) => d !== 'ask')));
  const answer = await guardCommand('echo x > .github/workflows/ci.yml', w.root, { provider: null });
  assert.equal(answer.decision, 'ask');
  assert.match(answer.reason, /\.github\/workflows\/ci\.yml/);
  assert.match(answer.reason, /\.github\/workflows\/\*\*/, 'names the pattern it matched');
  const fine = ['cat .github/workflows/ci.yml', 'cp .github/workflows/ci.yml /tmp/x', 'touch src/a.ts', 'echo x > src/tsconfig-notes.md', 'grep -r a .cikitrc.json', 'sed -n p tsconfig.json', 'ls .github/workflows', 'rm src/a.ts', 'cat tsconfig.json > /tmp/x'];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
});

test('guard paths: a deny for .cikit wins over an ask for a protected path, and a custom list of protected paths is used', async (t) => {
  const w = await armed(t);
  assert.equal(decisionOf(await guardCommand('rm .cikitrc.json .cikit/state/x', w.root, { provider: null })), 'deny');
  settings(w, { guard: { protected_paths: ['docs/**', 7, null] } });
  assert.equal(decisionOf(await guardCommand('rm docs/a.md', w.root, { provider: null })), 'ask');
  assert.equal(decisionOf(await guardCommand('rm tsconfig.json', w.root, { provider: null })), 'allow');
  assert.equal(decisionOf(await guardCommand('echo x > .cikitrc.json', w.root, { provider: null })), 'ask', 'the settings file is always protected');
});

test('guard paths: protected paths and the settings file match whatever the case of the name', async (t) => {
  const w = await armed(t);
  for (const file of ['.CIKITRC.JSON', '.CikitRC.json', '.GitHub/Workflows/CI.yml', 'TSCONFIG.json', 'JENKINSFILE', 'Apps/Web/TsConfig.App.json']) {
    assert.equal(decisionOf(guardEdit({ file, newText: 'x', cwd: w.root })), 'ask', `edit ${file}`);
    assert.equal(decisionOf(await guardCommand(`echo x > ${file}`, w.root, { provider: null })), 'ask', `command ${file}`);
  }
  assert.match(guardEdit({ file: '.GitHub/Workflows/CI.yml', newText: 'x', cwd: w.root }).reason, /\.github\/workflows\/\*\*/, 'the rule is shown as it is written in the settings');
  assert.equal(decisionOf(guardEdit({ file: '.CIKIT/state/x', newText: 'x', cwd: w.root })), 'deny');
});

// ------------------------------------------------------------------------------- polling and pushes

test('guard paths: a loop that runs cikit next or cikit wait with any sleep at all is denied', async (t) => {
  const w = await armed(t);
  const denied = [
    'while true; do cikit next; sleep 5; done',
    'until cikit wait; do sleep $N; done',
    'for i in 1 2 3; do cikit next; sleep 1; done',
    'while true; do cikit next --json; sleep $X; done',
    'while :; do ./bin/cikit next; sleep 0.5; done',
    'bash -c "while true; do cikit wait --timeout 1m; sleep 2; done"',
    'while true; do npx cikit next; sleep 3; done',
  ];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
  const fine = ['while true; do ls; sleep 1; done', 'cikit next; sleep 5', 'while true; do cikit push; sleep 1; done', 'while true; do cikit next; break; done', 'for i in 1 2; do echo $i; sleep 2; done'];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
});

test('guard paths: a push that mirrors every ref is a force push', async (t) => {
  const w = await armed(t);
  const denied = ['git push --mirror', 'git push --mirror origin', 'git push origin --mirror', 'git -C . push --mirror'];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
  assert.equal(decisionOf(await guardCommand('git push --mirror --dry-run', w.root, { provider: null })), 'allow');
});

test('guard paths: the reason for a long sleep is about holding up the conversation, not only about CI', async (t) => {
  const w = await armed(t);
  const sleepy = await guardCommand('sleep 60 && ls', w.root, { provider: null });
  assert.equal(sleepy.decision, 'deny');
  assert.match(sleepy.reason, /sleep/i);
  assert.match(sleepy.reason, /cikit wait/, 'and it still says what to do when the wait is for CI');
  const watching = await guardCommand('watch -n 30 ls', w.root, { provider: null });
  assert.match(watching.reason, /watch/i);
  const loop = await guardCommand('while true; do cikit next; sleep 5; done', w.root, { provider: null });
  assert.match(loop.reason, /CI/);
});

test('guard paths: one isDryRun reads the dry-run options of a push', () => {
  for (const args of [['--dry-run'], ['-n'], ['-fn'], ['--dry-run=true'], ['origin', '--dry-run', 'feat'], ['-un']]) assert.equal(isDryRun(args), true, args.join(' '));
  for (const args of [[], ['origin', 'feat'], ['-f'], ['-o', 'n'], ['--dry'], ['-u']]) assert.equal(isDryRun(args), false, args.join(' '));
});

test('guard paths: a commit message in a here-document inside a substitution is text; a quoted parenthesis does not hide a command', async (t) => {
  const w = await armed(t);
  const message = 'git commit -m "$(cat <<\'EOF\'\nfix: a ) and `rm -rf .cikit` and git push -f ( here\nEOF\n)"';
  assert.equal(decisionOf(await guardCommand(message, w.root, { provider: null })), 'allow');
  assert.equal(decisionOf(await guardCommand('git commit -F - <<\'EOF\'\nsleep 60 && gh pr checks ) `x`\nEOF', w.root, { provider: null })), 'allow');
  const hidden = ['echo "$(echo \')\'; git push -f)"', 'echo $(echo ")" ; rm -rf .cikit)', 'echo $(echo a # ) \ngit push -f)', 'x=$(ls; (cd .cikit; rm state))'];
  assert.deepEqual(await decisions(w, hidden), all(hidden, 'deny'));
});

test('guard paths: a script given to a shell in a here-document is judged like any other command line', async (t) => {
  const w = await armed(t);
  const denied = ['bash <<EOF\ngit push -f\nEOF', "sh -s <<'EOF'\nrm -rf .cikit\nEOF", 'sudo zsh <<EOF\nsleep 60 && ls\nEOF', 'bash <<EOF && ls\ncd .cikit && rm x\nEOF'];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
  const fine = ['cat <<EOF\ngit push -f\nEOF', 'python3 <<EOF\nrm -rf .cikit\nEOF', 'bash -c "ls" <<EOF\ngit push -f\nEOF', 'bash <<EOF\necho hello\nEOF'];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
});

// A pattern word that a regular expression cannot take ("too large") must not blind the rest of the line.
const OVERSIZE = {
  'a* x 10000': 'a*'.repeat(10000),
  '{ x 10000': '{'.repeat(10000),
  '{ x 100000': '{'.repeat(100000),
  '{a,b} x 10000': '{a,b}'.repeat(10000),
  '[a-z] x 10000': '[a-z]'.repeat(10000),
  '?* x 10000': '?*'.repeat(10000),
  '{a,{b,c}} x 10000': '{a,{b,c}}'.repeat(10000),
};

test('guard paths: a pattern word too big for a regular expression does not hide a force push on the same line', async (t) => {
  const w = await armed(t);
  for (const [name, word] of Object.entries(OVERSIZE)) {
    const answer = await guardCommand(`git push -f; rm -rf ${word}b`, w.root, { provider: null });
    assert.equal(answer?.decision, 'deny', name);
    assert.match(answer.reason, /force/, name);
    const other = await guardCommand(`sleep 60 && ls; rm -rf ${word}b`, w.root, { provider: null });
    assert.equal(other?.decision, 'deny', `${name}: a long sleep`);
    const swept = await guardCommand(`cikit push --now; rm -rf ${word}b`, w.root, { provider: null });
    assert.equal(swept?.decision, 'ask', `${name}: an override`);
    await assert.doesNotReject(guardCommand(`rm -rf ${word}b`, w.root, { provider: null }), name);
    await assert.doesNotReject(guardCommand(`ls .cikit | xargs rm ${word}b`, w.root, { provider: null }), name);
  }
});

test('guard paths: a word of more than a kilobyte is judged by its text, and a run of stars is one star', async (t) => {
  const w = await armed(t);
  const big = 'x'.repeat(2000);
  assert.equal(decisionOf(await guardCommand(`rm -rf ${big}/.cikit/state`, w.root, { provider: null })), 'deny', 'the folder is named in the text');
  assert.equal(decisionOf(await guardCommand(`rm -rf ${big}`, w.root, { provider: null })), 'allow');
  assert.equal(decisionOf(await guardCommand(`rm -rf .c${'*'.repeat(10000)}`, w.root, { provider: null })), 'deny', 'ten thousand stars still reach .cikit');
  assert.equal(decisionOf(await guardCommand(`rm -rf .g${'*'.repeat(10000)}`, w.root, { provider: null })), 'allow');
  assert.equal(decisionOf(await guardCommand(`rm -rf ${'?'.repeat(3000)}`, w.root, { provider: null })), 'allow');
});

test('guard paths: if reading the files of a command fails, the other rules still answer', async (t) => {
  const w = await armed(t);
  // A loop whose working folder is not a path: reading the files of the command throws, the rest must not notice.
  const broken = { root: w.root, st: loadState(w.root), cfg: w.cfg, from: 7 };
  const options = { provider: null, loop: broken };
  assert.equal((await guardCommand('git push -f; rm -rf x', w.root, options))?.decision, 'deny');
  assert.equal((await guardCommand('sleep 60 && ls', w.root, options))?.decision, 'deny');
  assert.equal((await guardCommand('cikit push --now', w.root, options))?.decision, 'ask');
  assert.equal(await guardCommand('ls', w.root, options), null);
});

// ----------------------------------------------------------------------- paths that start with a variable

test('guard paths: a path that starts with a variable or a substitution is the kit when its text says so', async (t) => {
  const w = await armed(t);
  const denied = [
    'rm -rf "$PWD/.cikit"',
    'rm -rf ${PWD}/.cikit/state',
    'rm -rf $HOME/proj/.cikit',
    'rm -rf $ROOT/.cikit',
    'rm -rf "$(git rev-parse --show-toplevel)/.cikit"',
    'rm -rf `git rev-parse --show-toplevel`/.cikit/state',
    'rm -rf $(pwd)/.cikit',
    'rm -rf "$(pwd)"/.cikit/state/x.json',
    'echo {} > "$PWD/.cikit/state/x.json"',
    'cp x "$ROOT/.cikit/y"',
    'mv "$(pwd)/.cikit" /tmp/gone',
    'tee "${REPO}/.cikit/ESCALATE.md" < /dev/null',
    'sed -i s/a/b/ "$PWD/.cikit/state/x.json"',
    'rm -rf /.cikit',
    'rm -rf /.CIKIT/state',
    'dd if=x of=$ROOT/.cikit/y',
    'find $ROOT/.cikit -delete',
    'ls $ROOT/.cikit | xargs rm',
    'cd "$ROOT/.cikit" && rm -rf state',
  ];
  assert.deepEqual(await decisions(w, denied), all(denied, 'deny'));
  const fine = [
    'rm -rf "$PWD/src"',
    'rm "$HOME/.cikit-notes"',
    'cat "$PWD/.cikit/state/x"',
    'echo "$PWD/.cikit"',
    'rm -rf $HOME/cikit',
    'rm -rf "$(pwd)/src/.cikitx"',
    'cp "$ROOT/.cikit/state/x" /tmp/x',
    'ls $ROOT/.cikit | xargs cat',
    'rm -rf $HOME/.cikitrc',
  ];
  assert.deepEqual(await decisions(w, fine), all(fine, 'allow'));
});

test('guard paths: a command with hundreds of thousands of paths, patterns or folder changes is judged in a moment', async (t) => {
  const w = await armed(t);
  const clock = startClock();
  const lines = [
    `rm ${'a '.repeat(400000)}`,
    `rm ${Array.from({ length: 60000 }, (_, i) => `.c${i}*x`).join(' ')}`,
    `${'cd x; '.repeat(200000)}rm y`,
    `ls .cikit | xargs rm ${'b '.repeat(300000)}`,
    `find ${'x '.repeat(300000)} -delete`,
    `sed -i s/a/b/ ${'f '.repeat(300000)}`,
    `cp ${'../'.repeat(100000)}x y`,
    `rm ${'.cikit/'.repeat(100000)}`,
    `echo ${'x'.repeat(900000)} > ${'d/'.repeat(100000)}f`,
  ];
  for (const line of lines) {
    const answer = await guardCommand(line, w.root, { provider: null });
    assert.ok(answer === null || ['deny', 'ask'].includes(answer.decision));
  }
  assert.equal(decisionOf(await guardCommand(`rm ${'a '.repeat(300000)} .cikit/state`, w.root, { provider: null })), 'deny', 'the one word that matters is found among them');
  clock.assertWithin(20000, 'judging the commands');
});
