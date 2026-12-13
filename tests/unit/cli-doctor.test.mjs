// The command line through the real bin/cikit: `doctor`, its core lines, the lines of a provider, and what it says about
// provider modules, settings files and secrets. (The exit codes are in cli-exit.test.mjs; `help` and calls that never settle are in cli.test.mjs.)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DOCTOR_PROVIDER_SECONDS, nodeCheck } from '../../lib/doctor.mjs';
import { chk, cikit, ownWorld, useWorld } from '../support/next-world.mjs';
import { linesOf, run } from '../support/wait-world.mjs';
import { NEVER, TINY, WELL_UNDER_DEFAULT, writeWrapped } from '../support/wrapped-provider.mjs';

useWorld();

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A folder outside any repository, gone when the test ends. */
function emptyFolder(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-cli-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ================================================================================================ doctor

/** Run `cikit doctor` and give its lines; it exits 0 and leaves standard error empty whatever it finds. */
function doctorOf(w, env = {}, options = {}) {
  const r = cikit(w, ['doctor'], { env, ...options });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  return { ...r, lines: linesOf(r) };
}

/** The first line of `lines` that matches `pattern`, or a failure that prints them all. */
function lineOf(lines, pattern) {
  const found = lines.find((line) => pattern.test(line));
  assert.ok(found, `no line matches ${pattern} in:\n${lines.join('\n')}`);
  return found;
}

const LINE_START = /^(?:ok {3}|WARN |FAIL )/;

/** A provider module for the world: its members after the fixed `change` and `checks`, which a member of the same name replaces. */
function writeProvider(w, members, { name = 'probe-provider.mjs', dir = w.repo.dir, id = 'probe' } = {}) {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    `const change = { number: 5, url: 'https://example.test/change/5', state: 'OPEN', draft: false, headSha: 'a'.repeat(40), headBranch: 'feat', baseBranch: 'main', mergeable: 'MERGEABLE', mergeState: 'CLEAN', reviewDecision: null };
export default { id: ${JSON.stringify(id)}, change() { return change; }, checks() { return { ok: true, all: [], required: [] }; }, ${members} };
`,
  );
  return file;
}

test('doctor: the core lines, the change request and the checks, the lines of the provider, then the loop state, in this order', (t) => {
  const w = ownWorld(t, { required: ['build'], checks: [[chk('build', 'pass'), chk('lint', 'pass')]] });
  const { lines } = doctorOf(w);
  const expected = [
    /^ok {3}node \d+\.\d+\.\d+ \(need >= 20\.11\)$/,
    /^ok {3}git on PATH: git version /,
    new RegExp(`^ok {3}repository: ${escapeRegExp(fs.realpathSync(w.root))} \\(branch feat\\)$`),
    /^ok {3}settings: no settings file found; the built-in defaults apply$/,
    /^ok {3}provider: fake \(module .*fake-provider\.mjs, set by CIKIT_PROVIDER\)$/,
    /^ok {3}pull request for this branch: #1 https:\/\/example\.test\/change\/1$/,
    /^ok {3}checks: 2 total, 1 required -> gating on required checks$/,
    /^ok {3}fake provider: answers come from the scenario file$/,
    /^ok {3}loop state: guards off, 0 recorded verdict\(s\) on branch feat$/,
  ];
  assert.equal(lines.length, expected.length, lines.join('\n'));
  expected.forEach((pattern, i) => assert.match(lines[i], pattern, `line ${i + 1}`));
});

test('doctor: a loop.max_iterations that is no whole number above 0 is a WARN line that names the default used instead', (t) => {
  const w = ownWorld(t);
  const repoFile = path.join(w.root, '.cikitrc.json');
  fs.writeFileSync(repoFile, '{"loop": {"max_iterations": "five"}}');
  let { lines } = doctorOf(w);
  const warning = lineOf(lines, /max_iterations/);
  assert.equal(warning, 'WARN loop.max_iterations is "five", not a whole number above 0; the default of 5 applies');
  assert.ok(lines.indexOf(warning) > lines.indexOf('ok   settings file: .cikitrc.json'), 'it follows the settings files');
  fs.writeFileSync(repoFile, '{"loop": {"max_iterations": 0}}');
  assert.ok(doctorOf(w).lines.includes('WARN loop.max_iterations is 0, not a whole number above 0; the default of 5 applies'));
  fs.writeFileSync(repoFile, '{"loop": {"max_iterations": 3}}');
  ({ lines } = doctorOf(w));
  assert.ok(!lines.some((line) => line.includes('max_iterations')), lines.join('\n'));
});

