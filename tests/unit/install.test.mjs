// install.sh: `--prefix` links the command, `--skills` copies the skills, `--uninstall` removes exactly those, and a
// flag it does not know is refused. Every test works in a temporary folder and sets HOME to it, so nothing of the real
// home folder is read or written. Tests that could destroy the skills of the checkout (a skills folder that is the
// checkout's own) run a copy of the checkout, never the real one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL = path.join(ROOT, 'install.sh');
const SKILLS = ['ci-fix', 'ci-wait', 'pr-babysit', 'pr-sync', 'pr-threads'];
const MARKER = '.installed-by-cikit';
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

/** A temporary folder that goes away when the test ends. */
function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-install-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Run an install script (the real one by default) with `args` through `shell` (`sh` by default) with `home` as the home
 * folder. `options`: script, cwd, and path (folders put in front of PATH).
 */
function install(home, args, shell = 'sh', options = {}) {
  const env = { ...process.env, HOME: home };
  if (options.path) env.PATH = `${options.path}${path.delimiter}${process.env.PATH}`;
  const done = spawnSync(shell, [options.script ?? INSTALL, ...args], { encoding: 'utf8', env, cwd: options.cwd });
  return { code: done.status, out: done.stdout, err: done.stderr };
}

/** A copy of the checkout that install.sh can run in without risk: the script, a stub command and the skills. */
function makeKit(t) {
  const kit = tmp(t);
  fs.mkdirSync(path.join(kit, 'bin'));
  fs.copyFileSync(INSTALL, path.join(kit, 'install.sh'));
  fs.writeFileSync(path.join(kit, 'bin', 'cikit'), '#!/bin/sh\necho stub\n', { mode: 0o755 });
  fs.cpSync(path.join(ROOT, 'skills'), path.join(kit, 'skills'), { recursive: true });
  return { kit, script: path.join(kit, 'install.sh') };
}

const listing = (dir) => fs.readdirSync(dir).sort();

/** Every file under `dir` as {relative path: content}, folders as empty entries, so two trees can be compared. */
function snapshot(dir, base = dir, found = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const key = path.relative(base, file);
    if (entry.isDirectory()) {
      found[`${key}/`] = '';
      snapshot(file, base, found);
    } else found[key] = fs.readFileSync(file, 'utf8');
  }
  return found;
}

// ------------------------------------------------------------------------------- the command

test('install: --prefix puts an executable cikit in <prefix>/bin that runs', (t) => {
  const prefix = tmp(t);
  const done = install(prefix, ['--prefix', prefix]);
  assert.equal(done.code, 0, done.err);
  const link = path.join(prefix, 'bin', 'cikit');
  fs.accessSync(link, fs.constants.X_OK);
  assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(ROOT, 'bin', 'cikit')));
  const ran = spawnSync(link, ['version'], { encoding: 'utf8' });
  assert.equal(ran.stdout.trim(), VERSION);
  assert.match(done.out, /cikit/);
  assert.ok(done.out.includes(link), `the output names what it linked:\n${done.out}`);
});

test('install: the default prefix is ~/.local', (t) => {
  const home = tmp(t);
  const done = install(home, []);
  assert.equal(done.code, 0, done.err);
  fs.accessSync(path.join(home, '.local', 'bin', 'cikit'), fs.constants.X_OK);
});

test('install: a second run works and changes nothing', (t) => {
  const prefix = tmp(t);
  assert.equal(install(prefix, ['--prefix', prefix]).code, 0);
  const again = install(prefix, ['--prefix', prefix]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /already linked/);
  assert.deepEqual(listing(path.join(prefix, 'bin')), ['cikit']);
});

test('install: --prefix=DIR is read like --prefix DIR', (t) => {
  const prefix = tmp(t);
  assert.equal(install(prefix, [`--prefix=${prefix}`]).code, 0);
  fs.accessSync(path.join(prefix, 'bin', 'cikit'), fs.constants.X_OK);
});

