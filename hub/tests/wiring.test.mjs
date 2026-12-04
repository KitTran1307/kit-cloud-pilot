import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { paths, readJson } from '../lib/store.mjs';
import { addTrack, pollOnce, takeReady } from '../hub.mjs';

for (const k of Object.keys(process.env)) if (/^(KIT_HUB|CLOUD_PILOT)_/.test(k)) delete process.env[k];

const T0 = Date.parse('2026-11-09T08:00:00Z');
const MIN = 60_000;
const NOW = T0 + 30 * MIN;
const REPO = 'octo/demo';
const SESSION = 'session_01AbCdEfGh12345678';
const SESSION_URL = `https://claude.ai/code/${SESSION}`;

function tmpHub() {
  const dir = mkdtempSync(join(tmpdir(), 'kit-hub-test-'));
  const p = paths(dir);
  return { p, done: () => rmSync(dir, { recursive: true, force: true }), hubLog: () => (existsSync(p.log) ? readFileSync(p.log, 'utf8') : '') };
}

function fakeApi(routes) {
  const calls = [];
  return {
    calls,
    get(path) {
      calls.push(path);
      for (const [prefix, value] of Object.entries(routes)) if (path.startsWith(prefix)) return typeof value === 'function' ? value(path) : value;
      return null;
    },
    del() {},
    flush() {},
  };
}

const rawPr = (number, ref, over = {}) => ({
  number, state: 'open', merged_at: null, merge_commit_sha: null, html_url: `https://github.com/${REPO}/pull/${number}`, title: 'Secret title',
  body: 'WORKING', user: { login: 'octo' }, head: { ref, sha: `abc${number}0000000000`, repo: { full_name: REPO } }, base: { ref: 'main' },
  created_at: '2026-11-09T08:10:00Z', updated_at: '2026-11-09T08:20:00Z', ...over,
});

const failingApi = (prOver = {}, extra = {}) => fakeApi({
  [`repos/${REPO}/pulls?`]: [rawPr(7, 'claude/hud', prOver)],
  [`repos/${REPO}/issues/7/comments`]: [],
  [`repos/${REPO}/commits/`]: { check_runs: [{ name: 'build', status: 'completed', conclusion: 'failure' }], statuses: [] },
  ...extra,
});
const conflictApi = (state) => fakeApi({
  [`repos/${REPO}/pulls?`]: [rawPr(7, 'claude/hud')],
  [`repos/${REPO}/pulls/7`]: { mergeable_state: state },
  [`repos/${REPO}/issues/7/comments`]: [],
  [`repos/${REPO}/commits/`]: { check_runs: [], statuses: [] },
});

const OWNER = { sessionId: 'S1', pid: 11, account: 'work', repoRoot: '/work/demo' };
const alive = (pid) => pid === 11;
const kinds = (q, k) => q.filter((e) => e.kind === k);
const run = (p, api, nowMs, extra = {}) => pollOnce(p, { api, nowMs, aliveFn: alive, notify() {}, cleanup: true, ...extra });
const drain = (p, at) => takeReady(p, 'S1', { nowMs: at });

test('branch track, failing CI: autofix called once per head, result rides on the event', () => {
  const { p, done } = tmpHub();
  addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
  const calls = [];
  const autofix = (...args) => { calls.push(args); return { sent: true, reason: 'fake' }; };
  const api = failingApi({ body: `Work done\n\n${SESSION_URL}` });
  run(p, api, NOW, { autofix, alert() {} });
  run(p, api, NOW + 5 * MIN, { autofix, alert() {} });
  run(p, api, NOW + 10 * MIN, { autofix, alert() {} });
  assert.equal(calls.length, 1, 'once per head');
  const [track, event, pr, opts] = calls[0];
  assert.equal(track.kind, 'branch');
  assert.equal(track.branch, 'claude/hud');
  assert.equal(event.kind, 'ci-failed');
  assert.equal(pr.sessionId, SESSION);
  assert.equal(typeof opts.log, 'function');
  assert.ok(opts.env);
  // 1.15.0: a failure the hub sent back to the cloud session needs nobody here: it waits in the queue.
  assert.equal(drain(p, NOW + 20 * MIN), null);
  const q = readJson(`${p.queues}/S1.json`, []);
  const ev = kinds(q, 'ci-failed');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].autofix.sent, true);
  assert.equal(ev[0].autofix.reason, 'fake');
  done();
});

