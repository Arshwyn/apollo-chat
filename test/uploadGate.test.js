import test from 'node:test';
import assert from 'node:assert/strict';
import { createUploadGate } from '../src/uploadGate.js';

const tick = () => new Promise((r) => setImmediate(r));
function track(acquire, user, signal) {
  const state = { release: undefined };
  acquire(user, signal).then((r) => (state.release = r));
  return state;
}

test('three run overall, two per user, and a waiting user is passed by another one', async () => {
  const acquire = createUploadGate();
  const alice = [1, 2, 3, 4].map(() => track(acquire, 'alice'));
  await tick();
  assert.deepEqual(
    alice.map((s) => !!s.release),
    [true, true, false, false],
  );
  const bob = [track(acquire, 'bob'), track(acquire, 'bob')];
  await tick();
  assert.deepEqual(
    bob.map((s) => !!s.release),
    [true, false],
  );
  alice[0].release();
  alice[0].release(); // a second call frees nothing
  await tick();
  assert.deepEqual(
    [...alice, ...bob].map((s) => !!s.release),
    [true, true, true, false, true, false],
  );
});

test('a waiter that goes away leaves the queue without taking a slot', async () => {
  const acquire = createUploadGate({ total: 1, perUser: 1 });
  const first = track(acquire, 'alice');
  const gone = new AbortController();
  const second = track(acquire, 'alice', gone.signal);
  const third = track(acquire, 'alice');
  await tick();
  gone.abort();
  await tick();
  assert.equal(second.release, null);
  first.release();
  await tick();
  assert.equal(typeof third.release, 'function');
});