test('install: --uninstall removes the link and nothing else', (t) => {
  const prefix = tmp(t);
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.writeFileSync(path.join(prefix, 'bin', 'other'), 'mine\n');
  assert.equal(install(prefix, ['--prefix', prefix]).code, 0);
  const done = install(prefix, ['--prefix', prefix, '--uninstall']);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(listing(path.join(prefix, 'bin')), ['other']);
  assert.equal(fs.readFileSync(path.join(prefix, 'bin', 'other'), 'utf8'), 'mine\n');
});

test('install: --uninstall with nothing installed is not an error', (t) => {
  const prefix = tmp(t);
  const done = install(prefix, ['--prefix', prefix, '--uninstall']);
  assert.equal(done.code, 0, done.err);
});

test('install: a file named cikit that is not a link is left alone', (t) => {
  const prefix = tmp(t);
  fs.mkdirSync(path.join(prefix, 'bin'));
  const theirs = path.join(prefix, 'bin', 'cikit');
  fs.writeFileSync(theirs, 'not ours\n');
  const done = install(prefix, ['--prefix', prefix]);
  assert.equal(done.code, 1);
  assert.match(done.err, /cikit/);
  assert.equal(fs.readFileSync(theirs, 'utf8'), 'not ours\n');
  assert.equal(install(prefix, ['--prefix', prefix, '--uninstall']).code, 0);
  assert.equal(fs.readFileSync(theirs, 'utf8'), 'not ours\n');
});

test('install: a link to another cikit is left alone, by install and by --uninstall', (t) => {
  const prefix = tmp(t);
  fs.mkdirSync(path.join(prefix, 'bin'));
  fs.writeFileSync(path.join(prefix, 'elsewhere'), '#!/bin/sh\n');
  const link = path.join(prefix, 'bin', 'cikit');
  fs.symlinkSync(path.join(prefix, 'elsewhere'), link);

  const done = install(prefix, ['--prefix', prefix]);
  assert.equal(done.code, 1);
  assert.ok(done.err.includes(path.join(prefix, 'elsewhere')), `the refusal names where the link points:\n${done.err}`);
  assert.equal(fs.readlinkSync(link), path.join(prefix, 'elsewhere'));

  assert.equal(install(prefix, ['--prefix', prefix, '--uninstall']).code, 0);
  assert.equal(fs.readlinkSync(link), path.join(prefix, 'elsewhere'));
});

test('install: a link that points nowhere is not replaced either', (t) => {
  const prefix = tmp(t);
  fs.mkdirSync(path.join(prefix, 'bin'));
  const link = path.join(prefix, 'bin', 'cikit');
  fs.symlinkSync(path.join(prefix, 'gone'), link);
  assert.equal(install(prefix, ['--prefix', prefix]).code, 1);
  assert.equal(fs.readlinkSync(link), path.join(prefix, 'gone'));
});

// -------------------------------------------------------------------------------- the skills

test('install: --skills copies the five skills, each with its SKILL.md and a marker listing its files', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  const done = install(prefix, ['--prefix', prefix, '--skills', skills]);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(listing(skills), SKILLS);
  for (const name of SKILLS) {
    const copy = fs.readFileSync(path.join(skills, name, 'SKILL.md'), 'utf8');
    assert.equal(copy, fs.readFileSync(path.join(ROOT, 'skills', name, 'SKILL.md'), 'utf8'));
    assert.ok(!fs.lstatSync(path.join(skills, name)).isSymbolicLink(), `${name} is a copy, not a link`);
    const shipped = Object.keys(snapshot(path.join(ROOT, 'skills', name))).filter((key) => !key.endsWith('/'));
    const marked = fs.readFileSync(path.join(skills, name, MARKER), 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(marked.sort(), shipped.sort(), `the marker of ${name} lists the files cikit copied`);
  }
});