test('doctor: with no required check the checks line says it gates on all checks', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'pass'), chk('lint', 'fail')]] });
  assert.ok(doctorOf(w).lines.includes('ok   checks: 2 total, 0 required -> gating on all checks'));
});

test('doctor: loop state shows guards on and the recorded verdicts of an armed branch', (t) => {
  const w = ownWorld(t, { checks: [[chk('build', 'fail')]], logs: { build: 'Error: x' } });
  assert.equal(cikit(w, ['start']).status, 0);
  assert.equal(run(w, ['wait', '--quiet']).status, 0);
  assert.ok(doctorOf(w).lines.includes('ok   loop state: guards on, 1 recorded verdict(s) on branch feat'));
});

test('doctor: each settings file that is found is named, and a broken one is a WARN line that says it is ignored', (t) => {
  const w = ownWorld(t);
  const user = path.join(w.repo.env.XDG_CONFIG_HOME, 'cikit', 'config.json');
  const repoFile = path.join(w.root, '.cikitrc.json');
  fs.mkdirSync(path.dirname(user), { recursive: true });

  fs.writeFileSync(user, '﻿{"wait": {"poll_seconds": 5}}');
  assert.deepEqual(doctorOf(w).lines.filter((line) => line.includes('settings')), [`ok   settings file: ${user}`]);

  fs.writeFileSync(repoFile, '{ "loop": { "max_iterations": ');
  let { lines } = doctorOf(w);
  assert.ok(lines.includes(`ok   settings file: ${user}`));
  assert.ok(lines.includes('WARN settings file .cikitrc.json is not valid JSON; it is ignored'), lines.join('\n'));
  lineOf(lines, /^ok {3}provider: /); // the rest of the report still comes

  fs.writeFileSync(repoFile, '[1, 2]');
  assert.ok(doctorOf(w).lines.includes('WARN settings file .cikitrc.json is not a JSON object; it is ignored'));
  fs.writeFileSync(repoFile, 'null');
  assert.ok(doctorOf(w).lines.includes('WARN settings file .cikitrc.json is not a JSON object; it is ignored'));

  fs.writeFileSync(user, '{nope');
  fs.writeFileSync(repoFile, '{"loop": {"max_iterations": 3}}');
  lines = doctorOf(w).lines;
  assert.ok(lines.includes(`WARN settings file ${user} is not valid JSON; it is ignored`));
  assert.ok(lines.includes('ok   settings file: .cikitrc.json'));
  assert.ok(!lines.some((line) => line.includes('no settings file found')));

  fs.rmSync(repoFile);
  fs.mkdirSync(repoFile);
  assert.match(lineOf(doctorOf(w).lines, /^WARN settings file \.cikitrc\.json/), /cannot be read \(EISDIR\); it is ignored$/);
});

test('doctor: a provider module that .cikitrc.json names is named, with a warning that its code runs, before it is loaded', (t) => {
  const w = ownWorld(t);
  writeProvider(w, '', { name: 'repo-provider.mjs', dir: w.root });
  fs.writeFileSync(path.join(w.root, '.cikitrc.json'), JSON.stringify({ provider: 'repo-provider.mjs' }));
  const { lines } = doctorOf(w, { CIKIT_PROVIDER: '' });
  const warn = lines.findIndex((line) => /^WARN provider module repo-provider\.mjs is named in \.cikitrc\.json: its code runs whenever cikit loads it/.test(line));
  const chosen = lines.indexOf('ok   provider: probe (module repo-provider.mjs, set in .cikitrc.json)');
  assert.ok(warn >= 0 && chosen > warn, lines.join('\n'));
  assert.ok(lines.includes('ok   pull request for this branch: #5 https://example.test/change/5'));
});

test('doctor: CIKIT_PROVIDER beats .cikitrc.json, so a module that only the repository names is neither loaded nor warned about', (t) => {
  const w = ownWorld(t);
  fs.writeFileSync(path.join(w.root, '.cikitrc.json'), JSON.stringify({ provider: 'not-there.mjs' }));
  const { lines } = doctorOf(w);
  assert.ok(!lines.some((line) => line.includes('not-there.mjs')), lines.join('\n'));
  assert.ok(!lines.some((line) => line.startsWith('WARN provider')));
  lineOf(lines, /^ok {3}provider: fake \(module .*fake-provider\.mjs, set by CIKIT_PROVIDER\)$/);
});

