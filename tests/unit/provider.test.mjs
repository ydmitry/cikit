// The provider interface: the loader (lib/provider.mjs), check selection (lib/checks.mjs), the fake provider
// and the repository helper every later test leans on, and the rule that the core names no vendor.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classify, selectRelevant } from '../../lib/checks.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { digestFile } from '../../lib/digest.mjs';
import { DEFAULT_PROVIDER_SECONDS, HOOK_DEADLINE, askProvider, builtins, deadlined, loadProvider, loadRecordedProvider, providerRecord, reasonOf, waitCommandsOf, withDeadline } from '../../lib/provider.mjs';
import { UsageError } from '../../lib/util.mjs';
import { makeRepo } from '../support/repo.mjs';
import { startClock } from '../support/speed.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(HERE, '..', '..', 'lib');
const FAKE = path.join(HERE, '..', 'support', 'fake-provider.mjs');

/** A temporary folder that goes away when the test ends. */
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-provider-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The settings for `root` with a home folder of its own, so nothing of the real one is read. */
const settings = (root, env = {}) => loadConfig(root, { HOME: root, ...env });

/** Assert that `promise` rejects with a UsageError whose message matches `pattern`. */
async function refuses(promise, pattern) {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof UsageError, `expected a UsageError, got ${e && e.stack}`);
    assert.match(e.message, pattern);
    return true;
  });
}

/** A folder of built-in providers: {name: source of its detect member, or null for none}. */
function providersDir(t, detects) {
  const dir = tmp(t);
  for (const [name, detect] of Object.entries(detects)) {
    const member = detect === null ? '' : `detect: ${detect}, `;
    fs.writeFileSync(path.join(dir, `${name}.mjs`), `export default { id: '${name}', ${member}change() {}, checks() {} };\n`);
  }
  return dir;
}

// ------------------------------------------------------------------ choosing the provider

test('provider: a path in CIKIT_PROVIDER loads the fake provider, relative to the repository root', async (t) => {
  const root = tmp(t);
  const relative = path.relative(root, FAKE);
  const provider = await loadProvider(settings(root, { CIKIT_PROVIDER: relative }), root);
  assert.equal(provider.id, 'fake');
  assert.equal(typeof provider.change, 'function');
  assert.equal(typeof provider.checks, 'function');
});

test('provider: CIKIT_PROVIDER beats the settings file; an absolute path works too', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, '.cikitrc.json'), JSON.stringify({ provider: './nothing-here.mjs' }));
  await refuses(loadProvider(settings(root), root), /nothing-here\.mjs/);
  const provider = await loadProvider(settings(root, { CIKIT_PROVIDER: FAKE }), root);
  assert.equal(provider.id, 'fake');
});

test('provider: a relative path is read from the repository root, not from the current folder', async (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'tools'));
  fs.writeFileSync(path.join(root, 'tools', 'mine.mjs'), `export default { id: 'mine', change() {}, checks() {} };\n`);
  const provider = await loadProvider({ provider: 'tools/mine.mjs' }, root);
  assert.equal(provider.id, 'mine');
});

test('provider: a module without checks is refused with a message that names checks', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'p.mjs'), `export default { id: 'p', change() {} };\n`);
  await refuses(loadProvider({ provider: './p.mjs' }, root), /checks/);
});

test('provider: every missing required member is named', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'none.mjs'), `export default { id: 'p' };\n`);
  await refuses(loadProvider({ provider: './none.mjs' }, root), /change.*checks|checks.*change/);
  fs.writeFileSync(path.join(root, 'noid.mjs'), `export default { change() {}, checks() {} };\n`);
  await refuses(loadProvider({ provider: './noid.mjs' }, root), /\bid\b/);
  fs.writeFileSync(path.join(root, 'nofn.mjs'), `export default { id: 'p', change: 1, checks() {} };\n`);
  await refuses(loadProvider({ provider: './nofn.mjs' }, root), /change/);
});

test('provider: an optional member that is not a function is refused, one that is absent is fine', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'bad.mjs'), `export default { id: 'p', change() {}, checks() {}, threads: 'yes' };\n`);
  await refuses(loadProvider({ provider: './bad.mjs' }, root), /threads/);
  fs.writeFileSync(path.join(root, 'ok.mjs'), `export default { id: 'p', change() {}, checks() {}, rerun: undefined };\n`);
  assert.equal((await loadProvider({ provider: './ok.mjs' }, root)).id, 'p');
});

test('provider: waitCommands is a list of patterns; anything else is ignored, and a module that has one still loads', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'ok.mjs'), `export default { id: 'p', change() {}, checks() {}, waitCommands: [/^acme\\s+watch/] };\n`);
  const provider = await loadProvider({ provider: './ok.mjs' }, root);
  assert.deepEqual(waitCommandsOf(provider).map(String), ['/^acme\\s+watch/']);
  for (const [i, member] of ['"acme watch"', '7', 'null', 'undefined', '{ 0: /x/, length: 1 }', '() => [/x/]', 'new Set([/x/])'].entries()) {
    fs.writeFileSync(path.join(root, `odd${i}.mjs`), `export default { id: 'p', change() {}, checks() {}, waitCommands: ${member} };\n`);
    const loaded = await loadProvider({ provider: `./odd${i}.mjs` }, root);
    assert.deepEqual(waitCommandsOf(loaded), [], member);
  }
});