test('install: without --skills no skill is copied', (t) => {
  const prefix = tmp(t);
  assert.equal(install(prefix, ['--prefix', prefix]).code, 0);
  assert.deepEqual(listing(prefix), ['bin']);
});

test('install: a copy cikit made is replaced by the next install, and a file the person added to it stays', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills]).code, 0);
  const wait = path.join(skills, 'ci-wait');
  fs.writeFileSync(path.join(wait, 'SKILL.md'), 'old\n');
  fs.writeFileSync(path.join(wait, 'my-notes.md'), 'mine\n');
  const done = install(prefix, ['--prefix', prefix, '--skills', skills]);
  assert.equal(done.code, 0, done.err);
  assert.equal(fs.readFileSync(path.join(wait, 'SKILL.md'), 'utf8'), fs.readFileSync(path.join(ROOT, 'skills', 'ci-wait', 'SKILL.md'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(wait, 'my-notes.md'), 'utf8'), 'mine\n');
  assert.deepEqual(listing(wait), [MARKER, 'SKILL.md', 'my-notes.md'].sort());
  assert.deepEqual(listing(skills), SKILLS, 'no staging folder is left behind');
});

test('install: a file that a newer copy of a skill no longer ships is removed, and so is its empty folder', (t) => {
  const { kit, script } = makeKit(t);
  const home = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  fs.mkdirSync(path.join(kit, 'skills', 'ci-fix', 'references'));
  fs.writeFileSync(path.join(kit, 'skills', 'ci-fix', 'references', 'extra.md'), 'extra\n');
  assert.equal(install(home, ['--prefix', home, '--skills', skills], 'sh', { script }).code, 0);
  assert.equal(fs.readFileSync(path.join(skills, 'ci-fix', 'references', 'extra.md'), 'utf8'), 'extra\n');
  assert.match(fs.readFileSync(path.join(skills, 'ci-fix', MARKER), 'utf8'), /^references\/extra\.md$/m);

  fs.rmSync(path.join(kit, 'skills', 'ci-fix', 'references'), { recursive: true });
  fs.writeFileSync(path.join(kit, 'skills', 'ci-fix', 'SKILL.md'), 'newer\n');
  assert.equal(install(home, ['--prefix', home, '--skills', skills], 'sh', { script }).code, 0);
  assert.deepEqual(listing(path.join(skills, 'ci-fix')), [MARKER, 'SKILL.md'].sort());
  assert.equal(fs.readFileSync(path.join(skills, 'ci-fix', 'SKILL.md'), 'utf8'), 'newer\n');
});

test('install: a skill folder that cikit did not make is left alone, and only that skill is skipped', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  fs.mkdirSync(path.join(skills, 'ci-fix'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'ci-fix', 'SKILL.md'), 'my own ci-fix\n');
  fs.writeFileSync(path.join(skills, 'ci-fix', 'mydata.txt'), 'precious\n');
  fs.mkdirSync(path.join(skills, 'mine'));
  fs.writeFileSync(path.join(skills, 'mine', 'SKILL.md'), 'mine\n');

  const done = install(prefix, ['--prefix', prefix, '--skills', skills]);
  assert.equal(done.code, 1, 'a skipped skill is not a success');
  assert.match(done.err, /ci-fix/);
  assert.match(done.err, /left alone/);
  assert.equal(fs.readFileSync(path.join(skills, 'ci-fix', 'SKILL.md'), 'utf8'), 'my own ci-fix\n');
  assert.equal(fs.readFileSync(path.join(skills, 'ci-fix', 'mydata.txt'), 'utf8'), 'precious\n');
  assert.deepEqual(listing(path.join(skills, 'ci-fix')), ['SKILL.md', 'mydata.txt']);
  assert.deepEqual(listing(skills), [...SKILLS, 'mine'].sort(), 'the other four skills are installed');
  fs.accessSync(path.join(prefix, 'bin', 'cikit'), fs.constants.X_OK);

  const gone = install(prefix, ['--prefix', prefix, '--skills', skills, '--uninstall']);
  assert.equal(gone.code, 0, gone.err);
  assert.deepEqual(listing(skills), ['ci-fix', 'mine']);
  assert.equal(fs.readFileSync(path.join(skills, 'ci-fix', 'mydata.txt'), 'utf8'), 'precious\n');
});

