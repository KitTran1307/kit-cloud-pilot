// A PR that was blocked becomes ready again, and a second branch pushed by a tracked cloud session: both reach the
// local session that started that cloud session (2026-12-01: two PRs sat unheard).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { trackEvents } from '../lib/events.mjs';
import { paths, readJson } from '../lib/store.mjs';
import { addTrack, discover, claimSiblings, siblingParent, takeOwn, enqueue, SIBLING_WINDOW_MS } from '../hub.mjs';

for (const k of Object.keys(process.env)) if (/^(KIT_HUB|CLOUD_PILOT)_/.test(k)) delete process.env[k];

const T0 = Date.parse('2026-12-01T08:00:00Z');
const MIN = 60_000;
const REPO = 'octo/demo';
const SID = 'session_01TestSiblingSession0';
const A = { sessionId: 'A', pid: 11, account: 'work', repoRoot: '/work/demo' };
const B = { sessionId: 'B', pid: 12, account: 'work', repoRoot: '/work/demo' };

function tmpHub() {
  const dir = mkdtempSync(join(tmpdir(), 'kit-hub-sibling-'));
  return { p: paths(dir), done: () => rmSync(dir, { recursive: true, force: true }) };
}

const pr = (over = {}) => ({ number: 57, state: 'open', merged: false, url: `https://github.com/${REPO}/pull/57`, headSha: 'aaaaaaaaaaaa', createdAt: new Date(T0 + 5 * MIN).toISOString(), updatedMs: T0 + 5 * MIN, ...over });
const snap = (p) => ({ at: T0, prs: { 'claude/x': p }, branches: { 'claude/x': { exists: true, tipMs: T0 + 5 * MIN, sha: p.headSha } }, current: { t: true } });
const track = { id: 't', kind: 'branch', repo: REPO, branch: 'claude/x', createdMs: T0, active: true };

function run(steps) {
  let t = { ...track, memo: {} };
  return steps.map((p, i) => {
    const r = trackEvents(t, null, snap(p), T0 + (10 + i) * MIN);
    t = { ...t, memo: r.memo };
    return r.events.map((e) => e.kind);
  });
}

test('a reported conflict that is gone is told once as conflict-resolved; one that comes back is new', () => {
  const got = run([pr({ mergeState: 'dirty' }), pr({ mergeState: 'unknown', headSha: 'bbbbbbbbbbbb' }), pr({ mergeState: 'clean', headSha: 'bbbbbbbbbbbb' }), pr({ mergeState: 'clean', headSha: 'bbbbbbbbbbbb' }), pr({ mergeState: 'dirty', headSha: 'bbbbbbbbbbbb' })]);
  assert.deepEqual(got, [['pr-opened', 'conflict'], [], ['conflict-resolved'], [], ['conflict']]);
});

test('conflict-resolved needs a known merge state, an open PR and a conflict reported before', () => {
  assert.deepEqual(run([pr({ mergeState: 'clean' }), pr({ mergeState: 'clean' })]), [['pr-opened'], []]);
  assert.deepEqual(run([pr({ mergeState: 'dirty' }), pr({ mergeState: '' }), pr({ mergeState: 'blocked' })]), [['pr-opened', 'conflict'], [], ['conflict-resolved']]);
});

test('a reported CI failure that passes later is told once as ci-fixed', () => {
  const got = run([pr({ ci: 'failure' }), pr({ ci: 'pending', headSha: 'bbbbbbbbbbbb' }), pr({ ci: 'success', headSha: 'bbbbbbbbbbbb' }), pr({ ci: 'success', headSha: 'bbbbbbbbbbbb' })]);
  assert.deepEqual(got, [['pr-opened', 'ci-failed'], [], ['ci-fixed'], []]);
  assert.deepEqual(run([pr({ ci: 'success' }), pr({ ci: 'success', headSha: 'cccccccccccc' })]), [['pr-opened'], []], 'no failure before: nothing');
});

