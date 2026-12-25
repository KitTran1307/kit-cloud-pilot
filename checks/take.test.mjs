// take --hold / --ack: events a plugin took are not lost when its session closes before handing them to Claude.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { takeOwn, ackHeld, untrack, HOLD_RETRY_MS } from '../hub/hub.mjs';
import { paths } from '../hub/lib/store.mjs';
import { tmpDir } from './helpers.mjs';

const hub = () => {
  const p = paths(tmpDir());
  fs.mkdirSync(p.queues, { recursive: true });
  fs.writeFileSync(p.tracked, '[]');
  return p;
};
const put = (p, sid, events) => fs.writeFileSync(path.join(p.queues, `${sid}.json`), JSON.stringify(events));
const merged = { kind: 'merged', urgent: true, trackId: 't1', at: 0 };

test('without --hold a take empties the queue as before and keeps no copy', () => {
  const p = hub();
  put(p, 's', [merged]);
  assert.equal(takeOwn(p, 's', { nowMs: 1000 }).events.length, 1);
  assert.equal(takeOwn(p, 's', { nowMs: 1000 + HOLD_RETRY_MS }), null);
});

test('a held take comes back after 2 min until it is acked', () => {
  const p = hub();
  put(p, 's', [merged]);
  assert.deepEqual(takeOwn(p, 's', { nowMs: 1000, hold: true }).events.map((e) => e.kind), ['merged']);
  assert.equal(takeOwn(p, 's', { nowMs: 2000, hold: true }), null, 'not again while the hand-over may still run');
  assert.deepEqual(takeOwn(p, 's', { nowMs: 1000 + HOLD_RETRY_MS, hold: true }).events.map((e) => e.kind), ['merged']);
  ackHeld(p, 's');
  assert.equal(takeOwn(p, 's', { nowMs: 10 * HOLD_RETRY_MS, hold: true }), null);
});

test('new events taken while an older take is held are held too', () => {
  const p = hub();
  put(p, 's', [merged]);
  takeOwn(p, 's', { nowMs: 1000, hold: true });
  put(p, 's', [{ kind: 'question', urgent: true, trackId: 't1', at: 1500 }]);
  assert.deepEqual(takeOwn(p, 's', { nowMs: 2000, hold: true }).events.map((e) => e.kind), ['question']);
  assert.deepEqual(takeOwn(p, 's', { nowMs: 2000 + HOLD_RETRY_MS, hold: true }).events.map((e) => e.kind), ['merged', 'question']);
});

test('untrack drops the unread news of that session, queued or held, and nothing else', () => {
  const p = hub();
  const track = (id) => ({ id, kind: 'branch', repo: 'a/b', branch: `claude/${id}`, createdMs: 0, active: true, owner: { sessionId: 's' } });
  fs.writeFileSync(p.tracked, JSON.stringify([track('t1'), track('t2')]));
  const left = (...at) => (takeOwn(p, ...at)?.events ?? []).map((e) => `${e.trackId} ${e.kind}`);
  put(p, 's', [merged, { ...merged, trackId: 't2' }]);
  put(p, 'gone', [merged, { kind: 'pr-opened', trackId: 't2', at: 0 }]);
  takeOwn(p, 's', { nowMs: 1000, hold: true });
  takeOwn(p, 'gone', { nowMs: 1000, hold: true });
  put(p, 's', [{ ...merged, kind: 'question' }, { ...merged, trackId: 't2', kind: 'question' }]);
  assert.equal(untrack(p, 't1'), true);
  assert.deepEqual(left('s', { nowMs: 1000 + HOLD_RETRY_MS, hold: true }), ['t2 merged', 't2 question']);
  assert.equal(fs.existsSync(path.join(p.queues, 'gone.held.json')), false, 'a held copy that needs nobody wakes nobody');
});
