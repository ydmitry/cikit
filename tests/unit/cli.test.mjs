// The command line as a whole, through the real bin/cikit: `help`, and a provider call that never settles (a command that ends
// before it has finished exits 70). The exit codes are in cli-exit.test.mjs, `doctor` in cli-doctor.test.mjs and `digest` in
// cli-digest.test.mjs, so that no file takes long on a loaded machine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { commands } from '../../lib/cli.mjs';
import { BIN, chk, cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { run } from '../support/wait-world.mjs';
import { NEVER, TINY, WELL_UNDER_DEFAULT, writeWrapped } from '../support/wrapped-provider.mjs';

useWorld();

const RESULT_LINE = /^(?:CI_VERDICT|CIKIT_NEXT)=/m;

// =================================================================================================== help

test('help: the first line names the version; every command of the table, its subcommands, the settings and the exit codes are in it', () => {
  const r = spawnSync(process.execPath, [BIN, 'help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  const text = r.stdout;
  assert.match(text.split('\n')[0], /^cikit 0\.2\.0 - /);
  for (const name of Object.keys(commands)) assert.match(text, new RegExp(`^ {2}cikit ${name}\\b`, 'm'), `the command ${name}`);
  for (const piece of ['cikit threads reply <threadId>', 'resolve <threadId>', 'ack <reviewId', 'cikit hook pretooluse|stop|autowatch', 'cikit loop --agent', '--exit-code']) {
    assert.ok(text.includes(piece), `help names ${piece}`);
  }
  assert.match(text, /^Settings: .*\.cikitrc\.json.*CIKIT_/m);
  assert.match(text, /^Exit codes: .*2 for a usage error, 70 for an unexpected error/m);
  assert.doesNotMatch(text, /not built/);
});

test('help: says what --exit-code gives for wait and for next, and that a usage error is 2', () => {
  const text = spawnSync(process.execPath, [BIN, 'help'], { encoding: 'utf8' }).stdout;
  assert.match(text, /^ {2}cikit wait --exit-code: 0 green, 1 red, 2 escalate or escalated, 3 anything else/m);
  assert.match(text, /^ {2}cikit next --exit-code: 0 done, 2 escalate or escalated, 3 wait, 1 anything else/m);
  assert.match(text, /^Exit codes: .*2 for a usage error/m);
});

// ============================================================================ a call that never settles

test('a change() that never settles: next and wait give ERROR at the deadline, with a code that is not 0, and say which call', (t) => {
  const w = ownWorld(t);
  const env = { CIKIT_PROVIDER: writeWrapped(w, `change() { return ${NEVER}; }`), ...TINY };
  const started = Date.now();
  const next = cikit(w, ['next', '--exit-code'], { env });
  assert.match(next.stdout, /^CIKIT_NEXT=ERROR\n/);
  assert.match(next.stdout, /provider probe did not answer change\(\) within 0\.3 s/);
  assert.equal(next.status, 1);
  const waited = run(w, ['wait', '--quiet', '--exit-code'], { env });
  assert.match(waited.stdout, /^CI_VERDICT=ERROR/);
  assert.match(waited.stdout, /provider probe did not answer change\(\) within 0\.3 s/);
  assert.equal(waited.status, 3);
  assert.ok(Date.now() - started < WELL_UNDER_DEFAULT);
});

test('a checks() that never settles: the same, for next and for wait', (t) => {
  const w = ownWorld(t);
  const env = { CIKIT_PROVIDER: writeWrapped(w, `checks() { return ${NEVER}; }`), ...TINY };
  const next = cikit(w, ['next', '--exit-code'], { env });
  assert.match(next.stdout, /^CIKIT_NEXT=ERROR\n/);
  assert.match(next.stdout, /did not answer checks\(\) within 0\.3 s/);
  assert.notEqual(next.status, 0);
  const waited = run(w, ['wait', '--quiet', '--exit-code'], { env });
  assert.match(waited.stdout, /^CI_VERDICT=ERROR/);
  assert.match(waited.stdout, /did not answer checks\(\) within 0\.3 s/);
  assert.notEqual(waited.status, 0);
});

test('a failure() that never settles: the red wait still ends, and the check is described from its name with the reason', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]] });
  const env = { CIKIT_PROVIDER: writeWrapped(w, `failure() { return ${NEVER}; }`), ...TINY };
  const waited = run(w, ['wait', '--quiet', '--exit-code'], { env });
  assert.match(waited.stdout, /^CI_VERDICT=RED/);
  assert.match(waited.stdout, /did not answer failure\(\) within 0\.3 s/);
  assert.equal(waited.status, 1);
});


test('a command that ends before it has finished exits 70 and says so, never 0: a provider module that never finishes loading', (t) => {
  const w = ownWorld(t);
  const env = { CIKIT_PROVIDER: writeWrapped(w, '', { before: `await ${NEVER};`, name: 'stuck-load.mjs' }) };
  for (const args of [['next', '--exit-code'], ['wait', '--quiet', '--exit-code'], ['next'], ['doctor']]) {
    const r = cikit(w, args, { env });
    assert.equal(r.status, 70, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /^cikit: unexpected error: the command ended before it finished$/m, args.join(' '));
    assert.doesNotMatch(r.stdout, RESULT_LINE, args.join(' '));
  }
});

test('a command that finishes keeps its own code: the launcher\'s 70 is only for an exit before the end', (t) => {
  const w = ownWorld(t);
  for (const [args, code] of [[['next', '--exit-code'], 0], [['next', '--pr', 'x'], 2], [['version'], 0]]) {
    const r = cikit(w, args);
    assert.equal(r.status, code, args.join(' '));
    assert.doesNotMatch(r.stderr, /ended before it finished/);
  }
  const signalled = ownWorld(t, { checks: [[chk('build', 'pending')]] });
  assert.doesNotMatch(run(signalled, ['wait', '--quiet', '--timeout', '1s']).stderr, /ended before it finished/);
});