test('waitCommandsOf: only the patterns of the list count, each without the g and y flags, and nothing ever throws', () => {
  assert.deepEqual(waitCommandsOf(null), []);
  assert.deepEqual(waitCommandsOf(undefined), []);
  assert.deepEqual(waitCommandsOf('provider'), []);
  assert.deepEqual(waitCommandsOf({}), []);
  assert.deepEqual(waitCommandsOf({ waitCommands: [] }), []);
  const kept = waitCommandsOf({ waitCommands: ['text', /a/gi, 5, null, /b/y, { source: 'c' }, /d/m, [/e/], /f/s] });
  assert.deepEqual(kept.map((pattern) => pattern.source), ['a', 'b', 'd', 'f']);
  assert.deepEqual(kept.map((pattern) => pattern.flags), ['i', '', 'm', 's']);
  const [first] = waitCommandsOf({ waitCommands: [/watch/g] });
  assert.ok(first.test('watch') && first.test('watch') && first.test('watch'), 'a pattern with a state is made stateless');
  assert.doesNotThrow(() => waitCommandsOf({ get waitCommands() { throw new Error('getter'); } }));
  assert.deepEqual(waitCommandsOf({ get waitCommands() { throw new Error('getter'); } }), []);
  assert.deepEqual(waitCommandsOf(new Proxy({}, { get() { throw new Error('proxy'); } })), []);
  const original = [/a/g];
  waitCommandsOf({ waitCommands: original });
  assert.equal(original[0].global, true, 'the provider own list is not changed');
});

test('providerRecord: a built-in is named by its id, a module by its path, and what cannot be told is not recorded', async (t) => {
  const root = tmp(t);
  const github = (await import('../../lib/providers/github.mjs')).default;
  for (const setting of ['auto', 'github', undefined, '', '  github ']) assert.deepEqual(providerRecord({ provider: setting }, root, github), { builtin: 'github' }, String(setting));
  assert.deepEqual(providerRecord(null, root, github), { builtin: 'github' }, 'no settings are the default settings');
  fs.writeFileSync(path.join(root, 'p.mjs'), `export default { id: 'p', change() {}, checks() {} };\n`);
  const own = await loadProvider({ provider: './p.mjs' }, root);
  assert.deepEqual(providerRecord({ provider: './p.mjs' }, root, own), { module: path.join(root, 'p.mjs') });
  fs.writeFileSync(path.join(root, 'github.mjs'), `export default { id: 'github', change() {}, checks() {} };\n`);
  const imposter = await loadProvider({ provider: './github.mjs' }, root);
  assert.deepEqual(providerRecord({ provider: './github.mjs' }, root, imposter), { module: path.join(root, 'github.mjs') }, 'a module that takes the id of a built-in is still a module');
  assert.equal(providerRecord({ provider: 'auto' }, root, { id: 'fake' }), null, 'auto picked something that is no built-in');
  for (const bad of [null, undefined, {}, { id: 7 }, 'github']) assert.equal(providerRecord({ provider: 'auto' }, root, bad), null, JSON.stringify(bad));
  assert.equal(providerRecord({ provider: 7 }, root, github), null, 'a setting that is not text names nothing');
});

test('loadRecordedProvider: loads what was recorded without asking detect; a record that is no record gives nothing, one that cannot be loaded is refused', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'p.mjs'), `export default { id: 'p', change() {}, checks() {} };\n`);
  assert.equal((await loadRecordedProvider({ builtin: 'github' }, root)).id, 'github');
  assert.equal((await loadRecordedProvider({ module: path.join(root, 'p.mjs') }, root)).id, 'p');
  const dir = providersDir(t, { alpha: '() => false' });
  assert.equal((await loadRecordedProvider({ builtin: 'alpha' }, root, { dir })).id, 'alpha', 'from the folder of built-ins that is given');
  for (const bad of [null, undefined, 'github', 7, [], {}, { builtin: 7 }, { builtin: '__proto__' }, { builtin: 'nope' }, { module: '' }, { module: 7 }]) {
    assert.equal(await loadRecordedProvider(bad, root), null, JSON.stringify(bad));
  }
  await refuses(loadRecordedProvider({ module: path.join(root, 'missing.mjs') }, root), /missing\.mjs/);
  fs.writeFileSync(path.join(root, 'broken.mjs'), 'export default {{{\n');
  await refuses(loadRecordedProvider({ module: path.join(root, 'broken.mjs') }, root), /broken\.mjs/);
});

test('provider: a module with no default export is refused', async (t) => {
  const root = tmp(t);
  fs.writeFileSync(path.join(root, 'named.mjs'), `export const id = 'p';\n`);
  await refuses(loadProvider({ provider: './named.mjs' }, root), /has no default export/);
});

test('provider: a default export that is not an object says so, whatever it is', async (t) => {
  const root = tmp(t);
  const exported = { fn: 'function () {}', text: `'github'`, nothing: 'null' };
  for (const [name, value] of Object.entries(exported)) {
    fs.writeFileSync(path.join(root, `${name}.mjs`), `export default ${value};\n`);
    await refuses(loadProvider({ provider: `./${name}.mjs` }, root), /default export is not an object/);
  }
  fs.writeFileSync(path.join(root, 'fn2.mjs'), `export default function provider() {}\n`);
  await refuses(loadProvider({ provider: './fn2.mjs' }, root), /not an object \(it is a function\)/);
});

test('provider: a missing file, an unknown name and a module that fails to load are usage errors that name the choice', async (t) => {
  const root = tmp(t);
  await refuses(loadProvider({ provider: './missing.mjs' }, root), /missing\.mjs/);
  await refuses(loadProvider({ provider: 'gitlab' }, root), /gitlab/);
  fs.writeFileSync(path.join(root, 'broken.mjs'), `export default {{{\n`);
  await refuses(loadProvider({ provider: './broken.mjs' }, root), /broken\.mjs/);
  fs.writeFileSync(path.join(root, 'throws.mjs'), `throw new Error('no luck');\n`);
  await refuses(loadProvider({ provider: './throws.mjs' }, root), /throws\.mjs.*no luck/s);
});

test('provider: a path that is a folder is a usage error', async (t) => {
  const root = tmp(t);
  fs.mkdirSync(path.join(root, 'tools'));
  await refuses(loadProvider({ provider: './tools' }, root), /tools/);
  await refuses(loadProvider({ provider: root }, root), /module file/);
});