test('doctor: a module from the person\'s own settings or the environment gets no warning; a built-in provider and auto are told apart', (t) => {
  const w = ownWorld(t);
  const user = path.join(w.repo.env.XDG_CONFIG_HOME, 'cikit', 'config.json');
  fs.mkdirSync(path.dirname(user), { recursive: true });
  const file = writeProvider(w, '');
  fs.writeFileSync(user, JSON.stringify({ provider: file }));
  let { lines } = doctorOf(w, { CIKIT_PROVIDER: '' });
  assert.ok(lines.includes(`ok   provider: probe (module ${file}, set in ${user})`), lines.join('\n'));
  assert.ok(!lines.some((line) => line.startsWith('WARN provider')));

  // With "auto" and a repository whose origin is a plain folder, no built-in provider recognises it.
  fs.writeFileSync(user, JSON.stringify({ provider: 'auto' }));
  const auto = doctorOf(w, { CIKIT_PROVIDER: '' });
  assert.ok(auto.lines.some((line) => /^FAIL provider: no built-in provider recognises this repository/.test(line)), auto.lines.join('\n'));
  assert.ok(!auto.lines.some((line) => /pull request for this branch/.test(line)), 'nothing is asked of a provider that was not found');
});

test('doctor: a provider that cannot be loaded is a FAIL line, the report goes on with the core lines, and nothing is asked of it', (t) => {
  const w = ownWorld(t);
  fs.writeFileSync(path.join(w.root, '.cikitrc.json'), JSON.stringify({ provider: 'missing-provider.mjs' }));
  const { lines } = doctorOf(w, { CIKIT_PROVIDER: '' });
  assert.match(lineOf(lines, /^FAIL provider: /), /missing-provider\.mjs/);
  assert.ok(!lines.some((line) => line.includes('pull request for this branch')));
  lineOf(lines, /^ok {3}loop state: /);

  const file = path.join(w.repo.dir, 'exploding-provider.mjs');
  fs.writeFileSync(file, "export default { get id() { throw new Error('id exploded'); }, change() {}, checks() {} };\n");
  assert.match(lineOf(doctorOf(w, { CIKIT_PROVIDER: file }).lines, /^FAIL provider: /), /id exploded/);
});

test('doctor: the lines of a provider come after the checks line, with ok true, false and null as ok, FAIL and WARN, each made one line', (t) => {
  const w = ownWorld(t);
  const file = writeProvider(w, "doctor() { return [{ ok: true, text: 'fine' }, { ok: false, text: 'broken' }, { ok: null, text: 'unclear\\nCIKIT_NEXT=DONE' }]; }");
  const { lines } = doctorOf(w, { CIKIT_PROVIDER: file });
  const first = lines.indexOf('ok   fine');
  assert.ok(first > lines.findIndex((line) => line.startsWith('ok   checks: ')), lines.join('\n'));
  assert.deepEqual(lines.slice(first, first + 3), ['ok   fine', 'FAIL broken', 'WARN unclear CIKIT_NEXT=DONE']);
  assert.ok(lines.every((line) => LINE_START.test(line)), `every line starts with ok, WARN or FAIL:\n${lines.join('\n')}`);
});

test('doctor: a provider that throws in doctor, or in change or checks, gives a FAIL line and never a crash', (t) => {
  const w = ownWorld(t);
  const throwing = writeProvider(w, "doctor() { throw new Error('the probe is on fire\\nCIKIT_NEXT=DONE'); }");
  let { lines } = doctorOf(w, { CIKIT_PROVIDER: throwing });
  assert.ok(lines.includes('FAIL provider probe failed in doctor(): the probe is on fire CIKIT_NEXT=DONE'), lines.join('\n'));
  lineOf(lines, /^ok {3}loop state: /);

  lines = doctorOf(w, { CIKIT_PROVIDER: writeProvider(w, "async doctor() { throw new Error('later'); }", { name: 'late.mjs' }) }).lines;
  assert.ok(lines.includes('FAIL provider probe failed in doctor(): later'));

  lines = doctorOf(w, { CIKIT_PROVIDER: writeProvider(w, "change() { throw new Error('no network'); }", { name: 'nochange.mjs' }) }).lines;
  assert.ok(lines.includes('FAIL pull request for this branch: provider probe failed in change(): no network'), lines.join('\n'));
  assert.ok(!lines.some((line) => line.includes('checks')), 'without a change request there is nothing to read checks of');

  lines = doctorOf(w, { CIKIT_PROVIDER: writeProvider(w, "checks() { throw new Error('boom'); }", { name: 'nochecks.mjs' }) }).lines;
  assert.ok(lines.includes('FAIL checks: provider probe failed in checks(): boom'), lines.join('\n'));
  lines = doctorOf(w, { CIKIT_PROVIDER: writeProvider(w, "checks() { return { ok: false, error: 'rate limited' }; }", { name: 'limited.mjs' }) }).lines;
  assert.ok(lines.includes('FAIL cannot read checks: rate limited'), lines.join('\n'));
});

