// A cloud session that ends with its PR ready but unmerged (its merge refused, or it stopped blocked) is told to the
// session that started it, and a draft is never "waiting to merge" (2026-12-02: PTH #76 sat unmerged 28 min unheard,
// while the band said "to merge, local Claude's turn" for the drafts #78 and #59).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { trackEvents, READY_QUIET_MS } from '../lib/events.mjs';

const T0 = Date.parse('2026-12-02T08:00:00Z');
const MIN = 60_000;
const REPO = 'octo/demo';
const track = { id: 't', kind: 'branch', repo: REPO, branch: 'claude/x', createdMs: T0, active: true };
const pr = (over = {}) => ({
  number: 76, state: 'open', merged: false, draft: false, url: `https://github.com/${REPO}/pull/76`, headSha: 'aaaaaaaaaaaa',
  createdAt: new Date(T0 + 5 * MIN).toISOString(), updatedMs: T0 + 5 * MIN, mergeState: 'clean', ci: 'success', asks: [], ...over,
});
const snap = (p, tipMs = T0 + 5 * MIN) => ({ at: T0, prs: { 'claude/x': p }, branches: { 'claude/x': { exists: true, tipMs, sha: p.headSha } }, current: { t: true } });

// Each step: [pr, minutes after T0]; returns the event kinds and the view of each poll.
function run(steps) {
  let t = { ...track, memo: {} };
  return steps.map(([p, at, tipMs]) => {
    const r = trackEvents(t, null, snap(p, tipMs), T0 + at * MIN);
    t = { ...t, memo: r.memo };
    return { kinds: r.events.map((e) => e.kind), view: r.view, events: r.events };
  });
}

