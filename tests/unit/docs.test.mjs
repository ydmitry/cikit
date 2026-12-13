// What a person and an agent read: the five skills, the README, the provider guide and its runnable example,
// the example settings and the Claude Code example. The facts they state are checked against the code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULTS } from '../../lib/config.mjs';
import { digestFile } from '../../lib/digest.mjs';
import { HANDLERS } from '../../lib/hook.mjs';
import { loadProvider } from '../../lib/provider.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const SKILLS = ['ci-fix', 'ci-wait', 'pr-babysit', 'pr-sync', 'pr-threads'];

/** A temporary folder that goes away when the test ends. */
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cikit-docs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The leaf paths of the defaults as `a.b.c`; a list or null is a leaf. */
function leaves(value, prefix = '') {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).flatMap(([key, inner]) => leaves(inner, prefix ? `${prefix}.${key}` : key));
  }
  return [prefix];
}

// -------------------------------------------------------------------------------------- the skills

/** The frontmatter of a skill as {name, description}, or null when the file has none. */
function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split('\n')) {
    const pair = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (pair) fields[pair[1]] = pair[2].trim();
  }
  return fields;
}

test('skills: the five skills are there, each in a folder of its own name', () => {
  const found = fs.readdirSync(path.join(ROOT, 'skills')).sort();
  assert.deepEqual(found, SKILLS);
});

