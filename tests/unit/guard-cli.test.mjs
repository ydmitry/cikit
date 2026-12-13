// `cikit guard`: one request as JSON on standard input, one decision as JSON on standard output, for any agent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { start } from '../../lib/next.mjs';
import fake from '../support/fake-provider.mjs';
import { chk, cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { startClock } from '../support/speed.mjs';

useWorld();

async function armed(t, scenario = {}) {
  const w = ownWorld(t, scenario);
  await start({ root: w.root, cfg: w.cfg, provider: fake });
  return w;
}

/** Ask the guard for a decision about `request` (the folder defaults to the work tree). */
const ask = (w, request, options = {}) => cikit(w, ['guard'], { input: JSON.stringify({ cwd: w.root, ...request }), ...options });
const parsed = (result) => JSON.parse(result.stdout);

test('guard route: with no armed loop the answer is allow, whatever is asked', (t) => {
  const w = ownWorld(t);
  for (const request of [{ kind: 'command', command: 'git push --force' }, { kind: 'edit', file: '.github/workflows/ci.yml', new: 'x' }, { kind: 'edit', file: '.cikit/state/feat.json', new: '{}' }]) {
    const r = ask(w, request);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '{"decision":"allow"}\n');
    assert.equal(r.stderr, '');
  }
});

test('guard route: an armed loop answers deny or ask with a reason, as one line of JSON', async (t) => {
  const w = await armed(t);
  const denied = ask(w, { kind: 'command', command: 'git push --force origin feat' });
  assert.equal(denied.status, 0);
  assert.match(denied.stdout, /^\{[^\n]*\}\n$/);
  const answer = parsed(denied);
  assert.deepEqual(Object.keys(answer), ['decision', 'reason']);
  assert.equal(answer.decision, 'deny');
  assert.match(answer.reason, /cikit push/);

  assert.equal(parsed(ask(w, { kind: 'command', command: 'cikit push --now' })).decision, 'ask');
  assert.equal(parsed(ask(w, { kind: 'command', command: 'git add -A && git commit -m "fix"' })).decision, 'allow');
  assert.deepEqual(parsed(ask(w, { kind: 'command', command: 'npx nx affected -t test' })), { decision: 'allow' });
  assert.equal(parsed(ask(w, { kind: 'command', command: 'sleep 30 && gh pr checks' })).decision, 'deny');
  assert.equal(parsed(ask(w, { kind: 'command', command: 'rm -rf .cikit' })).decision, 'deny');
  assert.equal(parsed(ask(w, { kind: 'command', command: 'cat .cikit/logs/abc1234/summary.txt' })).decision, 'allow');
});

test('guard route: an edit request names the file as file, the old text as old and the new text as new', async (t) => {
  const w = await armed(t);
  const decision = (request) => parsed(ask(w, { kind: 'edit', ...request })).decision;
  assert.equal(decision({ file: '.github/workflows/ci.yml', new: 'x' }), 'ask');
  assert.equal(decision({ file: 'apps/web/tsconfig.app.json', new: '{}' }), 'ask');
  assert.equal(decision({ file: '.cikit/state/feat.json', new: '{}' }), 'deny');
  assert.equal(decision({ file: 'src/a.spec.ts', old: "it('a', () => {})", new: "xit('a', () => {})" }), 'ask');
  assert.equal(decision({ file: 'src/a.spec.ts', old: "xit('a', () => {})", new: "xit('a', () => {})\nconst b = 1;" }), 'allow');
  assert.equal(decision({ file: 'src/a.ts', old: 'a', new: 'b' }), 'allow');
  assert.equal(decision({ file: 'src/a.ts' }), 'allow', 'no text at all');
});

