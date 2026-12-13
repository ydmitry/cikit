// Reading a command line the way the guard needs it: the simple commands it runs, with quotes taken off.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invocation, parseCommandLine } from '../../lib/shell.mjs';
import { startClock } from '../support/speed.mjs';

const wordsOf = (line) => parseCommandLine(line).commands.map((command) => command.words);

test('shell: a line is split at the operators that start a new command', () => {
  assert.deepEqual(wordsOf('a && b || c; d | e & f\ng'), [['a'], ['b'], ['c'], ['d'], ['e'], ['f'], ['g']]);
  assert.deepEqual(wordsOf('git push -f'), [['git', 'push', '-f']]);
  assert.deepEqual(wordsOf(''), []);
  assert.deepEqual(wordsOf('   \n  ;; '), []);
});

test('shell: an operator inside quotes or after a backslash stays in its word', () => {
  assert.deepEqual(wordsOf('git commit -m "fix; git push -f && x"'), [['git', 'commit', '-m', 'fix; git push -f && x']]);
  assert.deepEqual(wordsOf("echo 'a | b' \"c d\" e\\ f"), [['echo', 'a | b', 'c d', 'e f']]);
  assert.deepEqual(wordsOf('echo a\\;b'), [['echo', 'a;b']]);
  assert.deepEqual(wordsOf('echo "say \\"hi\\"; ls"'), [['echo', 'say "hi"; ls']]);
  assert.deepEqual(wordsOf('git push \\\n  -f'), [['git', 'push', '-f']], 'a backslash before a line break joins the lines');
});

test('shell: a comment ends the line, a # inside a word does not', () => {
  assert.deepEqual(wordsOf('ls # git push -f'), [['ls']]);
  assert.deepEqual(wordsOf('# git push -f\nls'), [['ls']]);
  assert.deepEqual(wordsOf('echo a#b'), [['echo', 'a#b']]);
  assert.deepEqual(wordsOf('echo "# not a comment"'), [['echo', '# not a comment']]);
});

test('shell: the targets of output redirections are kept apart from the words', () => {
  const writes = (line) => parseCommandLine(line).commands.map((command) => command.writes);
  assert.deepEqual(writes('echo x > .cikit/a'), [['.cikit/a']]);
  assert.deepEqual(writes('echo x >> log && echo y >out'), [['log'], ['out']]);
  assert.deepEqual(writes('make 2> err.txt'), [['err.txt']]);
  assert.deepEqual(writes('make &> all.txt'), [['all.txt']]);
  assert.deepEqual(writes('echo x >| forced'), [['forced']]);
  assert.deepEqual(writes('make 2>&1'), [[]], 'a copy of one descriptor onto another writes no file');
  assert.deepEqual(writes('make >&2'), [[]]);
  assert.deepEqual(writes('cat < in.txt'), [[]], 'a read is not a write');
  assert.deepEqual(wordsOf('echo x > a b'), [['echo', 'x', 'b']], 'the target is not one of the words');
  assert.deepEqual(wordsOf('echo 2 > a'), [['echo', '2']], 'only a number that touches the operator is a descriptor');
});

test('shell: the body of a here-document is not a command', () => {
  assert.deepEqual(wordsOf("cat <<'EOF' > notes.txt\ngit push -f\nsleep 60 && gh pr checks\nEOF\nls"), [['cat'], ['ls']]);
  assert.deepEqual(wordsOf('cat <<-END\n\tgit push -f\n\tEND\nls'), [['cat'], ['ls']]);
  assert.deepEqual(wordsOf('cat <<A <<B\none\nA\ntwo\nB\nls'), [['cat'], ['ls']], 'two here-documents on one line');
  assert.deepEqual(wordsOf('cat <<EOF\nnever closed\ngit push -f'), [['cat']], 'one that is never closed runs to the end');
  assert.deepEqual(wordsOf('cat <<< "a; b"'), [['cat']], 'a here-string is not a here-document');
});