test('install: a folder that is no skill, or a file, with a skill name is left alone too', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  fs.mkdirSync(path.join(skills, 'ci-fix'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'ci-fix', 'notes.txt'), 'mine\n');
  fs.writeFileSync(path.join(skills, 'pr-sync'), 'a plain file\n');
  const done = install(prefix, ['--prefix', prefix, '--skills', skills]);
  assert.equal(done.code, 1);
  assert.equal(fs.readFileSync(path.join(skills, 'ci-fix', 'notes.txt'), 'utf8'), 'mine\n');
  assert.equal(fs.readFileSync(path.join(skills, 'pr-sync'), 'utf8'), 'a plain file\n');
  assert.deepEqual(listing(path.join(skills, 'ci-fix')), ['notes.txt']);
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills, '--uninstall']).code, 0);
  assert.equal(fs.readFileSync(path.join(skills, 'ci-fix', 'notes.txt'), 'utf8'), 'mine\n');
  assert.equal(fs.readFileSync(path.join(skills, 'pr-sync'), 'utf8'), 'a plain file\n');
});

test('install: --uninstall --skills removes the five copies it made and no other skill', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  fs.mkdirSync(path.join(skills, 'mine'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'mine', 'SKILL.md'), 'mine\n');
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills]).code, 0);
  const done = install(prefix, ['--prefix', prefix, '--skills', skills, '--uninstall']);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(listing(skills), ['mine']);
  assert.deepEqual(listing(prefix), ['bin']);
  assert.deepEqual(listing(path.join(prefix, 'bin')), []);
});

test('install: --uninstall removes the files cikit copied and keeps a folder that holds anything else', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills]).code, 0);
  fs.writeFileSync(path.join(skills, 'ci-wait', 'my-notes.md'), 'mine\n');
  const done = install(prefix, ['--prefix', prefix, '--skills', skills, '--uninstall']);
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(listing(skills), ['ci-wait']);
  assert.deepEqual(listing(path.join(skills, 'ci-wait')), ['my-notes.md']);
  assert.match(done.out, /left alone/);
  assert.match(done.out, /holds other files/);
  assert.ok(done.out.includes(path.join(skills, 'ci-wait')));
});

test('install: --uninstall without --skills leaves the skills where they are', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills]).code, 0);
  assert.equal(install(prefix, ['--prefix', prefix, '--uninstall']).code, 0);
  assert.deepEqual(listing(skills), SKILLS);
});

test('install: a marker that names a path outside its folder removes nothing outside it', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills]).code, 0);
  const outside = path.join(path.dirname(skills), 'outside.txt');
  fs.writeFileSync(outside, 'keep\n');
  fs.mkdirSync(path.join(skills, 'mine'));
  fs.writeFileSync(path.join(skills, 'mine', 'SKILL.md'), 'mine\n');
  fs.writeFileSync(path.join(skills, 'ci-fix', MARKER), ['SKILL.md', '../mine/SKILL.md', '../../outside.txt', outside, '..', ''].join('\n'));
  const done = install(prefix, ['--prefix', prefix, '--skills', skills, '--uninstall']);
  assert.equal(done.code, 0, done.err);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep\n');
  assert.equal(fs.readFileSync(path.join(skills, 'mine', 'SKILL.md'), 'utf8'), 'mine\n');
});