test('branch track, conflict: one event with autofix across two polls; clean gives none', () => {
  const { p, done } = tmpHub();
  addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
  const calls = [];
  const autofix = (t, e) => { calls.push(e.kind); return { sent: true, reason: 'fake' }; };
  const api = conflictApi('dirty');
  run(p, api, NOW, { autofix, alert() {} });
  run(p, api, NOW + 5 * MIN, { autofix, alert() {} });
  assert.deepEqual(calls, ['conflict']);
  assert.equal(drain(p, NOW + 20 * MIN), null, '1.15.0: a conflict sent back to the cloud session waits in the queue');
  const c = kinds(readJson(`${p.queues}/S1.json`, []), 'conflict');
  assert.equal(c.length, 1);
  assert.deepEqual(c[0].autofix, { sent: true, reason: 'fake' });
  done();

  const h = tmpHub();
  addTrack(h.p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
  const calls2 = [];
  const clean = conflictApi('clean');
  run(h.p, clean, NOW, { autofix: (t, e) => { calls2.push(e.kind); return { sent: true }; }, alert() {} });
  assert.equal(calls2.includes('conflict'), false);
  assert.equal(kinds(drain(h.p, NOW + 20 * MIN) ?? [], 'conflict').length, 0);
  h.done();
});

test('whole-repo track: autofix is not called for a failing CI PR', () => {
  const { p, done } = tmpHub();
  addTrack(p, { kind: 'repo', repo: REPO }, OWNER, T0);
  let called = 0;
  const api = failingApi();
  run(p, api, NOW, { autofix: () => { called++; return { sent: true }; }, alert() {} });
  run(p, api, NOW + 5 * MIN, { autofix: () => { called++; return { sent: true }; }, alert() {} });
  assert.equal(called, 0);
  assert.ok(kinds(drain(p, NOW + 20 * MIN), 'ci-failed').every((e) => !('autofix' in e)));
  done();
});

test('alert: called with delivered events per delivering poll, not when nothing is delivered', () => {
  const { p, done } = tmpHub();
  addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
  const batches = [];
  const alert = (events, opts) => { batches.push({ events, opts }); };
  const api = failingApi();
  run(p, api, NOW, { autofix: () => ({ sent: false, reason: 'x' }), alert });
  assert.equal(batches.length, 1);
  assert.ok(batches[0].events.some((e) => e.kind === 'ci-failed'));
  assert.equal(typeof batches[0].opts.log, 'function');
  assert.ok(batches[0].opts.env);
  run(p, api, NOW + 5 * MIN, { autofix: () => ({ sent: false, reason: 'x' }), alert });
  assert.equal(batches.length, 1, 'quiet poll: no alert call');

  // a new head delivers again
  const api2 = fakeApi({
    [`repos/${REPO}/pulls?`]: [rawPr(7, 'claude/hud', { head: { ref: 'claude/hud', sha: 'def70000000000', repo: { full_name: REPO } } })],
    [`repos/${REPO}/issues/7/comments`]: [],
    [`repos/${REPO}/commits/`]: { check_runs: [{ name: 'build', status: 'completed', conclusion: 'failure' }], statuses: [] },
  });
  run(p, api2, NOW + 10 * MIN, { autofix: () => ({ sent: false, reason: 'x' }), alert });
  assert.equal(batches.length, 2);
  assert.ok(batches[1].events.some((e) => e.kind === 'ci-failed'));
  done();
});

test('a throwing alert never stops delivery and is logged', () => {
  {
    const { p, done, hubLog } = tmpHub();
    addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
    run(p, failingApi(), NOW, { autofix: () => ({ sent: false, reason: 'x' }), alert() { throw new Error('alert boom'); } });
    assert.equal(kinds(drain(p, NOW + 20 * MIN), 'ci-failed').length, 1);
    assert.match(hubLog(), /alert failed: alert boom/);
    done();
  }
});

test('a throwing autofix never stops delivery and is logged', () => {
  {
    const { p, done, hubLog } = tmpHub();
    addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
    let alerted = 0;
    run(p, failingApi(), NOW, { autofix() { throw new Error('autofix boom'); }, alert() { alerted++; } });
    const q = drain(p, NOW + 20 * MIN);
    assert.equal(kinds(q, 'ci-failed').length, 1, 'event still queued');
    assert.match(hubLog(), /autofix boom/);
    done();
  }
});

test('real startAutofix through pollOnce: off, and no session link', () => {
  {
    const { p, done } = tmpHub();
    addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
    run(p, failingApi(), NOW, { env: { CLOUD_PILOT_AUTOFIX: '0' }, alert() {} });
    const ev = kinds(drain(p, NOW + 20 * MIN), 'ci-failed');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].autofix.sent, false);
    assert.match(ev[0].autofix.reason, /off/);
    done();
  }
  {
    const { p, done } = tmpHub();
    addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud' }, OWNER, T0);
    run(p, failingApi(), NOW, { env: { CLOUD_PILOT_AUTOFIX: '1' }, alert() {} });
    const ev = kinds(drain(p, NOW + 20 * MIN), 'ci-failed');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].autofix.sent, false);
    assert.match(ev[0].autofix.reason, /no session link/);
    done();
  }
});