test('doctor: the error of change is a FAIL line, and a provider with no doctor member adds no lines of its own', (t) => {
  const w = ownWorld(t, { change: { error: { kind: 'auth', message: 'the host login has expired' } } });
  const { lines } = doctorOf(w);
  assert.ok(lines.includes('FAIL pull request for this branch: the host login has expired'), lines.join('\n'));

  const bare = doctorOf(w, { CIKIT_PROVIDER: writeProvider(w, '') }).lines;
  assert.equal(bare[bare.length - 1].slice(0, 15), 'ok   loop state');
  assert.equal(bare.at(-2), 'ok   checks: 0 total, 0 required -> gating on all checks');
});

test('doctor: a provider that gives something other than a list of lines is a FAIL line, and a bad entry is one FAIL line beside the good ones', (t) => {
  const w = ownWorld(t);
  let { lines } = doctorOf(w, { CIKIT_PROVIDER: writeProvider(w, "doctor() { return 'fine'; }") });
  assert.ok(lines.includes('FAIL provider probe: doctor() did not give a list of lines'), lines.join('\n'));
  lines = doctorOf(w, { CIKIT_PROVIDER: writeProvider(w, "doctor() { return [null, { ok: true, text: 'fine' }, { ok: 'yes', text: 'odd' }, { ok: true }]; }", { name: 'odd.mjs' }) }).lines;
  assert.equal(lines.filter((line) => line === 'FAIL provider probe: doctor() gave a line that is not {ok, text}').length, 3, lines.join('\n'));
  assert.ok(lines.includes('ok   fine'));
});

test('doctor: outside a repository it says so with FAIL and stops before the provider; it still exits 0', (t) => {
  const w = ownWorld(t);
  const { lines } = doctorOf(w, {}, { cwd: emptyFolder(t) });
  assert.match(lines[0], /^ok {3}node /);
  assert.ok(lines.includes('FAIL repository: not inside a git repository (run cikit in your project)'), lines.join('\n'));
  assert.ok(!lines.some((line) => /provider|pull request|checks|settings/.test(line)), lines.join('\n'));
});

test('doctor: a detached HEAD is a WARN line, and the report goes on', (t) => {
  const w = ownWorld(t);
  w.repo.git(['checkout', '-q', '--detach']);
  const { lines } = doctorOf(w);
  const repoLine = lineOf(lines, /^WARN repository: /);
  assert.ok(repoLine.includes(fs.realpathSync(w.root)) && repoLine.includes('detached HEAD'), repoLine);
  lineOf(lines, /^ok {3}pull request for this branch: /);
});

test('doctor: no git on the path is a FAIL line for git and for the repository', (t) => {
  const w = ownWorld(t);
  const { lines } = doctorOf(w, { PATH: emptyFolder(t) });
  assert.match(lineOf(lines, /^FAIL git /), /not installed or not on PATH/);
  lineOf(lines, /^FAIL repository: /);
});

test('doctor: nodeCheck passes 20.11 and newer and fails the older ones, naming the need', () => {
  for (const version of ['20.11.0', '20.11.1', '20.12.0', '21.0.0', '22.23.1', '24.0.0-nightly2025']) assert.equal(nodeCheck(version).ok, true, version);
  for (const version of ['18.19.0', '20.10.0', '20.0.1', '19.9.0', '8.0.0', 'nonsense']) assert.equal(nodeCheck(version).ok, false, version);
  assert.equal(nodeCheck('18.19.0').text, 'node 18.19.0 (need >= 20.11)');
});

// ============================================================================ a call that never settles