function setup(p) {
  addTrack(p, { kind: 'repo', repo: REPO, discover: true }, B, T0 - 60 * MIN);
  return addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/api-server', url: `https://claude.ai/code/${SID}?from=cli`, title: 'trial mode' }, A, T0);
}
const nowWith = (branch, sessionId) => ({ refs: [{ branch }], prs: { [branch]: { number: 59, state: 'open', sessionId } } });

test('a watch-found branch whose PR links a tracked cloud session belongs to that track\'s owner', () => {
  const { p, done } = tmpHub();
  setup(p);
  const [id] = discover(p, REPO, readJson(p.tracked, []), { at: T0, refs: [] }, nowWith('claude/mobile-app', SID), T0 + 30 * MIN);
  const t = readJson(p.tracked, []).find((x) => x.id === id);
  assert.equal(t.owner.sessionId, 'A');
  assert.equal(t.discoveredBy, undefined);
  assert.match(t.url, new RegExp(SID));
  enqueue(p, 'A', [{ kind: 'pr-opened', trackId: id, urgent: false, at: T0 + 31 * MIN }]);
  assert.deepEqual(takeOwn(p, 'A', { nowMs: T0 + 33 * MIN }).events.map((e) => e.kind), ['pr-opened']);
  done();
});

test('no link, an unknown session id or a stale parent: the watcher keeps the branch as watch-found', () => {
  const { p, done } = tmpHub();
  setup(p);
  const prev = { at: T0, refs: [] };
  for (const [branch, sid] of [['claude/a', ''], ['claude/b', 'session_01UnknownUnknown'], ['claude/c', 'not a session']]) {
    const [id] = discover(p, REPO, readJson(p.tracked, []), prev, nowWith(branch, sid), T0 + 30 * MIN);
    const t = readJson(p.tracked, []).find((x) => x.id === id);
    assert.equal(t.owner.sessionId, 'B', branch);
    assert.ok(t.discoveredBy, branch);
  }
  const list = readJson(p.tracked, []).map((x) => (x.branch === 'claude/api-server' ? { ...x, active: false, endedMs: T0 } : x));
  assert.equal(siblingParent(list, REPO, SID, T0 + SIBLING_WINDOW_MS + MIN), null, 'ended more than a day ago');
  assert.equal(siblingParent(list, REPO, SID, T0 + 60 * MIN)?.owner.sessionId, 'A');
  assert.equal(siblingParent(list, 'other/repo', SID, T0 + 60 * MIN), null, 'another repository');
  done();
});

test('a watch-found branch claimed once its PR links the session, with the events already queued for the watcher', () => {
  const { p, done } = tmpHub();
  setup(p);
  const [id] = discover(p, REPO, readJson(p.tracked, []), { at: T0, refs: [] }, { refs: [{ branch: 'claude/late' }], prs: {} }, T0 + 20 * MIN);
  assert.equal(readJson(p.tracked, []).find((x) => x.id === id).owner.sessionId, 'B');
  enqueue(p, 'B', [{ kind: 'pr-opened', trackId: id, urgent: false, at: T0 + 21 * MIN }, { kind: 'merged', trackId: 'other', urgent: true, at: T0 + 21 * MIN }]);
  assert.equal(takeOwn(p, 'A', { nowMs: T0 + 25 * MIN }), null);
  assert.deepEqual(claimSiblings(p, REPO, { prs: { 'claude/late': { number: 60, state: 'open', sessionId: SID } } }, T0 + 24 * MIN), [id]);
  const t = readJson(p.tracked, []).find((x) => x.id === id);
  assert.equal(t.owner.sessionId, 'A');
  assert.equal(t.claimed, true);
  assert.deepEqual(takeOwn(p, 'A', { nowMs: T0 + 30 * MIN }).events.map((e) => e.kind), ['pr-opened']);
  assert.deepEqual(readJson(p.queues + '/B.json', []).map((e) => e.trackId), ['other'], 'the watcher keeps its other news');
  assert.deepEqual(claimSiblings(p, REPO, { prs: { 'claude/late': { number: 60, state: 'open', sessionId: SID } } }, T0 + 26 * MIN), [], 'once');
  done();
});