test('provider: without a repository root a path is read from the current folder and detect gets the current folder', async (t) => {
  const provider = await loadProvider({ provider: path.relative(process.cwd(), FAKE) }, null);
  assert.equal(provider.id, 'fake');
  const dir = providersDir(t, { alpha: `({ cwd }) => cwd === ${JSON.stringify(process.cwd())}` });
  assert.equal((await loadProvider({ provider: 'auto' }, null, { dir })).id, 'alpha');
  assert.equal((await loadProvider({}, undefined, { dir })).id, 'alpha');
  await refuses(loadProvider({ provider: 'tests/nothing.mjs' }, null), /nothing\.mjs/);
});

test('provider: a setting that is not text is a usage error, null means auto', async (t) => {
  const root = tmp(t);
  const dir = providersDir(t, { alpha: '() => true' });
  await refuses(loadProvider({ provider: 7 }, root, { dir }), /provider/);
  assert.equal((await loadProvider({ provider: null }, root, { dir })).id, 'alpha');
  assert.equal((await loadProvider({}, root, { dir })).id, 'alpha');
});

test('provider: auto takes the first built-in whose detect is true', async (t) => {
  const root = tmp(t);
  const dir = providersDir(t, {
    alpha: '() => false',
    beta: 'async () => true',
    gamma: '() => true',
  });
  assert.equal((await loadProvider({ provider: 'auto' }, root, { dir })).id, 'beta');
});

test('provider: auto passes the repository root to detect; one that throws or is missing is never picked', async (t) => {
  const root = tmp(t);
  const dir = providersDir(t, {
    alpha: `() => { throw new Error('boom'); }`,
    beta: null,
    gamma: `({ cwd }) => cwd === ${JSON.stringify(root)}`,
  });
  assert.equal((await loadProvider({ provider: 'auto' }, root, { dir })).id, 'gamma');
});

test('provider: auto with no provider detected is a usage error that says what to set', async (t) => {
  const root = tmp(t);
  const dir = providersDir(t, { alpha: '() => false', beta: null });
  await refuses(loadProvider({ provider: 'auto' }, root, { dir }), /no built-in provider.*provider|CIKIT_PROVIDER/s);
  await refuses(loadProvider({ provider: 'auto' }, root, { dir: tmp(t) }), /no built-in provider/);
});

test('provider: the refusal of auto says how each built-in failed: no detect, said no, detect threw', async (t) => {
  const root = tmp(t);
  const dir = providersDir(t, { alpha: '() => false', beta: null, gamma: `() => { throw new Error('rate limited'); }` });
  await assert.rejects(loadProvider({ provider: 'auto' }, root, { dir }), (e) => {
    assert.ok(e instanceof UsageError);
    assert.match(e.message, /tried: alpha, beta \(has no detect\), gamma \(detect failed: rate limited\)/);
    return true;
  });
});

test('provider: auto goes on past a built-in that cannot be loaded, and the refusal names it', async (t) => {
  const root = tmp(t);
  const dir = providersDir(t, { beta: '() => true' });
  fs.writeFileSync(path.join(dir, 'alpha.mjs'), `export default {{{\n`);
  fs.writeFileSync(path.join(dir, 'aardvark.mjs'), `export default { id: 'aardvark', change() {} };\n`);
  assert.equal((await loadProvider({ provider: 'auto' }, root, { dir })).id, 'beta');

  fs.rmSync(path.join(dir, 'beta.mjs'));
  await assert.rejects(loadProvider({ provider: 'auto' }, root, { dir }), (e) => {
    assert.ok(e instanceof UsageError);
    assert.match(e.message, /aardvark \(provider "aardvark" is missing: checks/);
    assert.match(e.message, /alpha \(built-in provider "alpha" \([^)]*alpha\.mjs\) failed to load/);
    return true;
  });
});

test('provider: a built-in named in the settings that cannot be loaded is a usage error that names its file', async (t) => {
  const root = tmp(t);
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'alpha.mjs'), `throw new Error('no luck');\n`);
  await refuses(loadProvider({ provider: 'alpha' }, root, { dir }), /alpha\.mjs.*failed to load: no luck/);
});

test('provider: a built-in is chosen by its name, whatever its detect says', async (t) => {
  const root = tmp(t);
  const dir = providersDir(t, { alpha: '() => false', beta: '() => true' });
  assert.equal((await loadProvider({ provider: 'alpha' }, root, { dir })).id, 'alpha');
});

test('provider: the built-in table is the providers folder, each module named by its file', async () => {
  const table = builtins();
  assert.deepEqual(Object.keys(table).sort(), fs.readdirSync(path.join(LIB, 'providers')).filter((f) => f.endsWith('.mjs')).map((f) => f.replace(/\.mjs$/, '')).sort());
  for (const [name, file] of Object.entries(table)) {
    const module = await import(pathToFileURL(file).href);
    assert.equal(module.default.id, name, `${file} must have the id ${name}`);
  }
  assert.ok('github' in table);
});

test('provider: the shipped built-in named in the settings loads', async (t) => {
  const root = tmp(t);
  const provider = await loadProvider({ provider: 'github' }, root);
  assert.equal(provider.id, 'github');
  assert.equal(typeof provider.change, 'function');
  assert.equal(typeof provider.checks, 'function');
});

// -------------------------------------------------------------------------- check selection

const check = (name, bucket) => ({ name, bucket });
const names = (list) => list.map((c) => c.name);
const DEFAULT_CFG = loadConfig(null, { HOME: path.join(os.tmpdir(), 'cikit-no-such-home') });
const cfgWith = (checks) => ({ ...DEFAULT_CFG, checks: { ...DEFAULT_CFG.checks, ...checks } });

test('classify: each bucket goes to its own list; a bucket nobody knows is not passed', () => {
  const by = classify([
    check('a', 'fail'),
    check('b', 'cancel'),
    check('c', 'pending'),
    check('d', 'pass'),
    check('e', 'skipping'),
    check('f', 'bogus'),
    { name: 'g' },
  ]);
  assert.deepEqual(Object.keys(by).sort(), ['cancelled', 'failed', 'passed', 'pending', 'skipped']);
  assert.deepEqual(names(by.failed), ['a']);
  assert.deepEqual(names(by.cancelled), ['b']);
  assert.deepEqual(names(by.passed), ['d']);
  assert.deepEqual(names(by.skipped), ['e']);
  assert.deepEqual(names(by.pending), ['c', 'f', 'g']);
  assert.deepEqual(classify([]), { failed: [], cancelled: [], pending: [], passed: [], skipped: [] });
});