test('doctor: a change(), a checks() or a doctor() that never settles is a FAIL line at the deadline, and the report goes on', (t) => {
  const w = ownWorld(t);
  const started = Date.now();
  const hungChange = doctorOf(w, { CIKIT_PROVIDER: writeWrapped(w, `change() { return ${NEVER}; }`, { name: 'a.mjs' }), ...TINY }).lines;
  assert.ok(hungChange.includes('FAIL pull request for this branch: provider probe did not answer change() within 0.3 s'), hungChange.join('\n'));
  lineOf(hungChange, /^ok {3}loop state: /);

  const hungChecks = doctorOf(w, { CIKIT_PROVIDER: writeWrapped(w, `checks() { return ${NEVER}; }`, { name: 'b.mjs' }), ...TINY }).lines;
  assert.ok(hungChecks.includes('FAIL checks: provider probe did not answer checks() within 0.3 s'), hungChecks.join('\n'));
  lineOf(hungChecks, /^ok {3}pull request for this branch: /);

  const hungDoctor = doctorOf(w, { CIKIT_PROVIDER: writeWrapped(w, `doctor() { return ${NEVER}; }`, { name: 'c.mjs' }), ...TINY }).lines;
  assert.ok(hungDoctor.includes('FAIL provider probe did not answer doctor() within 0.3 s'), hungDoctor.join('\n'));
  lineOf(hungDoctor, /^ok {3}checks: /);
  lineOf(hungDoctor, /^ok {3}loop state: /);
  assert.ok(Date.now() - started < WELL_UNDER_DEFAULT);
});

test('doctor asks a provider for 30 seconds at most, unless the variable says otherwise', () => {
  assert.equal(DOCTOR_PROVIDER_SECONDS, 30);
});

// ================================================================================ secrets in text

test('doctor: a password in a URL that a provider echoes, or that a repository has, is not printed', (t) => {
  const w = ownWorld(t);
  const secret = 'https://bob:s3cretpw@example.test/acme/web.git';
  w.repo.git(['remote', 'set-url', 'origin', secret]);
  const origin = w.repo.git(['remote', 'get-url', 'origin']);
  assert.equal(origin, secret, 'the fixture really has the credential');
  const members = `
    change() { return { error: { kind: 'error', message: 'cannot reach ${secret} (login failed)' } }; },
    doctor() { return [{ ok: false, text: 'the remote is ${secret}' }]; }`;
  const r = doctorOf(w, { CIKIT_PROVIDER: writeWrapped(w, members) });
  assert.doesNotMatch(r.stdout, /s3cretpw|bob/);
  assert.ok(r.lines.includes('FAIL pull request for this branch: cannot reach https://***@example.test/acme/web.git (login failed)'), r.lines.join('\n'));
  assert.ok(r.lines.includes('FAIL the remote is https://***@example.test/acme/web.git'));
  const next = cikit(w, ['next'], { env: { CIKIT_PROVIDER: writeWrapped(w, members, { name: 'second.mjs' }) } });
  assert.doesNotMatch(next.stdout + next.stderr, /s3cretpw|bob:/);
});

// ============================================================================ odd answers of a provider