test('install: a copy that fails leaves the old copy as it was and no staging folder behind', (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills]).code, 0);
  fs.writeFileSync(path.join(skills, 'ci-wait', 'SKILL.md'), 'installed earlier\n');
  const before = snapshot(skills);

  const broken = tmp(t);
  fs.writeFileSync(path.join(broken, 'cp'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const done = install(prefix, ['--prefix', prefix, '--skills', skills], 'sh', { path: broken });
  assert.notEqual(done.code, 0);
  assert.match(done.err, /copy/);
  assert.deepEqual(snapshot(skills), before);
  assert.deepEqual(listing(skills), SKILLS);
});

// ------------------------------------------------------------- a skills folder that is the checkout's own

/** Run install.sh of a copy of the checkout with the given --skills folder, install first and then --uninstall; the copy's skills must not change. */
function refusesOwnSkills(t, skillsFolder) {
  const { kit, script } = makeKit(t);
  const home = tmp(t);
  const target = skillsFolder(kit);
  const before = snapshot(path.join(kit, 'skills'));
  const first = install(home, ['--prefix', home, '--skills', target], 'sh', { script });
  assert.notEqual(first.code, 0, `install must refuse --skills ${target}`);
  assert.match(first.err, /skills/);
  assert.deepEqual(snapshot(path.join(kit, 'skills')), before, 'install left the skills of the checkout alone');
  const second = install(home, ['--prefix', home, '--skills', target, '--uninstall'], 'sh', { script });
  assert.notEqual(second.code, 0, `--uninstall must refuse --skills ${target}`);
  assert.deepEqual(snapshot(path.join(kit, 'skills')), before, '--uninstall left the skills of the checkout alone');
}

test('install: --skills pointing at the checkout\'s own skills folder is refused, by install and by --uninstall', (t) => {
  refusesOwnSkills(t, (kit) => path.join(kit, 'skills'));
});

test('install: the same folder under another spelling is refused too', (t) => {
  refusesOwnSkills(t, (kit) => path.join(kit, 'skills', '..', 'skills'));
  refusesOwnSkills(t, (kit) => `${path.join(kit, 'skills')}/`);
});

test('install: a symbolic link to the checkout\'s skills folder is refused', (t) => {
  refusesOwnSkills(t, (kit) => {
    const link = path.join(path.dirname(kit), `${path.basename(kit)}-link`);
    fs.symlinkSync(path.join(kit, 'skills'), link);
    t.after(() => fs.rmSync(link, { force: true }));
    return link;
  });
});

test('install: a folder inside the checkout\'s skills folder is refused, and so is one that does not exist yet below a link to it', (t) => {
  refusesOwnSkills(t, (kit) => path.join(kit, 'skills', 'ci-fix'));
  refusesOwnSkills(t, (kit) => {
    const link = path.join(path.dirname(kit), `${path.basename(kit)}-link2`);
    fs.symlinkSync(path.join(kit, 'skills'), link);
    t.after(() => fs.rmSync(link, { force: true }));
    return path.join(link, 'new-folder');
  });
});

test('install: a skill that is a link to the checkout\'s copy of it is refused and the source stays', (t) => {
  const { kit, script } = makeKit(t);
  const home = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  fs.mkdirSync(skills);
  fs.symlinkSync(path.join(kit, 'skills', 'ci-fix'), path.join(skills, 'ci-fix'));
  const before = snapshot(path.join(kit, 'skills'));
  const done = install(home, ['--prefix', home, '--skills', skills], 'sh', { script });
  assert.notEqual(done.code, 0);
  assert.deepEqual(snapshot(path.join(kit, 'skills')), before);
  assert.deepEqual(listing(skills), ['ci-fix'], 'nothing else was installed');
  const gone = install(home, ['--prefix', home, '--skills', skills, '--uninstall'], 'sh', { script });
  assert.notEqual(gone.code, 0);
  assert.deepEqual(snapshot(path.join(kit, 'skills')), before);
  assert.ok(fs.lstatSync(path.join(skills, 'ci-fix')).isSymbolicLink());
});