for (const skill of SKILLS) {
  test(`skills: ${skill} has a name and a description that says when to use it`, () => {
    const text = read('skills', skill, 'SKILL.md');
    const fields = frontmatter(text);
    assert.ok(fields, 'the file opens with a frontmatter block');
    assert.equal(fields.name, skill);
    assert.ok(fields.description && fields.description.length >= 40, 'a description of some length');
    assert.match(fields.description, /\bUse\b/, 'the description says when to use the skill');
    assert.ok(fields.description.length <= 400, 'the description stays short');
  });

  test(`skills: ${skill} names only cikit commands, so it fits any code host`, () => {
    const text = read('skills', skill, 'SKILL.md');
    assert.ok(!/\bgh\b/.test(text), 'no `gh` in a skill');
    assert.match(text, /`cikit /);
  });
}

// ---------------------------------------------------------------------- the runnable provider example

test('provider example: wrap-github.mjs loads with loadProvider and keeps the built-in members', async () => {
  const provider = await loadProvider({ provider: 'examples/providers/wrap-github.mjs' }, ROOT);
  const github = (await import('../../lib/providers/github.mjs')).default;
  assert.equal(typeof provider.id, 'string');
  assert.notEqual(provider.id, github.id);
  for (const member of ['change', 'checks', 'rerun', 'threads', 'reply', 'resolve', 'access', 'baseChecks', 'doctor']) {
    assert.equal(provider[member], github[member], `${member} is the built-in one`);
  }
  assert.deepEqual(provider.waitCommands, github.waitCommands);
  assert.notEqual(provider.failure, github.failure, 'failure is replaced');
});

test('provider example: failure of a check linked to ci.example.com reads that CI log', async (t) => {
  const provider = await loadProvider({ provider: 'examples/providers/wrap-github.mjs' }, ROOT);
  const github = (await import('../../lib/providers/github.mjs')).default;
  const dir = tmp(t);
  const asked = [];
  const modes = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    modes.push(init?.redirect);
    return new Response('step 1: ok\nERROR: expected 3 but got 2\nstep 2: ok\n', { status: 200 });
  };
  const realFailure = github.failure;
  github.failure = () => assert.fail('the built-in failure must not be asked about a ci.example.com check');
  t.after(() => {
    globalThis.fetch = realFetch;
    github.failure = realFailure;
  });

  const check = { name: 'integration', bucket: 'fail', link: 'https://ci.example.com/builds/42/' };
  const failure = await provider.failure(check, { cwd: ROOT, change: {}, dir, digest: digestFile });
  assert.deepEqual(asked.map((url) => new URL(url).origin), ['https://ci.example.com']);
  assert.deepEqual(modes, ['error'], 'a redirect is an error, so the link cannot send the fetch to another host');
  assert.equal(failure.name, 'integration');
  assert.equal(failure.link, check.link);
  assert.match(failure.signature, /^[0-9a-f]{10}$/);
  assert.ok(failure.logFile && failure.logFile.startsWith(dir), 'the log is written under the folder cikit gave');
  assert.match(fs.readFileSync(failure.logFile, 'utf8'), /expected 3 but got 2/);
  assert.ok(failure.excerpt.some((line) => /expected 3 but got 2/.test(line)), `the excerpt shows the error: ${failure.excerpt}`);
});

test('provider example: a ci.example.com log that cannot be read still gives a failure, with a note', async (t) => {
  const provider = await loadProvider({ provider: 'examples/providers/wrap-github.mjs' }, ROOT);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('connection refused');
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const check = { name: 'integration', bucket: 'fail', link: 'https://ci.example.com/builds/42/', description: 'build failed' };
  const failure = await provider.failure(check, { cwd: ROOT, change: {}, dir: tmp(t), digest: digestFile });
  assert.equal(failure.logFile, null);
  assert.match(failure.signature, /^[0-9a-f]{10}$/);
  assert.ok(failure.notes.some((note) => /connection refused/.test(note)), `a note says why: ${failure.notes}`);
});

test('provider example: any other check goes to the built-in failure, and no log is fetched', async (t) => {
  const provider = await loadProvider({ provider: 'examples/providers/wrap-github.mjs' }, ROOT);
  const github = (await import('../../lib/providers/github.mjs')).default;
  const realFetch = globalThis.fetch;
  const realFailure = github.failure;
  const seen = [];
  globalThis.fetch = async () => assert.fail('no log is fetched for a check of another CI');
  github.failure = (check, context) => {
    seen.push([check.name, context.dir]);
    return { stub: true };
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    github.failure = realFailure;
  });
  const dir = tmp(t);
  const links = [
    'https://github.example.com/acme/shop/actions/runs/1/job/2',
    'https://ci.example.com.evil.example.net/builds/1/',
    'https://ci.example.com@evil.example.net/builds/1/',
    'http://ci.example.com/builds/1/',
    'not a link',
    undefined,
  ];
  for (const link of links) {
    const answer = await provider.failure({ name: `check ${link}`, bucket: 'fail', link }, { cwd: ROOT, change: {}, dir, digest: digestFile });
    assert.deepEqual(answer, { stub: true }, `the built-in failure answers for ${link}`);
  }
  assert.equal(seen.length, links.length);
});

// --------------------------------------------------------------------------- the example settings

test('settings example: examples/cikitrc.example.json is valid JSON and holds every default', () => {
  const example = JSON.parse(read('examples', 'cikitrc.example.json'));
  assert.deepEqual(example, JSON.parse(JSON.stringify(DEFAULTS)));
});

// ------------------------------------------------------------------------ the Claude Code example

test('claude code example: the manifest and the hooks call the three hook commands', () => {
  const manifest = JSON.parse(read('examples', 'claude-code', '.claude-plugin', 'plugin.json'));
  assert.match(manifest.name, /^[a-z][a-z0-9-]*$/);
  assert.equal(typeof manifest.description, 'string');

  const { hooks } = JSON.parse(read('examples', 'claude-code', 'hooks', 'hooks.json'));
  const entries = Object.entries(hooks).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((hook) => ({ event, group, hook }))));
  const called = new Set();
  for (const { hook } of entries) {
    assert.equal(hook.type, 'command');
    const match = /^cikit hook (\w+)$/.exec(hook.command);
    assert.ok(match, `a hook runs "cikit hook <event>": ${hook.command}`);
    assert.ok(Object.hasOwn(HANDLERS, match[1]), `cikit knows the hook ${match[1]}`);
    called.add(match[1]);
    assert.ok(Number.isFinite(hook.timeout) && hook.timeout > 0, `${hook.command} has a timeout`);
  }
  assert.deepEqual([...called].sort(), Object.keys(HANDLERS).sort());

  const pre = entries.filter(({ hook }) => hook.command === 'cikit hook pretooluse');
  assert.deepEqual(pre.map(({ event }) => event), ['PreToolUse']);
  for (const tool of ['Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']) assert.match(pre[0].group.matcher, new RegExp(`\\b${tool}\\b`));

  const stop = entries.filter(({ hook }) => hook.command === 'cikit hook stop');
  assert.deepEqual(stop.map(({ event }) => event), ['Stop']);

  const watch = entries.filter(({ hook }) => hook.command === 'cikit hook autowatch');
  assert.ok(watch.length > 0);
  for (const { event, group, hook } of watch) {
    assert.equal(event, 'PostToolUse');
    assert.equal(group.matcher, 'Bash');
    assert.equal(hook.asyncRewake, true, 'autowatch runs in the background and wakes the agent when it exits with 2');
    assert.ok(hook.timeout >= 7200, 'the timeout is longer than the default wait of 120 minutes');
  }
});

// ---------------------------------------------------------------------------------------- the README

const README = () => read('README.md');

test('readme: it opens with two sentences on what cikit does', () => {
  const lines = README().split('\n');
  assert.equal(lines[0], '# cikit');
  const first = lines.slice(1).find((line) => line.trim() !== '');
  const sentences = first.split(/(?<=[.!?])\s+(?=[A-Z])/);
  assert.equal(sentences.length, 2, first);
});

test('readme: every setting of the defaults is named, with its environment variable where there is one', () => {
  const text = README();
  for (const key of leaves(DEFAULTS)) assert.ok(text.includes(`\`${key}\``), `the README names ${key}`);
});