test('a ready PR untouched for READY_QUIET_MS is told once as urgent ready-to-merge, and the view turns ready', () => {
  assert.equal(READY_QUIET_MS, 10 * MIN);
  const got = run([[pr(), 6], [pr(), 14], [pr(), 16], [pr(), 30]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened'], [], ['ready-to-merge'], []]);
  assert.deepEqual(got.map((g) => g.view.ready), [false, false, true, true]);
  const e = got[2].events[0];
  assert.equal(e.urgent, true);
  assert.equal(e.pr, 76);
  assert.equal(e.merge_state, 'clean');
  assert.equal(e.quiet_min, 11);
  assert.match(e.note, /merge/);
  // Short enough for the band's narrowest detail column (16) to keep "ready".
  assert.equal(got[2].view.detail, 'PR #76 · ready to merge');
  assert.equal(got[0].view.draft, false);
  assert.deepEqual(got.map((g) => g.view.quiet), [false, false, false, false]);
});

test('a draft is never ready, and shows as a draft', () => {
  const got = run([[pr({ draft: true }), 6], [pr({ draft: true }), 60]]);
  // 1.13: a draft wakes nobody (pr-opened waits until it is marked ready).
  assert.deepEqual(got.map((g) => g.kinds), [[], []]);
  assert.equal(got[1].view.draft, true);
  assert.equal(got[1].view.ready, false);
  assert.match(got[1].view.detail, /draft/);
});

test('not mergeable now: conflicts, CI failing or running, merge state unknown or blocked, a question waiting', () => {
  for (const over of [{ mergeState: 'dirty' }, { ci: 'failure' }, { ci: 'pending' }, { mergeState: 'unknown' }, { mergeState: '' }, { mergeState: 'blocked' }, { asks: [{ commentId: 1, id: 'q', text: '?' }] }]) {
    const got = run([[pr(over), 6], [pr(over), 40]]);
    assert.ok(!got.flatMap((g) => g.kinds).includes('ready-to-merge'), JSON.stringify(over));
    assert.notEqual(got[1].view.ready, true, JSON.stringify(over));
  }
  // No CI at all on the repo counts as passed.
  assert.ok(run([[pr({ ci: '' }), 6], [pr({ ci: '' }), 20]])[1].kinds.includes('ready-to-merge'));
});

test('a session still pushing is not ready; a new head is told again once it stands still', () => {
  const b = { headSha: 'bbbbbbbbbbbb', updatedMs: T0 + 20 * MIN };
  const got = run([[pr(), 6], [pr(), 16], [pr(b), 21, T0 + 20 * MIN], [pr(b), 25, T0 + 20 * MIN], [pr(b), 31, T0 + 20 * MIN]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened'], ['ready-to-merge'], [], [], ['ready-to-merge']]);
  assert.deepEqual(got.map((g) => g.view.ready), [false, true, false, false, true]);
});

test('a ready PR that stops being mergeable is not ready in the view, and is not told again for the same head', () => {
  const got = run([[pr(), 6], [pr(), 16], [pr({ mergeState: 'dirty' }), 20], [pr(), 25], [pr(), 40]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened'], ['ready-to-merge'], ['conflict'], ['conflict-resolved'], []]);
  assert.deepEqual(got.map((g) => g.view.ready), [false, true, false, true, true]);
});

// Review 2026-12-02: CI passing does not move updated_at, so a long CI made the PR "ready" the moment it passed, while
// the session was about to merge it itself. The clock runs from the first poll that saw this head mergeable.
test('ready counts from when the PR became mergeable, not from the last push', () => {
  const got = run([[pr({ ci: 'pending' }), 3], [pr({ ci: 'pending' }), 12], [pr(), 16], [pr(), 24], [pr(), 27]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened'], [], [], [], ['ready-to-merge']]);
  // A merge state GitHub is still computing neither starts nor resets the clock.
  const u = run([[pr(), 6], [pr({ mergeState: 'unknown' }), 10], [pr(), 16]]);
  assert.deepEqual(u.map((g) => g.kinds), [['pr-opened'], [], ['ready-to-merge']]);
  // A merge state that blocks does reset it.
  const b = run([[pr(), 6], [pr({ mergeState: 'blocked' }), 10], [pr(), 16], [pr(), 26]]);
  assert.deepEqual(b.map((g) => g.kinds), [['pr-opened'], [], [], ['ready-to-merge']]);
});

test('an answer for an older head still waiting: not ready (the session waits on it)', () => {
  const stale = { staleAsks: [{ id: 'q1', commentId: 9, sha: 'x', author: 'kit', answeredHead: 'zzzzzzzzz', text: 'which?' }], headSeenMs: T0 + 5 * MIN };
  const got = run([[pr(stale), 6], [pr(stale), 20], [pr(stale), 40]]);
  assert.ok(got.flatMap((g) => g.kinds).includes('question_stale'));
  assert.ok(!got.flatMap((g) => g.kinds).includes('ready-to-merge'));
});

test('quiet: an open non-draft PR untouched READY_QUIET_MS that is not ready (a review blocks it) says so', () => {
  const got = run([[pr({ mergeState: 'blocked' }), 8], [pr({ mergeState: 'blocked' }), 40]]);
  assert.deepEqual(got.map((g) => [g.view.ready, g.view.quiet]), [[false, false], [false, true]]);
});

test('1.13: a draft PR wakes nobody; pr-opened comes when it is marked ready, or a draft merged as it is still reports merged', () => {
  const got = run([[pr({ draft: true, ci: '' }), 6], [pr({ draft: true }), 8], [pr({ draft: false, updatedMs: T0 + 9 * MIN }), 9]]);
  assert.deepEqual(got.map((g) => g.kinds), [[], [], ['pr-opened']]);
  assert.equal(got[0].view.draft, true);
  assert.equal(got[0].view.state, 'pr');
  const merged = run([[pr({ draft: true }), 6], [pr({ draft: true, state: 'closed', merged: true, mergedSha: 'bbbbbbbb' }), 9]]);
  assert.deepEqual(merged.map((g) => g.kinds), [[], ['pr-opened', 'merged']]);
});

test('1.13: a status line that needs someone (KẸT / BLOCKED) is told at once, urgently, once per wording (PTH #76, #78)', () => {
  const blocked = 'KẸT: merge refused by the permission check, local session merges';
  const got = run([[pr({ flag: '## Summary' }), 6], [pr({ flag: blocked, updatedMs: T0 + 7 * MIN }), 7], [pr({ flag: blocked, updatedMs: T0 + 7 * MIN }), 8], [pr({ flag: 'BLOCKED: CI secret missing', updatedMs: T0 + 9 * MIN }), 9]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened'], ['status-line'], [], ['status-line']]);
  assert.equal(got[1].events[0].urgent, true);
  assert.equal(got[1].events[0].untrusted_text, blocked);
  assert.equal('text' in got[1].events[0], false);
  // A first sight that already says KẸT is told too; an ordinary line is not.
  assert.deepEqual(run([[pr({ flag: 'KẸT: x' }), 6]])[0].kinds, ['pr-opened', 'status-line']);
  assert.deepEqual(run([[pr({ flag: 'Fixes the header' }), 6]])[0].kinds, ['pr-opened']);
});

test('1.13: a session that says DONE / XONG with its PR mergeable gets ready-to-merge without the quiet stretch, with its status', () => {
  const got = run([[pr({ flag: 'XONG: verified, merge was refused' }), 6], [pr({ flag: 'XONG: verified, merge was refused' }), 7]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened', 'ready-to-merge'], []]);
  const e = got[0].events[1];
  assert.equal(e.urgent, true);
  assert.equal(e.untrusted_status, 'XONG: verified, merge was refused');
  assert.match(e.note, /finished/);
  // Not mergeable (CI running): still nothing, whatever the status says.
  assert.deepEqual(run([[pr({ flag: 'DONE', ci: 'pending' }), 6], [pr({ flag: 'DONE', ci: 'pending' }), 30]]).flatMap((g) => g.kinds), ['pr-opened']);
});

test('1.13.1 review: a draft still records memo.pr (send/nudge find the session by it); an old memo is not told pr-opened again', () => {
  const got = run([[pr({ draft: true }), 6]]);
  let t = { ...track, memo: {} };
  const r = trackEvents(t, null, snap(pr({ draft: true })), T0 + 6 * MIN);
  assert.equal(r.memo.pr, 76);
  assert.equal(r.memo.prTold, null);
  assert.deepEqual(got[0].kinds, []);
  // A memo written by 1.12 (pr told, no prTold) hears nothing new.
  const legacy = trackEvents({ ...track, memo: { pr: 76 } }, null, snap(pr({ flag: 'x' })), T0 + 6 * MIN);
  assert.ok(!legacy.events.some((e) => e.kind === 'pr-opened'));
});

test('1.13.1 review: DONE needs a separator and must be first seen on the current head; NFD KẸT is urgent too', () => {
  // "Done-ish" is no status line.
  assert.deepEqual(run([[pr({ flag: 'Done-ish, still pushing' }), 6]])[0].kinds, ['pr-opened']);
  // A DONE seen on head a, then head b pushed: no shortcut for b (the usual 10 min wait applies).
  const got = run([[pr({ flag: 'DONE: x' }), 6], [pr({ flag: 'DONE: x', headSha: 'bbbbbbbbbbbb', updatedMs: T0 + 8 * MIN }), 8, T0 + 8 * MIN], [pr({ flag: 'DONE: x', headSha: 'bbbbbbbbbbbb', updatedMs: T0 + 8 * MIN }), 9, T0 + 8 * MIN]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened', 'ready-to-merge'], [], []]);
  assert.deepEqual(run([[pr({ flag: 'K\u0045\u0323\u0054: merge refused'.replace('E', 'E') }), 6]])[0].kinds.includes('status-line'), true);
});