// -------------------------------------------------------------------------------- bad input

test('install: a flag it does not know fails with 2 and changes nothing', (t) => {
  const prefix = tmp(t);
  const done = install(prefix, ['--prefix', prefix, '--frobnicate']);
  assert.equal(done.code, 2);
  assert.match(done.err, /--frobnicate/);
  assert.deepEqual(listing(prefix), []);
});

test('install: a word that is no flag fails with 2', (t) => {
  const prefix = tmp(t);
  const done = install(prefix, ['everything']);
  assert.equal(done.code, 2);
  assert.match(done.err, /everything/);
});

test('install: a flag that needs a folder and gets none fails with 2', (t) => {
  const prefix = tmp(t);
  for (const flag of ['--prefix', '--skills']) {
    const done = install(prefix, [flag]);
    assert.equal(done.code, 2, `${flag}: ${done.err}`);
    assert.match(done.err, new RegExp(flag));
  }
  assert.deepEqual(listing(prefix), []);
});

test('install: a flag that needs a folder and gets another flag fails with 2 and creates nothing', (t) => {
  const work = tmp(t);
  const home = tmp(t);
  for (const args of [['--prefix', '--uninstall'], ['--skills', '--prefix'], ['--prefix=--uninstall'], ['--skills=-x'], ['--prefix', '-h']]) {
    const done = install(home, args, 'sh', { cwd: work });
    assert.equal(done.code, 2, `${args.join(' ')}: ${done.err}`);
    assert.match(done.err, /needs a folder/);
  }
  assert.deepEqual(listing(work), [], 'no folder named like a flag was made');
  assert.deepEqual(listing(home), []);
});

test('install: --help prints the usage and exits 0', (t) => {
  const done = install(tmp(t), ['--help']);
  assert.equal(done.code, 0);
  assert.match(done.out, /--prefix/);
  assert.match(done.out, /--skills/);
  assert.match(done.out, /--uninstall/);
});

// ------------------------------------------------------------------------------ plain POSIX sh

test('install: the script asks for sh and uses nothing that only bash has', () => {
  const text = fs.readFileSync(INSTALL, 'utf8');
  assert.match(text, /^#!\/bin\/sh\n/);
  const code = text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
  for (const [pattern, what] of [
    [/\[\[/, '[[ ]]'],
    [/^\s*local\s/m, 'local'],
    [/^\s*function\s+\w+/m, 'the function keyword'],
    [/\$\(\(/, 'bash arithmetic'],
    [/^\s*source\s/m, 'source'],
    [/<<</, 'a here-string'],
    [/\$\{[A-Za-z_]+\/\//, 'pattern substitution'],
    [/=~/, '=~'],
    [/\bread\s+-[a-z]*a/, 'read -a'],
    [/<\(/, 'process substitution'],
  ]) {
    assert.ok(!pattern.test(code), `install.sh uses ${what}`);
  }
});

const dash = spawnSync('dash', ['-c', 'exit 0']);
test('install: it runs under dash, a plain POSIX shell', { skip: dash.status !== 0 && 'dash is not installed' }, (t) => {
  const prefix = tmp(t);
  const skills = path.join(tmp(t), 'skills');
  const done = install(prefix, ['--prefix', prefix, '--skills', skills], 'dash');
  assert.equal(done.code, 0, done.err);
  fs.accessSync(path.join(prefix, 'bin', 'cikit'), fs.constants.X_OK);
  assert.deepEqual(listing(skills), SKILLS);
  fs.writeFileSync(path.join(skills, 'ci-wait', 'my-notes.md'), 'mine\n');
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills], 'dash').code, 0);
  assert.equal(install(prefix, ['--prefix', prefix, '--skills', skills, '--uninstall'], 'dash').code, 0);
  assert.deepEqual(listing(skills), ['ci-wait']);
  assert.deepEqual(listing(path.join(skills, 'ci-wait')), ['my-notes.md']);
});