test('readme: every environment variable the code reads is named', () => {
  const text = README();
  const names = new Set();
  for (const file of [...fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => path.join('lib', f)), path.join('lib', 'providers', 'github.mjs')]) {
    for (const [name] of read(file).matchAll(/\bCIKIT_[A-Z_]+\b|\bCLAUDE_CODE_DISABLE_BACKGROUND_TASKS\b/g)) names.add(name);
  }
  assert.ok(names.size >= 15);
  for (const name of names) assert.ok(text.includes(name), `the README names ${name}`);
});

test('readme: the decision table has a row for every decision of `cikit next`', () => {
  const source = read('lib', 'next.mjs');
  const block = /const DO = \{([\s\S]*?)\n\};/.exec(source)[1];
  const decisions = [...block.matchAll(/^ {2}([A-Z_]+): /gm)].map((match) => match[1]);
  assert.equal(decisions.length, 13);
  for (const name of decisions) assert.match(README(), new RegExp(`^\\| \`${name}\` \\|`, 'm'), `a table row for ${name}`);
});

test('readme: it quotes the exit codes of `cikit help` word for word', () => {
  const help = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cikit'), 'help'], { encoding: 'utf8' }).stdout;
  const lines = help.split('\n').map((line) => line.trim()).filter((line) => /^cikit (wait|next) --exit-code:/.test(line));
  assert.equal(lines.length, 2);
  for (const line of lines) assert.ok(README().includes(line), `the README quotes: ${line}`);
  const runner = help.split('\n').find((line) => line.startsWith('Runner mode:'));
  assert.ok(runner && README().includes('CI_VERDICT=RUNNER_WAITS'));
});

test('readme: it links the provider guide, the Claude Code example and the changelog', () => {
  const text = README();
  for (const target of ['docs/providers.md', 'examples/claude-code/README.md', 'CHANGELOG.md', 'examples/cikitrc.example.json']) {
    assert.ok(text.includes(`](${target})`), `a link to ${target}`);
  }
});