const SNAP = {
  all: [check('build', 'fail'), check('lint', 'pass'), check('docs', 'fail'), check('e2e', 'pending')],
  required: [check('build', 'fail'), check('lint', 'pass')],
};

test('selectRelevant: auto keeps only the required checks when there are any and lists the optional failures', () => {
  const sel = selectRelevant(DEFAULT_CFG, SNAP);
  assert.equal(sel.scope, 'required');
  assert.deepEqual(names(sel.list), ['build', 'lint']);
  assert.deepEqual(sel.optionalFailed, ['docs']);
});

test('selectRelevant: auto falls back to every check when the branch has no required ones, and lists nothing as optional', () => {
  const sel = selectRelevant(DEFAULT_CFG, { all: SNAP.all, required: [] });
  assert.equal(sel.scope, 'all');
  assert.deepEqual(names(sel.list), ['build', 'lint', 'docs', 'e2e']);
  assert.deepEqual(sel.optionalFailed, []);
});

test('selectRelevant: required_only true and false force required and all; a scope argument beats the setting', () => {
  const required = cfgWith({ required_only: true });
  assert.deepEqual(names(selectRelevant(required, SNAP).list), ['build', 'lint']);
  assert.deepEqual(names(selectRelevant(required, { all: SNAP.all, required: [] }).list), [], 'forced: none required, none gate');
  const all = cfgWith({ required_only: false });
  assert.equal(selectRelevant(all, SNAP).scope, 'all');
  assert.equal(selectRelevant(all, SNAP).list.length, 4);
  assert.deepEqual(selectRelevant(all, SNAP).optionalFailed, []);
  assert.equal(selectRelevant(DEFAULT_CFG, SNAP, 'all').scope, 'all');
  assert.equal(selectRelevant(all, SNAP, 'required').scope, 'required');
  assert.equal(selectRelevant(all, SNAP, 'auto').scope, 'required');
});

test('selectRelevant: ignored names count nowhere; * matches anything, also a slash, and case does not matter', () => {
  const snap = {
    all: [check('codecov/patch', 'fail'), check('codecov/project/web', 'fail'), check('CI / Lint (18)', 'fail'), check('build', 'fail'), check('docs', 'fail')],
    required: [check('build', 'fail'), check('CI / Lint (18)', 'fail')],
  };
  const sel = selectRelevant(cfgWith({ ignore: ['codecov/*', 'ci / lint*'] }), snap);
  assert.deepEqual(names(sel.list), ['build']);
  assert.deepEqual(sel.optionalFailed, ['docs']);
  const everything = selectRelevant(cfgWith({ ignore: ['codecov/*', 'DOCS'], required_only: false }), snap);
  assert.deepEqual(names(everything.list), ['CI / Lint (18)', 'build']);
});

test('selectRelevant: other characters of an ignore pattern are literal, and the whole name must match', () => {
  const snap = { all: [check('build (18.x)', 'fail'), check('build (18x)', 'fail'), check('a+b', 'fail'), check('xa+b', 'fail')], required: [] };
  assert.deepEqual(names(selectRelevant(cfgWith({ ignore: ['build (18.x)'] }), snap).list), ['build (18x)', 'a+b', 'xa+b']);
  assert.deepEqual(names(selectRelevant(cfgWith({ ignore: ['a+b'] }), snap).list), ['build (18.x)', 'build (18x)', 'xa+b']);
  assert.deepEqual(names(selectRelevant(cfgWith({ ignore: ['build'] }), snap).list), names(snap.all), 'a prefix is not a match');
});

test('selectRelevant: ignore entries that are not non-empty text are skipped, the others still work', () => {
  const snap = { all: [check('codecov/patch', 'fail'), check('build', 'fail')], required: [] };
  const odd = [1, null, undefined, '', {}, ['codecov/*'], true, 'codecov/*'];
  assert.deepEqual(names(selectRelevant(cfgWith({ ignore: odd }), snap).list), ['build']);
  assert.deepEqual(names(selectRelevant(cfgWith({ ignore: [1] }), snap).list), ['codecov/patch', 'build']);
  assert.deepEqual(names(selectRelevant(cfgWith({ ignore: [''] }), snap).list), ['codecov/patch', 'build'], 'an empty entry matches nothing');
});

test('selectRelevant: a duplicate optional failure is listed once; missing lists count as empty', () => {
  const snap = { all: [check('docs', 'fail'), check('docs', 'fail'), check('build', 'pass')], required: [check('build', 'pass')] };
  assert.deepEqual(selectRelevant(DEFAULT_CFG, snap).optionalFailed, ['docs']);
  assert.deepEqual(selectRelevant(DEFAULT_CFG, { all: [] }).list, []);
  assert.deepEqual(selectRelevant(DEFAULT_CFG, {}).list, []);
});

test('selectRelevant: neither the snapshot nor the settings change', () => {
  const snap = structuredClone(SNAP);
  const cfg = cfgWith({ ignore: ['docs'] });
  const before = JSON.stringify([snap, cfg]);
  selectRelevant(cfg, snap);
  assert.equal(JSON.stringify([snap, cfg]), before);
});

// ------------------------------------------------------------------ the repository helper