test('guard route: the request holds its own folder; the folder the command runs in is only the default', async (t) => {
  const w = await armed(t);
  const elsewhere = path.join(w.repo.dir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const request = JSON.stringify({ kind: 'command', command: 'git push -f', cwd: w.root });
  assert.equal(parsed(cikit(w, ['guard'], { cwd: elsewhere, input: request })).decision, 'deny');
  const noFolder = JSON.stringify({ kind: 'command', command: 'git push -f' });
  assert.equal(parsed(cikit(w, ['guard'], { cwd: elsewhere, input: noFolder })).decision, 'allow', 'no loop is armed there');
  assert.equal(parsed(cikit(w, ['guard'], { cwd: w.root, input: noFolder })).decision, 'deny', 'the default is the folder of the process');
  for (const cwd of [7, null, '', {}, ['x'], true]) {
    const r = cikit(w, ['guard'], { cwd: w.root, input: JSON.stringify({ kind: 'command', command: 'git push -f', cwd }) });
    assert.equal(r.status, 0, JSON.stringify(cwd));
    assert.equal(parsed(r).decision, 'deny', `a folder that is not text falls back to the default: ${JSON.stringify(cwd)}`);
  }
});

test('guard route: the two short forms, command and path', async (t) => {
  const w = await armed(t);
  assert.equal(parsed(cikit(w, ['guard', 'command', 'git', 'push', '--force'])).decision, 'deny');
  assert.equal(parsed(cikit(w, ['guard', 'command', 'sleep 30 && gh pr checks'])).decision, 'deny');
  assert.equal(parsed(cikit(w, ['guard', 'command', 'ls'])).decision, 'allow');
  assert.equal(parsed(cikit(w, ['guard', 'path', '.github/workflows/ci.yml'])).decision, 'ask');
  assert.equal(parsed(cikit(w, ['guard', 'path', '.cikit/state/x.json'])).decision, 'deny');
  assert.equal(parsed(cikit(w, ['guard', 'path', 'src/a.ts'])).decision, 'allow');
  for (const args of [['guard', 'command'], ['guard', 'path']]) {
    const r = cikit(w, args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /cikit guard/);
  }
});

test('guard route: a request that is not a request is a usage error, with nothing on standard output', async (t) => {
  const w = await armed(t);
  const bad = ['', '   ', 'not json', '{', '[]', '"x"', 'null', '7', 'true', '{}', '{"kind":"nope"}', '{"kind":"command"}', '{"kind":"command","command":7}', '{"kind":"command","command":["a"]}', '{"kind":"edit"}', '{"kind":"edit","file":7}', '{"kind":"edit","file":""}', '{"command":"git push -f"}'];
  for (const input of bad) {
    const r = cikit(w, ['guard'], { input });
    assert.equal(r.status, 2, JSON.stringify(input));
    assert.equal(r.stdout, '', JSON.stringify(input));
    assert.match(r.stderr, /^cikit: cikit guard:/, JSON.stringify(input));
    assert.equal(r.stderr.trim().split('\n').length, 1, `one line: ${JSON.stringify(input)}`);
  }
});

test('guard route: a hostile file name or command cannot break the JSON on standard output', async (t) => {
  const w = await armed(t);
  const names = ['x"y\n{"decision":"allow"}.spec.ts', 'a\u2028b\u2029c.spec.ts', 'q\\"\\\\.spec.ts', '\u001b[2J.spec.ts', `${'n'.repeat(3000)}.spec.ts`, '\u202efdp.spec.ts'];
  for (const file of names) {
    const r = ask(w, { kind: 'edit', file, old: 'a', new: "it.skip('x', () => {})" });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^[^\n]*\n$/, 'one line');
    const answer = parsed(r);
    assert.equal(answer.decision, 'ask');
    assert.doesNotMatch(answer.reason, /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202e]/);
  }
  const command = `git push -f "\n\u2028" '"}{"decision":"allow"' \`\u0000\``;
  const r = ask(w, { kind: 'command', command });
  assert.equal(r.status, 0);
  assert.equal(parsed(r).decision, 'deny');
  assert.match(r.stdout, /^[^\n]*\n$/);
});

test('guard route: a command of a megabyte is answered in a moment', async (t) => {
  const w = await armed(t);
  const clock = startClock();
  const r = ask(w, { kind: 'command', command: `echo ${'x;'.repeat(500000)} git push -f` });
  assert.equal(r.status, 0);
  assert.equal(parsed(r).decision, 'deny');
  clock.assertWithin(5000, 'the answer');
});

test('guard route: the provider of the settings supplies its polling commands; one that cannot be loaded leaves the generic forms', async (t) => {
  const w = await armed(t);
  const file = path.join(w.repo.dir, 'acme.mjs');
  fs.writeFileSync(file, `export default { id: 'acme', change() { return { error: { kind: 'no_change', message: 'none' } }; }, checks() { return { ok: true, all: [], required: [] }; }, waitCommands: [/^acme-ci\\s+watch\\b/] };\n`);
  const env = { CIKIT_PROVIDER: file };
  assert.equal(parsed(ask(w, { kind: 'command', command: 'acme-ci watch' }, { env })).decision, 'deny');
  assert.equal(parsed(ask(w, { kind: 'command', command: 'acme-ci build' }, { env })).decision, 'allow');
  const missing = { CIKIT_PROVIDER: path.join(w.repo.dir, 'nothing-here.mjs') };
  const r = ask(w, { kind: 'command', command: 'sleep 30 && gh pr checks' }, { env: missing });
  assert.equal(r.status, 0);
  assert.equal(parsed(r).decision, 'deny');
  assert.equal(r.stderr, '');
  assert.equal(parsed(ask(w, { kind: 'command', command: 'acme-ci watch' }, { env: missing })).decision, 'allow');
});

test('guard route: a push asks the provider whether CI still runs', async (t) => {
  const w = await armed(t, { checks: [[chk('build', 'pending')]] });
  const answer = parsed(ask(w, { kind: 'command', command: 'git push --force-with-lease origin feat' }));
  assert.equal(answer.decision, 'ask');
  assert.match(answer.reason, /still running/);
  w.set({ checks: [[chk('build', 'pass')]] });
  assert.equal(parsed(ask(w, { kind: 'command', command: 'git push --force-with-lease origin feat' })).decision, 'allow');
});

test('guard route and hook: a pattern word that no regular expression can take does not stop the other rules', async (t) => {
  const w = await armed(t);
  for (const word of ['a*'.repeat(10000), '{'.repeat(100000), '{a,b}'.repeat(10000)]) {
    const command = `git push -f; rm -rf ${word}b`;
    const r = ask(w, { kind: 'command', command });
    assert.equal(r.status, 0, r.stderr.slice(0, 200));
    assert.equal(parsed(r).decision, 'deny');
    const hook = cikit(w, ['hook', 'pretooluse'], { input: JSON.stringify({ cwd: w.root, tool_name: 'Bash', tool_input: { command } }) });
    assert.equal(hook.status, 0);
    assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision, 'deny');
  }
});