test('doctor: a change with no usable number is a FAIL line, whatever else it holds', (t) => {
  const w = ownWorld(t);
  const odd = [
    ['{}', 'change() { return {}; }'],
    ['a number that cannot be printed', "change() { return { number: { toString() { throw new Error('no text'); } }, url: 'https://example.test/c' }; }"],
    ['a number of 0', "change() { return { number: 0, url: 'https://example.test/c' }; }"],
    ['a number of text', "change() { return { number: 'twelve', url: 'https://example.test/c' }; }"],
    ['a fraction', "change() { return { number: 1.5, url: 'https://example.test/c' }; }"],
  ];
  for (const [what, member] of odd) {
    const { lines } = doctorOf(w, { CIKIT_PROVIDER: writeWrapped(w, member, { name: 'odd-change.mjs' }) });
    assert.ok(lines.includes('FAIL pull request for this branch: the provider gave a change with no usable number'), `${what}:\n${lines.join('\n')}`);
    assert.ok(!lines.some((line) => line.includes('#undefined') || line.startsWith('ok   checks')), what);
    lineOf(lines, /^ok {3}loop state: /);
  }
  const fine = doctorOf(w, { CIKIT_PROVIDER: writeWrapped(w, "change() { return { ...fake.change(), number: '12' }; }", { name: 'text-number.mjs' }) }).lines;
  assert.ok(fine.some((line) => /^ok {3}pull request for this branch: #12 /.test(line)), fine.join('\n'));
});

test('doctor: an answer that throws when it is read is one FAIL line, never a crash, and the loop state still comes', (t) => {
  const w = ownWorld(t);
  const members = "change() { return { ...fake.change(), get url() { throw new Error('url exploded'); } }; }";
  const r = doctorOf(w, { CIKIT_PROVIDER: writeWrapped(w, members) });
  assert.match(lineOf(r.lines, /^FAIL /), /url exploded/);
  lineOf(r.lines, /^ok {3}loop state: /);
  const idHidden = "checks() { return { ok: true, all: [{ get name() { throw new Error('name exploded'); } }], required: [] }; }";
  const second = doctorOf(w, { CIKIT_PROVIDER: writeWrapped(w, idHidden, { name: 'second.mjs' }) });
  assert.ok(second.lines.every((line) => LINE_START.test(line)), second.lines.join('\n'));
  lineOf(second.lines, /^ok {3}loop state: /);
});

// ================================================================== a provider module inside the work tree

test('doctor: a provider module inside the work tree is warned about, whoever named it; one outside it is not', (t) => {
  const w = ownWorld(t);
  const inside = writeWrapped(w, '', { name: 'tree-provider.mjs' });
  fs.copyFileSync(inside, path.join(w.root, 'tree-provider.mjs'));

  // By the environment, with an absolute path inside the tree.
  let { lines } = doctorOf(w, { CIKIT_PROVIDER: path.join(w.root, 'tree-provider.mjs') });
  const warn = lineOf(lines, /^WARN provider module /);
  assert.match(warn, /lies inside this work tree/);
  assert.match(warn, /CIKIT_PROVIDER/);
  assert.match(warn, /its code runs whenever cikit loads it/);
  assert.ok(lines.indexOf(warn) < lines.findIndex((line) => line.startsWith('ok   provider: ')), 'before the module is loaded');

  // By the person's own settings, with a path that is relative to the repository.
  const user = path.join(w.repo.env.XDG_CONFIG_HOME, 'cikit', 'config.json');
  fs.mkdirSync(path.dirname(user), { recursive: true });
  fs.writeFileSync(user, JSON.stringify({ provider: 'tree-provider.mjs' }));
  ({ lines } = doctorOf(w, { CIKIT_PROVIDER: '' }));
  assert.match(lineOf(lines, /^WARN provider module tree-provider\.mjs lies inside this work tree/), new RegExp(escapeRegExp(user)));

  // A path that climbs out of the tree and back in is inside as well.
  fs.writeFileSync(user, JSON.stringify({ provider: `../work/tree-provider.mjs` }));
  assert.match(lineOf(doctorOf(w, { CIKIT_PROVIDER: '' }).lines, /^WARN provider module /), /lies inside this work tree/);

  // Outside the tree, named by the person: no warning.
  fs.writeFileSync(user, JSON.stringify({ provider: inside }));
  assert.ok(!doctorOf(w, { CIKIT_PROVIDER: '' }).lines.some((line) => line.startsWith('WARN provider')));

  // The repository's own file still gets its own wording, inside the tree or not.
  fs.writeFileSync(path.join(w.root, '.cikitrc.json'), JSON.stringify({ provider: inside }));
  assert.match(lineOf(doctorOf(w, { CIKIT_PROVIDER: '' }).lines, /^WARN provider module /), /is named in \.cikitrc\.json: its code runs whenever cikit loads it/);
});

test('doctor: a link inside the tree to a module outside it, and a module inside through a link, are told by where the file really is', (t) => {
  if (process.platform === 'win32') return;
  const w = ownWorld(t);
  const outside = writeWrapped(w, '', { name: 'real-outside.mjs' });
  fs.symlinkSync(outside, path.join(w.root, 'link-out.mjs'));
  const linked = doctorOf(w, { CIKIT_PROVIDER: path.join(w.root, 'link-out.mjs') }).lines;
  assert.ok(!linked.some((line) => line.startsWith('WARN provider')), 'the code is outside: nothing in the tree can change it');

  fs.copyFileSync(outside, path.join(w.root, 'real-inside.mjs'));
  fs.symlinkSync(path.join(w.root, 'real-inside.mjs'), path.join(w.repo.dir, 'link-in.mjs'));
  assert.match(lineOf(doctorOf(w, { CIKIT_PROVIDER: path.join(w.repo.dir, 'link-in.mjs') }).lines, /^WARN provider module /), /lies inside this work tree/);
});

// =============================================================================== doctor takes no arguments

test('doctor: a word or a flag it does not know is a usage error with nothing on standard output', (t) => {
  const w = ownWorld(t);
  for (const args of [['now'], ['--json'], ['--fix=1'], ['--', 'x']]) {
    const r = cikit(w, ['doctor', ...args]);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^cikit: doctor takes no arguments/, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  }
  assert.equal(cikit(w, ['doctor']).status, 0);
});