test('makeRepo: a work clone with a bare remote, the base branch and a feature branch pushed', (t) => {
  const repo = makeRepo(t);
  assert.ok(fs.existsSync(repo.origin) && fs.existsSync(path.join(repo.work, '.git')));
  const remote = (ref) => repo.git(['--git-dir', repo.origin, 'rev-parse', ref]);
  assert.equal(remote('refs/heads/feat'), repo.head());
  assert.notEqual(remote('refs/heads/main'), repo.head());
  assert.equal(repo.git(['branch', '--show-current']), 'feat');
  const before = repo.head();
  const sha = repo.commit('more.txt', 'more\n', 'more');
  assert.equal(sha, repo.head());
  assert.notEqual(sha, before);
  assert.equal(remote('refs/heads/feat'), before, 'a commit stays local until it is pushed');
  repo.push();
  assert.equal(remote('refs/heads/feat'), sha);
});

test('makeRepo: GIT_* variables of a git hook never send its git calls to another repository', async (t) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const decoy = path.join(tmp(t), 'decoy.git');
  execFileSync('git', ['init', '-q', '--bare', decoy], { env: clean });
  const elsewhere = tmp(t);
  const hook = {
    GIT_DIR: decoy,
    GIT_WORK_TREE: elsewhere,
    GIT_INDEX_FILE: path.join(elsewhere, 'index'),
    GIT_OBJECT_DIRECTORY: path.join(decoy, 'objects'),
    GIT_COMMON_DIR: decoy,
    GIT_NAMESPACE: 'hooked',
  };
  const before = Object.fromEntries(Object.keys(hook).map((name) => [name, process.env[name]]));
  Object.assign(process.env, hook);
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const repo = makeRepo(t);
  for (const name of Object.keys(hook)) assert.equal(repo.env[name], undefined, `${name} must not reach git`);
  assert.equal(repo.git(['rev-parse', '--show-toplevel']), fs.realpathSync(repo.work));
  assert.equal(execFileSync('git', ['--git-dir', decoy, 'for-each-ref'], { env: clean, encoding: 'utf8' }), '', 'the other repository got nothing');
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('makeRepo: the folder goes away with the test', async (t) => {
  let dir;
  await t.test('inner', (inner) => {
    dir = makeRepo(inner).dir;
    assert.ok(fs.existsSync(dir));
  });
  assert.equal(fs.existsSync(dir), false);
});

// --------------------------------------------------------------------------- the fake provider

const fake = (await import(pathToFileURL(FAKE).href)).default;

/** Write a scenario file and point CIKIT_FAKE_SCENARIO at it until the test ends. Returns its path. */
function useScenario(t, data) {
  const file = path.join(tmp(t), 'scenario.json');
  fs.writeFileSync(file, JSON.stringify(data));
  const before = process.env.CIKIT_FAKE_SCENARIO;
  process.env.CIKIT_FAKE_SCENARIO = file;
  t.after(() => {
    if (before === undefined) delete process.env.CIKIT_FAKE_SCENARIO;
    else process.env.CIKIT_FAKE_SCENARIO = before;
  });
  return file;
}

/** The calls the fake has logged, one object per call. */
const logged = (scenarioFile) =>
  fs
    .readFileSync(`${scenarioFile}.calls`, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test('fake provider: is a valid provider that is always detected unless the scenario says otherwise', async (t) => {
  const file = useScenario(t, {});
  const root = tmp(t);
  assert.equal((await loadProvider({ provider: FAKE }, root)).id, 'fake');
  assert.equal(await fake.detect({ cwd: root }), true);
  fs.writeFileSync(file, JSON.stringify({ detect: false }));
  assert.equal(await fake.detect({ cwd: root }), false);
});

test('fake provider: without a scenario it fails with a message that says what to set', async () => {
  const before = process.env.CIKIT_FAKE_SCENARIO;
  delete process.env.CIKIT_FAKE_SCENARIO;
  try {
    await assert.rejects(async () => fake.change({ cwd: os.tmpdir() }), /CIKIT_FAKE_SCENARIO/);
  } finally {
    if (before !== undefined) process.env.CIKIT_FAKE_SCENARIO = before;
  }
});

test('fake provider: checks are served one snapshot per call, the last repeating, and every call is logged', async (t) => {
  const file = useScenario(t, {
    required: ['build'],
    checks: [
      [check('build', 'pending'), check('lint', 'pass')],
      [check('build', 'fail'), check('lint', 'pass')],
    ],
  });
  const change = { number: 3, headSha: 'a'.repeat(40) };
  const first = await fake.checks({ cwd: '/x', change });
  const second = await fake.checks({ cwd: '/x', change });
  const third = await fake.checks({ cwd: '/x', change });
  assert.deepEqual(first, { ok: true, all: [check('build', 'pending'), check('lint', 'pass')], required: [check('build', 'pending')] });
  assert.equal(second.all[0].bucket, 'fail');
  assert.deepEqual(third, second);
  assert.deepEqual(
    logged(file).map((c) => c.method),
    ['checks', 'checks', 'checks'],
  );
  assert.equal(logged(file)[0].commit, change.headSha);
  assert.equal(logged(file)[0].cwd, undefined, 'the folder differs from run to run and is not logged');
});

test('fake provider: a snapshot of the {all, required} form may name its own required checks', async (t) => {
  useScenario(t, {
    required: ['build'],
    checks: [{ all: [check('build', 'pass'), check('lint', 'fail')], required: ['lint'] }, { all: [check('build', 'pass'), check('lint', 'fail')] }],
  });
  const first = await fake.checks({ change: { headSha: 'a'.repeat(40) } });
  assert.deepEqual(names(first.required), ['lint']);
  assert.deepEqual(names(first.all), ['build', 'lint']);
  const second = await fake.checks({ change: { headSha: 'a'.repeat(40) } });
  assert.deepEqual(names(second.required), ['build'], 'without its own list the top-level one applies');
});

test('fake provider: the counters continue while the calls file exists and start over when it is deleted', async (t) => {
  const file = useScenario(t, { checks: [[check('a', 'pending')], [check('a', 'fail')], [check('a', 'pass')]] });
  const bucket = async () => (await fake.checks({ change: { headSha: 'a'.repeat(40) } })).all[0].bucket;
  assert.deepEqual([await bucket(), await bucket()], ['pending', 'fail']);
  fs.rmSync(`${file}.calls`);
  assert.equal(await bucket(), 'pending', 'a deleted calls file resets the counters');
  assert.equal(await bucket(), 'fail');
});

test('fake provider: snapshots keyed by commit are counted per commit', async (t) => {
  useScenario(t, {
    checks: {
      aaaaaaa1111: [[check('build', 'pending')], [check('build', 'pass')]],
      bbbbbbb2222: [[check('build', 'fail')]],
      '*': [[check('other', 'pass')]],
    },
  });
  const at = async (headSha) => (await fake.checks({ cwd: '/x', change: { headSha } })).all[0];
  assert.deepEqual(await at('aaaaaaa1111'), check('build', 'pending'));
  assert.deepEqual(await at('bbbbbbb2222'), check('build', 'fail'));
  assert.deepEqual(await at('aaaaaaa1111'), check('build', 'pass'));
  assert.deepEqual(await at('aaaaaaa1111'), check('build', 'pass'));
  assert.deepEqual(await at('cccccccc3333'), check('other', 'pass'), 'a commit without a key takes "*"');
});

test('fake provider: a commit with no snapshots has no checks yet; error and throw snapshots', async (t) => {
  useScenario(t, { checks: { aaaaaaa1111: [{ ok: false, error: 'rate limited' }, { throw: 'the provider broke' }] } });
  assert.deepEqual(await fake.checks({ change: { headSha: 'zzzzzzz9999' } }), { ok: true, all: [], required: [] });
  assert.deepEqual(await fake.checks({ change: { headSha: 'aaaaaaa1111' } }), { ok: false, error: 'rate limited' });
  await assert.rejects(async () => fake.checks({ change: { headSha: 'aaaaaaa1111' } }), /the provider broke/);
});

test('fake provider: change fills in what the scenario leaves out and can change from call to call', async (t) => {
  const file = useScenario(t, { change: [{ number: 7, headSha: '1'.repeat(40) }, { number: 7, headSha: '2'.repeat(40), draft: true }] });
  const first = await fake.change({ cwd: '/x' });
  assert.equal(first.number, 7);
  assert.equal(first.state, 'OPEN');
  assert.equal(first.draft, false);
  assert.equal(first.baseBranch, 'main');
  assert.equal(first.mergeable, 'MERGEABLE');
  assert.equal(first.reviewDecision, null);
  assert.equal(typeof first.url, 'string');
  const second = await fake.change({ cwd: '/x', number: 7 });
  assert.equal(second.headSha, '2'.repeat(40));
  assert.equal(second.draft, true);
  assert.equal((await fake.change({ cwd: '/x' })).headSha, '2'.repeat(40), 'the last one repeats');
  assert.deepEqual(logged(file)[1], { method: 'change', number: 7 });
});

test('fake provider: a scenario without a change, or with an error in its place, gives the error', async (t) => {
  const file = useScenario(t, {});
  assert.equal((await fake.change({ cwd: '/x' })).error.kind, 'no_change');
  fs.writeFileSync(file, JSON.stringify({ change: { error: { kind: 'auth', message: 'log in' } } }));
  assert.deepEqual(await fake.change({ cwd: '/x' }), { error: { kind: 'auth', message: 'log in' } });
});

test('fake provider: the head of the change follows a branch of a repository when the scenario says so', async (t) => {
  const repo = makeRepo(t);
  useScenario(t, { change: { number: 1, head_from_git: { git_dir: repo.origin, ref: 'refs/heads/feat' } } });
  assert.equal((await fake.change({ cwd: repo.work })).headSha, repo.head());
  const moved = repo.commit('x.txt', 'x\n');
  repo.push();
  assert.equal((await fake.change({ cwd: repo.work })).headSha, moved);
});

test('fake provider: failure digests the log of the check, and gives null for a check without one', async (t) => {
  const file = useScenario(t, { logs: { build: 'step 1\nsrc/app.ts(3,5): error TS2322: Type string is not assignable\nstep 3\n' } });
  const dir = tmp(t);
  const change = { number: 1, headSha: 'a'.repeat(40) };
  const failure = await fake.failure({ name: 'build', bucket: 'fail', link: 'https://ci.example/1' }, { cwd: '/x', change, dir, digest: digestFile });
  assert.equal(failure.name, 'build');
  assert.equal(failure.link, 'https://ci.example/1');
  assert.equal(typeof failure.kind, 'string');
  assert.match(failure.signature, /^[0-9a-f]{10}$/);
  assert.ok(fs.existsSync(failure.logFile) && failure.logFile.startsWith(dir));
  assert.ok(failure.excerpt.some((line) => /TS2322/.test(line)));
  assert.deepEqual([failure.failedTasks, failure.annotations, failure.notes], [[], [], []]);
  assert.equal(await fake.failure({ name: 'lint', bucket: 'fail' }, { cwd: '/x', change, dir, digest: digestFile }), null);
  assert.deepEqual(
    logged(file).map((c) => [c.method, c.check]),
    [
      ['failure', 'build'],
      ['failure', 'lint'],
    ],
  );
});

test('fake provider: threads, reviews, access, base checks, reply, resolve and rerun come from the scenario, with defaults', async (t) => {
  const file = useScenario(t, {
    viewer: 'me',
    threads: [{ id: 'T1', path: 'a.ts', line: 1, resolved: false, outdated: false, url: 'u', comments: [] }],
    reviews: [{ id: 'R1', state: 'COMMENTED', author: 'bob', authorIsBot: false, body: 'hi', url: 'u', at: '2026-01-01T00:00:00Z' }],
    access: { alice: 'write', bob: 'read' },
    baseChecks: [check('build', 'fail')],
  });
  const change = { number: 1, baseBranch: 'main' };
  const threads = await fake.threads({ cwd: '/x', change });
  assert.equal(threads.ok, true);
  assert.equal(threads.viewer, 'me');
  assert.equal(threads.threads[0].id, 'T1');
  assert.equal(threads.reviews[0].id, 'R1');
  assert.equal(await fake.access({ cwd: '/x', change, login: 'alice' }), 'write');
  assert.equal(await fake.access({ cwd: '/x', change, login: 'bob' }), 'read');
  assert.equal(await fake.access({ cwd: '/x', change, login: 'carol' }), 'unknown');
  assert.deepEqual(await fake.baseChecks({ cwd: '/x', change }), { ok: true, checks: [check('build', 'fail')] });
  assert.equal((await fake.reply({ cwd: '/x', change, threadId: 'T1', body: 'done' })).ok, true);
  assert.equal((await fake.resolve({ cwd: '/x', change, threadId: 'T1' })).ok, true);
  const rerun = await fake.rerun({ cwd: '/x', change, checks: [check('build', 'fail')] });
  assert.equal(rerun.ok, true);
  assert.match(rerun.lines.join('\n'), /build/);
  assert.deepEqual(
    logged(file).map((c) => c.method),
    ['threads', 'access', 'access', 'access', 'baseChecks', 'reply', 'resolve', 'rerun'],
  );
  const reply = logged(file).find((c) => c.method === 'reply');
  assert.deepEqual([reply.threadId, reply.body], ['T1', 'done']);
  assert.deepEqual(logged(file).find((c) => c.method === 'rerun').checks, ['build']);
  assert.equal(logged(file).find((c) => c.method === 'baseChecks').baseBranch, 'main');
});

test('fake provider: a scenario can make threads, base checks and reply fail', async (t) => {
  useScenario(t, { threads: { ok: false, error: 'graphql down' }, baseChecks: { ok: false, error: 'no base' }, reply: { ok: false, error: 'locked' }, access: 'write' });
  const change = { number: 1 };
  assert.deepEqual(await fake.threads({ cwd: '/x', change }), { ok: false, error: 'graphql down' });
  assert.deepEqual(await fake.baseChecks({ cwd: '/x', change }), { ok: false, error: 'no base' });
  assert.deepEqual(await fake.reply({ cwd: '/x', change, threadId: 'T', body: 'x' }), { ok: false, error: 'locked' });
  assert.equal(await fake.access({ cwd: '/x', change, login: 'anyone' }), 'write');
});

test('fake provider: doctor says so by default and shows the lines of the scenario when it has some', async (t) => {
  const file = useScenario(t, {});
  const lines = await fake.doctor({ cwd: '/x' });
  assert.ok(Array.isArray(lines) && lines.length >= 1);
  assert.equal(typeof lines[0].text, 'string');
  fs.writeFileSync(file, JSON.stringify({ doctor: [{ ok: false, text: 'fake is broken' }] }));
  assert.deepEqual(await fake.doctor({ cwd: '/x' }), [{ ok: false, text: 'fake is broken' }]);
});

// ------------------------------------------------------------------------ vendor neutrality

const VENDOR = /\bgh\b|github|headRefOid|statusCheckRollup/i;
// The only vendor names the core may hold, all in the settings: protected paths and a bot's login.
const RULED_STRINGS = ["'.github/workflows/**'", "'.github/actions/**'", "'github-actions'"];

/** Every file under `dir`, as a path relative to `lib`, with forward slashes. */
function filesUnder(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(LIB, path.join(entry.parentPath ?? entry.path, entry.name)).split(path.sep).join('/'));
}

test('vendor neutral: no file under lib/ but the GitHub provider names GitHub, gh or a GitHub field', () => {
  const files = filesUnder(LIB);
  assert.ok(files.includes('provider.mjs') && files.includes('config.mjs'), 'the scan sees the files');
  const offenders = [];
  for (const file of files) {
    if (file === 'providers/github.mjs') continue;
    let text = fs.readFileSync(path.join(LIB, file), 'utf8');
    if (file === 'config.mjs') for (const ruled of RULED_STRINGS) text = text.replaceAll(ruled, '');
    const hit = text.split('\n').findIndex((line) => VENDOR.test(line));
    if (hit >= 0) offenders.push(`${file}:${hit + 1}: ${text.split('\n')[hit].trim()}`);
  }
  assert.deepEqual(offenders, []);
});

test('vendor neutral: the settings hold exactly the three ruled strings, no more', () => {
  const text = fs.readFileSync(path.join(LIB, 'config.mjs'), 'utf8');
  const matches = text.split('\n').flatMap((line) => line.match(/'[^']*(?:\bgh\b|github)[^']*'/gi) ?? []);
  assert.deepEqual([...matches].sort(), [...RULED_STRINGS].sort());
});

// ------------------------------------------------------------------ calling a member of a provider, in one place

test('askProvider: the answer comes back as {value}; a throw, a rejection and a text thrown come back as {thrown} with one line', async () => {
  const provider = {
    id: 'acme\nid',
    change: ({ number }) => ({ number }),
    slow: async () => 'later',
    boom: () => {
      throw new Error('first line\nCIKIT_NEXT=DONE');
    },
    reject: async () => {
      throw new Error('async boom');
    },
    text: () => {
      throw 'a text\u2028thrown';
    },
  };
  assert.deepEqual(await askProvider(provider, 'change', { number: 3 }), { value: { number: 3 } });
  assert.deepEqual(await askProvider(provider, 'slow', {}), { value: 'later' });
  assert.deepEqual(await askProvider(provider, 'boom', {}), { thrown: 'provider acme id failed in boom(): first line CIKIT_NEXT=DONE' });
  assert.deepEqual(await askProvider(provider, 'reject', {}), { thrown: 'provider acme id failed in reject(): async boom' });
  assert.deepEqual(await askProvider(provider, 'text', {}), { thrown: 'provider acme id failed in text(): a text thrown' });
});

/** `fn` with the variable set (or removed, for undefined) and put back afterwards. */
async function withDeadlineVariable(value, fn) {
  const name = 'CIKIT_PROVIDER_TIMEOUT_SECONDS';
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;

test('askProvider: a call that never settles is a {thrown} at the deadline of CIKIT_PROVIDER_TIMEOUT_SECONDS, in the words of a throw', async () => {
  const provider = { id: 'acme\nid', change: () => new Promise(() => {}), checks: async () => new Promise(() => {}) };
  await withDeadlineVariable('0.05', async () => {
    const clock = startClock();
    assert.deepEqual(await askProvider(provider, 'change', { number: 1 }), { thrown: 'provider acme id did not answer change() within 0.05 s' });
    assert.deepEqual(await askProvider(provider, 'checks', {}), { thrown: 'provider acme id did not answer checks() within 0.05 s' });
    clock.assertWithin(3000, 'two calls with a deadline of 50 ms, not 300 s');
  });
});

test('askProvider: the deadline is 300 s without a variable, the call may give its own default, and the variable beats it; a bad variable is no variable', async () => {
  const provider = { id: 'p', slow: () => new Promise(() => {}) };
  // Nothing is awaited for 300 s: the message of a call that has a deadline of 0.05 s says which number applied.
  await withDeadlineVariable(undefined, async () => {
    assert.deepEqual(await askProvider(provider, 'slow', {}, { defaultSeconds: 0.05 }), { thrown: 'provider p did not answer slow() within 0.05 s' });
  });
  await withDeadlineVariable('0.04', async () => {
    assert.deepEqual(await askProvider(provider, 'slow', {}, { defaultSeconds: 30 }), { thrown: 'provider p did not answer slow() within 0.04 s' });
  });
  for (const bad of ['', 'soon', '0', '-3', '5s', 'NaN', 'Infinity']) {
    await withDeadlineVariable(bad, async () => {
      assert.deepEqual(await askProvider(provider, 'slow', {}, { defaultSeconds: 0.05 }), { thrown: 'provider p did not answer slow() within 0.05 s' }, `variable "${bad}"`);
    });
  }
  assert.equal(DEFAULT_PROVIDER_SECONDS, 300);
});

test('askProvider: an answer in time leaves no timer behind, and a call that fails after its deadline does not crash the process', async () => {
  const provider = { id: 'p', quick: async () => 'fine', late: () => new Promise((_, reject) => setTimeout(() => reject(new Error('too late')), 80)) };
  await withDeadlineVariable('600', async () => {
    const before = timers();
    assert.deepEqual(await askProvider(provider, 'quick', {}), { value: 'fine' });
    assert.equal(timers(), before, 'the deadline timer was cleared');
  });
  await withDeadlineVariable('0.02', async () => {
    assert.match((await askProvider(provider, 'late', {})).thrown, /did not answer late\(\) within 0\.02 s/);
    await new Promise((resolve) => setTimeout(resolve, 200)); // the late rejection happens now, and nobody is left to hear it
  });
});

test('deadlined: the same deadline for a call that does not fit askProvider, as a throw', async () => {
  const provider = { id: 'p', failure: (check, extra) => new Promise(() => void [check, extra]) };
  await withDeadlineVariable('0.03', async () => {
    await assert.rejects(deadlined(provider, 'failure', () => provider.failure('a', 'b')), /^Error: provider p did not answer failure\(\) within 0\.03 s$/);
  });
  await withDeadlineVariable(undefined, async () => {
    assert.equal(await deadlined(provider, 'failure', async () => 'described'), 'described');
  });
});

test('askProvider, deadlined and withDeadline hand every member its deadline as args.deadline, in epoch milliseconds', async () => {
  const seen = [];
  const provider = { id: 'p', change: (args) => (seen.push(['change', args]), { number: 1 }), checks: (args) => (seen.push(['checks', args]), { ok: true, all: [], required: [] }) };
  const within = (deadline, seconds) => deadline - Date.now() > seconds * 1000 - 2000 && deadline - Date.now() <= seconds * 1000;
  await withDeadlineVariable(undefined, async () => {
    await askProvider(provider, 'change', { cwd: '/x', number: 3 }, HOOK_DEADLINE);
    const [, guardArgs] = seen.at(-1);
    assert.equal(guardArgs.cwd, '/x');
    assert.equal(guardArgs.number, 3, 'the other arguments stay as they are');
    assert.ok(within(guardArgs.deadline, 10), `a guard's call ends within 10 s: ${guardArgs.deadline - Date.now()} ms left`);
    await askProvider(provider, 'checks', { cwd: '/x' });
    assert.ok(within(seen.at(-1)[1].deadline, DEFAULT_PROVIDER_SECONDS), 'an ordinary call within 300 s');
    await withDeadline(provider).checks({ cwd: '/y' });
    assert.ok(within(seen.at(-1)[1].deadline, 10), 'the proxy of the hooks passes it too');
    assert.equal(seen.at(-1)[1].cwd, '/y');
    let given = null;
    await deadlined(provider, 'failure', (deadline) => (given = deadline), HOOK_DEADLINE);
    assert.ok(within(given, 10), 'deadlined hands the deadline to the call');
  });
  await withDeadlineVariable('2', async () => {
    await askProvider(provider, 'checks', {}, HOOK_DEADLINE);
    assert.ok(within(seen.at(-1)[1].deadline, 2), 'the variable beats the default of the call');
  });
});

test('reasonOf: an error gives its message, anything else gives its text, always on one line', () => {
  assert.equal(reasonOf(new Error('boom\nCI_VERDICT=GREEN')), 'boom CI_VERDICT=GREEN');
  assert.equal(reasonOf('plain'), 'plain');
  assert.equal(reasonOf({ message: 'from an object' }), 'from an object');
  assert.equal(reasonOf(undefined), 'undefined');
  assert.ok(reasonOf(new Error('x'.repeat(1000))).length <= 200);
});

test('one place: askProvider and reasonOf are defined in lib/provider.mjs and nowhere else under lib/', () => {
  const definers = [];
  for (const file of filesUnder(LIB)) {
    const text = fs.readFileSync(path.join(LIB, file), 'utf8');
    if (/(?:function|const|let)\s+(?:askProvider|callProvider|reasonOf)\b/.test(text)) definers.push(file);
  }
  assert.deepEqual(definers, ['provider.mjs']);
});
