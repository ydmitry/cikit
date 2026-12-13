// lib/checks.mjs readSnapshot: the shape check on what a provider's checks() answered, shared by `next` and `wait`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readSnapshot } from '../../lib/checks.mjs';

const build = { name: 'build', bucket: 'pass' };

test('readSnapshot: a snapshot made of checks gives its lists; a missing required list is an empty one', () => {
  assert.deepEqual(readSnapshot({ ok: true, all: [build], required: [build] }), { snapshot: { all: [build], required: [build] } });
  assert.deepEqual(readSnapshot({ ok: true, all: [] }), { snapshot: { all: [], required: [] } });
});

test('readSnapshot: an answer that says it failed is transient, with the provider\'s words on one line', () => {
  assert.deepEqual(readSnapshot({ ok: false, error: 'rate limit\nretry later' }), { message: 'cannot read checks: rate limit retry later', transient: true });
  assert.deepEqual(readSnapshot({ ok: false, error: { message: 'object with a message' } }), { message: 'cannot read checks: object with a message', transient: true });
  assert.deepEqual(readSnapshot({ ok: false }), { message: 'cannot read checks: the provider gave no answer', transient: true });
});

test('readSnapshot: no answer, or an answer with no ok: true, is a bug of the provider, not a transient failure', () => {
  for (const answer of [undefined, null, 'text', 7, {}, { ok: 'yes', all: [] }, []]) {
    const read = readSnapshot(answer);
    assert.equal(read.transient, false, JSON.stringify(answer));
    assert.match(read.message, /^cannot read checks: /, JSON.stringify(answer));
    assert.equal(read.snapshot, undefined);
  }
});

test('readSnapshot: a list that is not made of checks (null, a number, no name, a name that is no text) gives a message and no snapshot', () => {
  const bad = [[null], [7], [{ bucket: 'pass' }], [{ name: 5 }], [build, null], 'build', { name: 'build' }];
  const message = 'cannot read checks: the provider gave a list that is not made of checks (objects with a name)';
  for (const list of bad) {
    for (const answer of [{ ok: true, all: list, required: [] }, { ok: true, all: [build], required: list }]) {
      const read = readSnapshot(answer);
      assert.equal(read.snapshot, undefined, JSON.stringify(answer));
      assert.equal(read.transient, false);
      assert.equal(read.message, message, JSON.stringify(answer));
    }
  }
  for (const answer of [{ ok: true }, { ok: true, all: null, required: [] }]) {
    assert.equal(readSnapshot(answer).message, message, 'no list of all the checks');
  }
});