test('shell: commands inside a subshell, a substitution or a backquote are commands too', () => {
  assert.deepEqual(wordsOf('(cd x && git push -f)'), [['cd', 'x'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf('echo $(git push -f) done'), [['echo', 'done'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf('echo `git push -f`'), [['echo'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf('echo "$(git push -f)"'), [['echo', ''], ['git', 'push', '-f']], 'the quoted word is there, with nothing in it');
  assert.deepEqual(wordsOf("echo '$(git push -f)'"), [['echo', '$(git push -f)']], 'single quotes keep it text');
  assert.deepEqual(wordsOf('echo $(echo $(git push -f))'), [['echo'], ['echo'], ['git', 'push', '-f']]);
});

test('shell: the text of sh -c, bash -c and eval is read as a command line of its own', () => {
  assert.deepEqual(wordsOf('bash -c "git push -f"').slice(1), [['git', 'push', '-f']]);
  assert.deepEqual(wordsOf("sh -lc 'ls; git push -f'").slice(1), [['ls'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf('eval "git push -f"').slice(1), [['git', 'push', '-f']]);
  assert.deepEqual(wordsOf("env FOO=1 zsh -c 'git push -f'").slice(1), [['git', 'push', '-f']]);
  assert.equal(parseCommandLine("bash -c 'while true; do sleep 60; done'").loop, true);
  assert.deepEqual(wordsOf('bash script.sh'), [['bash', 'script.sh']], 'no -c, nothing to read');
});

test('shell: the body of a substitution is read by the lexer, so a quote, a here-document or a comment in it hides the parenthesis it holds', () => {
  assert.deepEqual(wordsOf(`echo "$(echo ')'; git push -f)"`), [['echo', ''], ['echo', ')'], ['git', 'push', '-f']], 'a quoted parenthesis does not end it');
  assert.deepEqual(wordsOf('echo $(echo ")" ; git push -f)'), [['echo'], ['echo', ')'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf('echo $(echo a # ) git push -f\n)'), [['echo'], ['echo', 'a']], 'a comment hides it');
  assert.deepEqual(wordsOf('echo $(echo \\) ; git push -f)'), [['echo'], ['echo', ')'], ['git', 'push', '-f']], 'so does a backslash');
  const message = 'git commit -F - <<\'EOF\'\nfix: handle ) and `uname` here\nEOF';
  assert.deepEqual(wordsOf(message), [['git', 'commit', '-F', '-']]);
  const inSubstitution = 'git commit -m "$(cat <<\'EOF\'\nfix: a ) and `rm -rf x` and (\nEOF\n)"';
  assert.deepEqual(wordsOf(inSubstitution), [['git', 'commit', '-m', ''], ['cat']], 'the here-document inside the substitution is skipped');
  assert.deepEqual(wordsOf('echo $(echo $(echo ")"; ls); git push -f)'), [['echo'], ['echo'], ['echo', ')'], ['ls'], ['git', 'push', '-f']], 'a substitution inside a substitution');
  assert.deepEqual(wordsOf('echo `echo a; git push -f` done'), [['echo', 'done'], ['echo', 'a'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf('echo "`echo \'`\'; git push -f`"'), [['echo', ''], ['echo', '`'], ['git', 'push', '-f']], 'a quote in a backquote');
  assert.deepEqual(wordsOf('echo $(ls; (cd x; ls); git push -f)'), [['echo'], ['ls'], ['cd', 'x'], ['ls'], ['git', 'push', '-f']], 'a subshell inside it');
});

test('shell: a here-document given to a shell is a script, and its commands are read; one given to cat is not', () => {
  assert.deepEqual(wordsOf('bash <<EOF\ngit push -f\nEOF'), [['bash'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf("sh -s <<'EOF'\nls; git push -f\nEOF"), [['sh', '-s'], ['ls'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf('bash <<EOF && ls\ngit push -f\nEOF'), [['bash'], ['ls'], ['git', 'push', '-f']], 'the command it belongs to may end before the line does');
  assert.deepEqual(wordsOf('sudo bash <<EOF\nrm -rf x\nEOF'), [['sudo', 'bash'], ['rm', '-rf', 'x']]);
  assert.deepEqual(wordsOf('env A=1 zsh <<-EOF\n\tgit push -f\n\tEOF'), [['env', 'A=1', 'zsh'], ['git', 'push', '-f']]);
  assert.deepEqual(wordsOf('bash -c "ls" <<EOF\ngit push -f\nEOF'), [['bash', '-c', 'ls'], ['ls']], 'with -c the here-document is input, not the script');
  assert.deepEqual(wordsOf('cat <<EOF\ngit push -f\nEOF'), [['cat']]);
  assert.deepEqual(wordsOf('python3 <<EOF\ngit push -f\nEOF'), [['python3']]);
  assert.equal(parseCommandLine('bash <<EOF\nwhile true; do sleep 60; done\nEOF').loop, true);
});

test('shell: loop is true when a while, until or for loop starts a command', () => {
  assert.equal(parseCommandLine('while true; do sleep 60; done').loop, true);
  assert.equal(parseCommandLine('until gh run list; do sleep 60; done').loop, true);
  assert.equal(parseCommandLine('for i in 1 2 3; do sleep 30; done').loop, true);
  assert.equal(parseCommandLine('echo while; echo for').loop, false);
  assert.equal(parseCommandLine('git commit -m "while we wait"').loop, false);
});

test('shell: invocation names the program, past assignments, wrappers and loop keywords', () => {
  const run = (line) => invocation(parseCommandLine(line).commands.at(-1).words);
  assert.deepEqual(run('git push -f'), { name: 'git', args: ['push', '-f'] });
  assert.deepEqual(run('FOO=1 BAR=2 git push'), { name: 'git', args: ['push'] });
  assert.deepEqual(run('/usr/bin/git push'), { name: 'git', args: ['push'] });
  assert.deepEqual(run('sudo -u bob git push'), { name: 'git', args: ['push'] });
  assert.deepEqual(run('env -i A=b git push'), { name: 'git', args: ['push'] });
  assert.deepEqual(run('timeout -s KILL 60 sleep 30'), { name: 'sleep', args: ['30'] });
  assert.deepEqual(run('nice -n 5 time nohup git push'), { name: 'git', args: ['push'] });
  assert.deepEqual(invocation(parseCommandLine('while true; do git push -f; done').commands[1].words), { name: 'git', args: ['push', '-f'] }, 'a loop keyword in front is passed');
});

test('shell: invocation gives null for a command with nothing to run and for loop headers', () => {
  const names = (line) => parseCommandLine(line).commands.map((command) => invocation(command.words)?.name ?? null);
  assert.deepEqual(names('FOO=1'), [null]);
  assert.deepEqual(names('for i in a b; do echo $i; done'), [null, 'echo', null]);
  assert.deepEqual(names('while true; do sleep 60; done'), ['true', 'sleep', null]);
  assert.deepEqual(names('if x; then y; else z; fi'), ['x', 'y', 'z', null]);
});

test('shell: an unfinished quote, a lone backslash and unbalanced brackets end quietly', () => {
  for (const line of ['git push "-f', "git push '-f", 'git push \\', 'echo $(git push -f', 'echo `git push -f', 'echo )) ((', '$(', '`', '"', "'", '<<', '>', '2>&']) {
    assert.doesNotThrow(() => parseCommandLine(line), line);
  }
  assert.deepEqual(wordsOf('echo $(git push -f'), [['echo'], ['git', 'push', '-f']], 'an open substitution is read to the end');
});

test('shell: hostile input of a million characters is read in a moment', () => {
  const inputs = [
    'a;'.repeat(500000),
    '$('.repeat(300000),
    '"'.repeat(1000000),
    "'a".repeat(500000),
    '<<A '.repeat(200000),
    `git push ${' '.repeat(900000)}-f`,
    '(('.repeat(500000),
    `echo ${'\\'.repeat(999999)}`,
  ];
  const clock = startClock();
  for (const line of inputs) parseCommandLine(line);
  clock.assertWithin(3000, 'reading the lines');
});