test('1.15.0: a conflict the hub sent back to the cloud session toasts and alerts nobody, even with its owner gone; one it could not send does', () => {
  for (const sent of [true, false]) {
    const { p, done } = tmpHub();
    addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
    const toasts = [];
    const alerts = [];
    run(p, conflictApi('dirty'), NOW, { aliveFn: () => false, notify: (a, b) => toasts.push(b), alert: (events) => alerts.push(...events.map((e) => e.kind)), autofix: () => ({ sent, reason: 'fake' }) });
    assert.equal(toasts.length, sent ? 0 : 1, `sent=${sent}`);
    assert.deepEqual(alerts, sent ? [] : ['conflict'], `sent=${sent}`);
    done();
  }
});

// ---- review 2026-12-04: a sent-back conflict or failed CI that is still there 30 min later is told after all ------------

// A PR whose head, merge state and CI the test moves.
function movingApi(state) {
  return fakeApi({
    [`repos/${REPO}/pulls?`]: () => [rawPr(7, 'claude/hud', { head: { ref: 'claude/hud', sha: state.head, repo: { full_name: REPO } } })],
    [`repos/${REPO}/pulls/7`]: () => ({ mergeable_state: state.merge }),
    [`repos/${REPO}/issues/7/comments`]: [],
    [`repos/${REPO}/commits/`]: () => ({ check_runs: [{ name: 'build', status: 'completed', conclusion: state.ci }], statuses: [] }),
  });
}
const queued = (p) => readJson(`${p.queues}/S1.json`, []);
const sentBack = () => ({ sent: true, reason: 'fake' });

test('a sent-back conflict or failed CI still the same on the same head 30 min later: one urgent event that wakes, never twice', () => {
  for (const [kind, state] of [['conflict', { head: 'abc7000000000', merge: 'dirty', ci: 'success' }], ['ci-failed', { head: 'abc7000000000', merge: 'clean', ci: 'failure' }]]) {
    const { p, done } = tmpHub();
    addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
    let calls = 0;
    const api = movingApi(state);
    const at = (ms) => run(p, api, ms, { autofix: () => { calls += 1; return sentBack(); }, alert() {} });
    at(NOW);
    assert.equal(drain(p, NOW + MIN), null, `${kind}: sent back, nothing to wake for yet`);
    at(NOW + 29 * MIN);
    assert.equal(drain(p, NOW + 29 * MIN), null, `${kind}: not before 30 min`);
    at(NOW + 31 * MIN);
    const got = drain(p, NOW + 31 * MIN);
    const follow = got.filter((e) => e.kind === kind);
    assert.equal(follow.length, 2, `${kind}: the first (sent back) rides along with the follow-up`);
    assert.deepEqual(follow[1].autofix, { sent: false, reason: 'still the same 30 min after the notice' });
    assert.equal(follow[1].urgent, true);
    assert.equal(follow[1].head, 'abc700000');
    assert.equal(calls, 1, `${kind}: the follow-up is not sent back to the cloud session again`);
    at(NOW + 70 * MIN);
    at(NOW + 120 * MIN);
    assert.equal((drain(p, NOW + 121 * MIN) ?? []).filter((e) => e.kind === kind).length, 0, `${kind}: never twice for the same head`);
    done();
  }
});

test('a sent-back conflict or failed CI fixed, or a new head pushed, within 30 min: no follow-up', () => {
  const cases = [
    ['conflict fixed', 'conflict', { head: 'abc7000000000', merge: 'dirty', ci: 'success' }, (s) => { s.merge = 'clean'; }],
    ['conflict, new head', 'conflict', { head: 'abc7000000000', merge: 'dirty', ci: 'success' }, (s) => { s.head = 'def8000000000'; s.merge = 'clean'; }],
    ['CI fixed', 'ci-failed', { head: 'abc7000000000', merge: 'clean', ci: 'failure' }, (s) => { s.ci = 'success'; }],
    ['CI, new head', 'ci-failed', { head: 'abc7000000000', merge: 'clean', ci: 'failure' }, (s) => { s.head = 'def8000000000'; s.ci = 'success'; }],
  ];
  for (const [why, kind, state, change] of cases) {
    const { p, done } = tmpHub();
    addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', url: SESSION_URL }, OWNER, T0);
    const api = movingApi(state);
    const at = (ms) => run(p, api, ms, { autofix: sentBack, alert() {} });
    at(NOW);
    change(state);
    at(NOW + 10 * MIN);
    at(NOW + 31 * MIN);
    at(NOW + 61 * MIN);
    const all = [...queued(p), ...(drain(p, NOW + 62 * MIN) ?? [])];
    assert.ok(!all.some((e) => e.kind === kind && e.autofix?.sent === false), `${why}: ${JSON.stringify(all.map((e) => [e.kind, e.autofix]))}`);
    done();
  }
});