test('docs: every relative link in the Markdown files points at a file that exists', () => {
  const files = ['README.md', 'CHANGELOG.md', 'docs/providers.md', 'examples/claude-code/README.md', ...SKILLS.map((s) => `skills/${s}/SKILL.md`)];
  for (const file of files) {
    const dir = path.dirname(path.join(ROOT, file));
    for (const [, target] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
      const [local, fragment] = target.split('#');
      const linked = path.join(dir, local || path.basename(file));
      assert.ok(fs.existsSync(linked), `${file} links to ${target}, which does not exist`);
      if (fragment && linked.endsWith('.md')) {
        const slugs = [...fs.readFileSync(linked, 'utf8').matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^a-z0-9 _-]/g, '').trim().replace(/ /g, '-'));
        assert.ok(slugs.includes(fragment), `${file} links to ${target}, but ${local || file} has no such heading`);
      }
    }
  }
});

test('docs: the provider guide holds the interface table and the worked example', () => {
  const text = read('docs', 'providers.md');
  for (const member of ['id', 'detect', 'change', 'checks', 'failure', 'rerun', 'threads', 'reply', 'resolve', 'access', 'baseChecks', 'doctor', 'waitCommands']) {
    assert.match(text, new RegExp(`^\\|[^|]*\`${member}\\b`, 'm'), `a table row for ${member}`);
  }
  assert.ok(text.includes('examples/providers/wrap-github.mjs'));
  assert.ok(text.includes('CHANGES_REQUESTED'));
  assert.match(text, /comments\[0\]/);
});

test('docs: the example provider is the one the guide shows', () => {
  const guide = read('docs', 'providers.md');
  const example = read('examples', 'providers', 'wrap-github.mjs').trim();
  assert.ok(guide.includes(example), 'the guide shows examples/providers/wrap-github.mjs whole');
});

// ------------------------------------------------------------------ statements the review checked

test('docs: what they say about the installer, providers and thread counting matches the code', async (t) => {
  assert.ok(README().includes('.installed-by-cikit'), 'the README names the marker file of install.sh');
  assert.ok(read('install.sh').includes('MARKER=.installed-by-cikit'));

  // "A module without id, change or checks is refused": all three are named by the loader.
  const dir = tmp(t);
  fs.writeFileSync(path.join(dir, 'empty.mjs'), 'export default {};\n');
  await assert.rejects(loadProvider({ provider: path.join(dir, 'empty.mjs') }, dir), (e) => /id/.test(e.message) && /change/.test(e.message) && /checks/.test(e.message));
  assert.match(read('docs', 'providers.md'), /missing `id`, `change` or `checks`/);
  assert.match(README(), /without `id`, `change` or `checks`/);

  // A thread counts unless the provider says "read" or the login is ignored (lib/threads.mjs `counts`).
  assert.match(read('lib', 'threads.mjs'), /const counts = \(who\) => !who\.ignored && who\.access !== 'read';/);
  assert.ok(!/counts only when its first author can write/.test(read('CHANGELOG.md')));
  assert.match(read('CHANGELOG.md'), /unknown counts, with a note/);

  // The loop sets CIKIT_FIRST to 1 on every turn under --fresh (lib/loop.mjs).
  assert.match(read('lib', 'loop.mjs'), /const first = turn === 1 \|\| settings\.fresh;/);
  assert.match(README(), /`CIKIT_FIRST` \(`1` on the first turn and on every turn under `--fresh`/);

  // The environment switches of the hook accept 1, true, yes or on (lib/hook.mjs `isOn`).
  assert.match(read('lib', 'hook.mjs'), /\^\(\?:1\|true\|yes\|on\)\$\/i/);
  assert.match(README(), /`1`, `true`, `yes` or `on`/);
  assert.match(read('examples', 'claude-code', 'README.md'), /`1`, `true`, `yes` or `on`/);
});
