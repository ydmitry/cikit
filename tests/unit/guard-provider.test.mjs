// The provider that `cikit start` recorded: the guards load that one directly, so a command of the agent does not make
// the loader ask every provider whether it serves the repository.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { start } from '../../lib/next.mjs';
import { loadState } from '../../lib/state.mjs';
import fake from '../support/fake-provider.mjs';
import { BIN, cikit, ownWorld, useWorld } from '../support/next-world.mjs';

useWorld();

const FAKE_GH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'support', 'fake-gh');

/** A repository, and what is needed to run cikit against a `gh` that answers every call with a failure and logs it. */
function world(t) {
  const w = ownWorld(t);
  const shim = path.join(w.repo.dir, 'shim');
  fs.mkdirSync(shim);
  fs.symlinkSync(FAKE_GH, path.join(shim, 'gh'));
  const scenario = path.join(w.repo.dir, 'gh.json');
  fs.writeFileSync(scenario, JSON.stringify({ rules: [{ reply: { err: 'no pull requests found for branch', code: 1 } }] }));
  const calls = () => (fs.existsSync(`${scenario}.calls`) ? fs.readFileSync(`${scenario}.calls`, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const env = (extra = {}) => ({ PATH: `${shim}:${process.env.PATH}`, GH_FAKE_SCENARIO: scenario, CIKIT_PROVIDER: '', ...extra });
  return { w, calls, env, scenario, clear: () => fs.rmSync(`${scenario}.calls`, { force: true }) };
}

const ask = (w, command, env) => JSON.parse(cikit(w, ['guard'], { env, input: JSON.stringify({ kind: 'command', command, cwd: w.root }) }).stdout);

test('guard provider: cikit start records a built-in by its id, and the guard never runs detect after that', (t) => {
  const { w, calls, env, clear } = world(t);
  const started = cikit(w, ['start'], { env: env({ CIKIT_PROVIDER: 'github' }) });
  assert.equal(started.status, 0, started.stderr);
  assert.deepEqual(loadState(w.root).provider, { builtin: 'github' });

  clear();
  assert.equal(ask(w, 'gh run watch 5', env()).decision, 'deny', 'the patterns of the recorded provider');
  assert.equal(ask(w, 'ls', env()).decision, 'allow');
  assert.deepEqual(calls(), [], 'gh was not run at all: no detect');

  const state = loadState(w.root);
  state.provider = null;
  fs.writeFileSync(path.join(w.root, '.cikit', 'state', fs.readdirSync(path.join(w.root, '.cikit', 'state'))[0]), JSON.stringify(state));
  clear();
  assert.equal(ask(w, 'ls', env()).decision, 'allow');
  assert.ok(calls().some((call) => call.includes('--version')), 'with nothing recorded the loader asks detect, which runs gh');
});

test('guard provider: a module is recorded by its path, and the hooks use it as well', (t) => {
  const { w, env } = world(t);
  const file = path.join(w.repo.dir, 'acme.mjs');
  fs.writeFileSync(file, `export default { id: 'acme', change() { return { error: { kind: 'no_change', message: 'none' } }; }, checks() { return { ok: true, all: [], required: [] }; }, waitCommands: [/^acme-ci\\s+watch/] };\n`);
  assert.equal(cikit(w, ['start'], { env: env({ CIKIT_PROVIDER: file }) }).status, 0);
  assert.deepEqual(loadState(w.root).provider, { module: file });
  assert.equal(ask(w, 'acme-ci watch', env()).decision, 'deny', 'nothing in the environment: what start recorded');
  const hook = cikit(w, ['hook', 'pretooluse'], { env: env(), input: JSON.stringify({ cwd: w.root, tool_name: 'Bash', tool_input: { command: 'acme-ci watch' } }) });
  assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('guard provider: a recorded provider that cannot be loaded falls back to the settings, and nothing recorded works as before', (t) => {
  const { w, env } = world(t);
  assert.equal(cikit(w, ['start'], { env: env({ CIKIT_PROVIDER: 'github' }) }).status, 0);
  const state = loadState(w.root);
  const write = (provider) => fs.writeFileSync(path.join(w.root, '.cikit', 'state', fs.readdirSync(path.join(w.root, '.cikit', 'state'))[0]), JSON.stringify({ ...state, provider }));
  const file = path.join(w.repo.dir, 'acme.mjs');
  fs.writeFileSync(file, `export default { id: 'acme', change() { return { error: { kind: 'no_change', message: 'none' } }; }, checks() { return { ok: true, all: [], required: [] }; }, waitCommands: [/^acme-ci\\s+watch/] };\n`);
  for (const record of [{ module: path.join(w.repo.dir, 'gone.mjs') }, { builtin: 'nope' }, 'github', 7, {}, []]) {
    write(record);
    assert.equal(ask(w, 'acme-ci watch', env({ CIKIT_PROVIDER: file })).decision, 'deny', `${JSON.stringify(record)}: the settings are used`);
    assert.equal(ask(w, 'sleep 60 && ls', env({ CIKIT_PROVIDER: path.join(w.repo.dir, 'none.mjs') })).decision, 'deny', 'and with no provider at all the generic forms hold');
  }
});

test('guard provider: starting again records the provider the settings name then', (t) => {
  const { w, env } = world(t);
  assert.equal(cikit(w, ['start'], { env: env({ CIKIT_PROVIDER: 'github' }) }).status, 0);
  assert.deepEqual(loadState(w.root).provider, { builtin: 'github' });
  const file = path.join(w.repo.dir, 'acme.mjs');
  fs.writeFileSync(file, `export default { id: 'acme', change() { return { error: { kind: 'no_change', message: 'none' } }; }, checks() { return { ok: true, all: [], required: [] }; } };\n`);
  assert.equal(cikit(w, ['start'], { env: env({ CIKIT_PROVIDER: file }) }).status, 0);
  assert.deepEqual(loadState(w.root).provider, { module: file });
});

test('guard provider: a plain git push is judged within the 10 s deadline of a guard, though gh stalls: each gh call is cut at it', (t) => {
  const { w, env, scenario } = world(t);
  assert.equal(cikit(w, ['start'], { env: env({ CIKIT_PROVIDER: 'github' }) }).status, 0);
  // From now on every gh call stalls for 45 s, far beyond the 90 s limit of one gh call would allow to matter.
  fs.writeFileSync(scenario, JSON.stringify({ rules: [{ reply: { out: '{}', delay: 45000 } }] }));
  const started = Date.now();
  const r = spawnSync(process.execPath, [BIN, 'guard', 'command', 'git push'], { cwd: w.root, encoding: 'utf8', timeout: 40000, env: { ...w.repo.env, ...env() } });
  const took = Date.now() - started;
  assert.equal(r.error, undefined, `the guard ended by itself (took ${took} ms)`);
  assert.deepEqual(JSON.parse(r.stdout), { decision: 'allow' }, 'no answer from the host in time is no opinion');
  assert.ok(took < 25000, `the guard took ${took} ms, not the 45 s of a stalled gh`);
});

const ACME = `export default { id: 'acme', change() { return { error: { kind: 'no_change', message: 'none' } }; }, checks() { return { ok: true, all: [], required: [] }; }, waitCommands: [/^acme-ci\\s+watch/] };\n`;

test('guard provider: CIKIT_PROVIDER in the environment of the guard or the hook wins over the provider recorded at start', (t) => {
  const { w, env } = world(t);
  assert.equal(cikit(w, ['start'], { env: env({ CIKIT_PROVIDER: 'github' }) }).status, 0);
  assert.deepEqual(loadState(w.root).provider, { builtin: 'github' });
  const file = path.join(w.repo.dir, 'acme.mjs');
  fs.writeFileSync(file, ACME);

  const hook = (command, extra) => JSON.parse(cikit(w, ['hook', 'pretooluse'], { env: env(extra), input: JSON.stringify({ cwd: w.root, tool_name: 'Bash', tool_input: { command } }) }).stdout || '{}').hookSpecificOutput?.permissionDecision ?? 'allow';
  assert.equal(ask(w, 'gh run watch 5', env()).decision, 'deny', 'nothing in the environment: the recorded provider');
  assert.equal(ask(w, 'acme-ci watch', env()).decision, 'allow');

  assert.equal(ask(w, 'acme-ci watch', env({ CIKIT_PROVIDER: file })).decision, 'deny', 'the environment names another provider: that one');
  assert.equal(ask(w, 'gh run watch 5', env({ CIKIT_PROVIDER: file })).decision, 'allow', 'and the recorded one is not used besides it');
  assert.equal(hook('acme-ci watch', { CIKIT_PROVIDER: file }), 'deny', 'the hook reads the environment as well');
  assert.equal(hook('gh run watch 5', { CIKIT_PROVIDER: file }), 'allow');
  assert.equal(hook('gh run watch 5', {}), 'deny');

  const gone = env({ CIKIT_PROVIDER: path.join(w.repo.dir, 'gone.mjs') });
  assert.equal(ask(w, 'gh run watch 5', gone).decision, 'allow', 'an environment that names a provider that cannot be loaded leaves no provider, not the recorded one');
  assert.equal(ask(w, 'sleep 60 && ls', gone).decision, 'deny', 'the generic forms hold');
  assert.equal(ask(w, 'gh run watch 5', env({ CIKIT_PROVIDER: '  ' })).decision, 'deny', 'an empty variable says nothing');
  assert.equal(ask(w, 'gh run watch 5', env({ CIKIT_PROVIDER: 'github' })).decision, 'deny', 'the same provider by name');
});

test('guard provider: the state of a loop that records nothing has the key all the same', async (t) => {
  const { w } = world(t);
  assert.ok(Object.hasOwn(loadState(w.root), 'provider'), 'a state that was never written');
  await start({ root: w.root, cfg: w.cfg, provider: fake });
  const state = loadState(w.root);
  assert.ok(Object.hasOwn(state, 'provider'));
  assert.equal(state.provider, null, 'the fake provider is no built-in and no module of the settings: nothing to record');
  assert.ok(Object.hasOwn(JSON.parse(cikit(w, ['state', '--json']).stdout), 'provider'));
});
