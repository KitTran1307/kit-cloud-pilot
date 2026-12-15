// Who hears a track's events: a session's own cloud work reaches only that session; only a repo watch passes on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { route } from '../hub/lib/route.mjs';
import { moveQueue } from '../hub/hub.mjs';
import { paths } from '../hub/lib/store.mjs';
import { tmpDir } from './helpers.mjs';

const REPO = 'acme/app';
const owner = { sessionId: 'starter', pid: 100, account: 'a1', repoRoot: 'D:/w/app' };
const branch = (over = {}) => ({ id: 't1', kind: 'branch', repo: REPO, branch: 'claude/x', owner, ...over });
// Another session open on the same repo and account whose repo watch is live (the kit-cloud band).
const other = { sessionId: 'other', pid: 200, waiterPid: 200, account: 'a1', repoRoot: 'D:/w/app', gh: REPO, since: 1, watcher: true };
const alive = (...pids) => (pid) => pids.includes(pid);

test('a branch a session started stays with that session while it runs', () => {
  const r = route(branch(), [other], alive(100, 200));
  assert.deepEqual([r.to, r.orphaned, r.newOwner], ['starter', false, null]);
});

test('its session ended: the events wait in its queue, no other session on the repo gets them', () => {
  const r = route(branch(), [other], alive(200));
  assert.deepEqual([r.to, r.orphaned, r.newOwner], ['starter', true, null]);
});

test('its session runs but reads nothing: still its own, the person is told', () => {
  const r = route(branch(), [other], alive(100, 200), { deaf: true });
  assert.deepEqual([r.to, r.orphaned, r.newOwner], ['starter', true, null]);
});

test('its process now runs another session (/clear): that new session is not woken', () => {
  const sessionOf = () => ({ sessionId: 'after-clear', cwd: 'D:/w/app' });
  const r = route(branch(), [other], alive(100, 200), { sessionOf });
  assert.deepEqual([r.to, r.orphaned], ['starter', true]);
});

test('a resumed session (same id, new pid, its waiter running) keeps its track', () => {
  const waiter = { sessionId: 'starter', pid: 300, waiterPid: 301, account: 'a1', gh: REPO };
  const r = route(branch(), [waiter, other], alive(300, 301, 200));
  assert.equal(r.to, 'starter');
  assert.equal(r.newOwner?.pid, 300);
});

test('a branch a watch found and nobody claimed, and the watch itself, pass to a live session on the repo', () => {
  for (const t of [branch({ discoveredBy: 'w1' }), { id: 'w1', kind: 'repo', repo: REPO, discover: true, owner }]) {
    const r = route(t, [other], alive(200));
    assert.deepEqual([r.to, r.orphaned], ['other', false]);
  }
  const claimed = route(branch({ discoveredBy: 'w1', claimed: true }), [other], alive(200));
  assert.deepEqual([claimed.to, claimed.orphaned], ['starter', true]);
});

test('handing one track over moves only that track\'s queued events', () => {
  const p = paths(tmpDir());
  fs.mkdirSync(p.queues, { recursive: true });
  const q = (sid) => path.join(p.queues, `${sid}.json`);
  fs.writeFileSync(q('old'), JSON.stringify([{ kind: 'merged', trackId: 'mine', at: 1 }, { kind: 'question', trackId: 'watch', at: 1 }]));
  assert.equal(moveQueue(p, 'old', 'heir', 5, 'watch'), 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(q('old'), 'utf8')).map((e) => e.trackId), ['mine']);
  const got = JSON.parse(fs.readFileSync(q('heir'), 'utf8'));
  assert.deepEqual(got.map((e) => [e.trackId, e.handed_over, e.at]), [['watch', true, 5]]);
  assert.equal(moveQueue(p, 'old', 'heir', 5), 0);
});
