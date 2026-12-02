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
  const got = run([[pr(), 6], [pr(), 14], [pr(), 15], [pr(), 30]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened'], [], ['ready-to-merge'], []]);
  assert.deepEqual(got.map((g) => g.view.ready), [false, false, true, true]);
  const e = got[2].events[0];
  assert.equal(e.urgent, true);
  assert.equal(e.pr, 76);
  assert.equal(e.merge_state, 'clean');
  assert.equal(e.quiet_min, 10);
  assert.match(e.note, /merge/);
  assert.match(got[2].view.detail, /ready to merge/);
  assert.equal(got[0].view.draft, false);
});

test('a draft is never ready, and shows as a draft', () => {
  const got = run([[pr({ draft: true }), 6], [pr({ draft: true }), 60]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened'], []]);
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
  const got = run([[pr(), 16], [pr({ mergeState: 'dirty' }), 20], [pr(), 25]]);
  assert.deepEqual(got.map((g) => g.kinds), [['pr-opened', 'ready-to-merge'], ['conflict'], ['conflict-resolved']]);
  assert.deepEqual(got.map((g) => g.view.ready), [true, false, true]);
});
