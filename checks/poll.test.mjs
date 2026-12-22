// GitHub reads: failed gh runs, one retry on a 5xx, compare bodies in the ETag cache; when "stalled" is told, and what a row says of a silent session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeApi } from '../hub/lib/gh.mjs';
import { trackEvents, span, QUIET_MS, SILENT_MS } from '../hub/lib/events.mjs';
import { tmpDir } from './helpers.mjs';

const file = () => path.join(tmpDir(), 'etags.json');
const ok = (body, etag = '"e1"') => ({ out: `HTTP/2.0 200 OK\netag: ${etag}\n\n${JSON.stringify(body)}` });
const http = (code) => ({ out: `HTTP/2.0 ${code} X\n\n{}`, err: `gh: HTTP ${code}` });
const seq = (...answers) => { const calls = []; return { calls, run: (args) => { calls.push(args); return answers[Math.min(calls.length, answers.length) - 1]; } }; };
const mk = (run, extra = {}) => makeApi(file(), { run, save: false, sleep: () => {}, ...extra });

test('a gh run that timed out never counts as an answer, even with a cut-off body', async () => {
  const s = seq({ out: 'HTTP/2.0 200 OK\netag: "x"\n\n{"a":"unterminated', err: 'timed out', broken: true });
  await assert.rejects(mk(s.run).get('repos/a/b/pulls'), /failed/);
  const s2 = seq({ out: 'HTTP/2.0 200 OK\n\n[1,', err: 'maxBuffer' });
  await assert.rejects(mk(s2.run).get('repos/a/b/pulls'), /failed/);
});

test('a 502 then a 200: one retry, answered', async () => {
  const slept = [];
  const s = seq(http(502), ok([1]));
  assert.deepEqual(await mk(s.run, { sleep: (ms) => slept.push(ms) }).get('repos/a/b/pulls'), [1]);
  assert.equal(s.calls.length, 2);
  assert.deepEqual(slept, [2000]);
});

test('error connecting is retried once, then thrown', async () => {
  const s = seq({ out: '', err: 'error connecting to api.github.com' });
  await assert.rejects(mk(s.run).get('repos/a/b/pulls'), /error connecting/);
  assert.equal(s.calls.length, 2);
});

test('503 twice throws after exactly two calls; a 404 is not retried', async () => {
  const s = seq(http(503));
  await assert.rejects(mk(s.run).get('repos/a/b/pulls'), /503/);
  assert.equal(s.calls.length, 2);
  const n = seq(http(404));
  assert.equal(await mk(n.run).get('repos/a/b/pulls'), null);
  assert.equal(n.calls.length, 1);
});

test('a compare answer is cut to the fields read, also from the cache on a 304', async () => {
  const big = { status: 'ahead', ahead_by: 2, behind_by: 0, files: Array.from({ length: 300 }, (_, i) => ({ filename: 'f' + i, patch: 'x'.repeat(600) })) };
  const s = seq(ok(big), { out: 'HTTP/2.0 304 Not Modified\n\n', err: 'HTTP 304' });
  const api = mk(s.run);
  const p = 'repos/a/b/compare/main...abc?per_page=1';
  assert.deepEqual(await api.get(p), { status: 'ahead', ahead_by: 2, behind_by: 0 });
  assert.deepEqual(await api.get(p), { status: 'ahead', ahead_by: 2, behind_by: 0 });
  assert.equal(api.stats.notModified, 1);
});

test('other calls keep their whole body', async () => {
  const body = { status: 'x', files: [1] };
  assert.deepEqual(await mk(seq(ok(body)).run).get('repos/a/b/pulls/1'), body);
});

const T0 = Date.parse('2026-11-05T10:00:00Z');
const track = (memo = {}, over = {}) => ({ id: 't', kind: 'branch', repo: 'a/b', branch: 'claude/x', createdMs: T0, url: 'u', memo, ...over });
const HEAD = 'c'.repeat(40);
const pr = (over = {}) => ({ number: 5, state: 'open', draft: false, url: 'p', headSha: HEAD, updatedMs: T0, createdAt: new Date(T0).toISOString(), ci: 'pending', mergeState: 'blocked', asks: [], ...over });
const snap = (p) => ({ prs: p ? { 'claude/x': p } : {}, branches: { 'claude/x': { exists: true, sha: HEAD, tipMs: T0 } }, current: { t: Boolean(p) } });
const kinds = (t, p) => trackEvents(t, null, snap(p), T0 + QUIET_MS + 60_000).events.map((e) => e.kind);

test('a quiet working session still gets stalled', () => {
  assert.ok(kinds(track(), pr()).includes('stalled'));
});

test('no stalled after no-push, or after ready-to-merge for this head', () => {
  assert.ok(!kinds(track({ noPush: true, sawBranch: true }), null).includes('stalled'));
  assert.ok(!kinds(track({ ready: HEAD }), pr()).includes('stalled'));
  assert.ok(kinds(track({ ready: 'd'.repeat(40) }), pr()).includes('stalled'));
});

test('no stalled while a question waits', () => {
  assert.ok(!kinds(track(), pr({ asks: [{ id: 'q', commentId: 1, sha: 's', author: 'x', createdMs: T0, text: 'q?' }] })).includes('stalled'));
});

test('a session silent for 30 min says so, with a draft PR too; one that is ready, asked something or runs its checks does not', () => {
  const view = (p, idle, memo = {}) => { const v = trackEvents(track(memo), null, snap(p), T0 + idle).view; return [v.state, v.detail]; };
  const long = 140 * 60_000;
  const draft = pr({ draft: true, ci: 'success' });
  assert.deepEqual(view(draft, long), ['silent', 'PR #5 · silent 2 h 20 min · draft · CI passed']);
  assert.deepEqual(view(draft, SILENT_MS - 60_000), ['pr', 'PR #5 · draft · CI passed']);
  assert.equal(trackEvents(track(), null, snap(draft), T0 + SILENT_MS - 60_000).view.quiet, false, 'a draft is at work until then');
  assert.deepEqual(view(pr({ ci: 'success' }), long), ['silent', 'PR #5 · silent 2 h 20 min · CI passed']);
  assert.deepEqual(view(pr({ ci: 'failure', draft: true }), long), ['pr', 'PR #5 · CI failed · silent 2 h 20 min · draft']);
  assert.deepEqual(view(pr(), 45 * 60_000), ['pr', 'PR #5 · CI running']);
  assert.deepEqual(view(pr(), long), ['silent', 'PR #5 · silent 2 h 20 min · CI running']);
  assert.deepEqual(view(null, long), ['silent', 'silent 2 h 20 min']);
  const done = pr({ ci: 'success', mergeState: 'clean' });
  assert.deepEqual(view(done, long), ['pr', 'PR #5 · CI passed'], 'mergeable since this look: told as ready within 10 min');
  const memo = { ready: HEAD, mergeableSince: { head: HEAD, ms: T0 } };
  for (const mergeState of ['clean', 'unknown', '']) assert.deepEqual(view({ ...done, mergeState }, long, memo), ['pr', 'PR #5 · ready to merge'], mergeState);
  assert.equal(view(pr({ asks: [{ id: 'q', commentId: 1, sha: 's', author: 'x', createdMs: T0, text: 'q?' }] }), long)[0], 'question');
});

test('a time span in words', () => {
  assert.deepEqual([31, 60, 140, 1440, 4567].map((m) => span(m * 60_000)), ['31 min', '1 h', '2 h 20 min', '1 d', '3 d 4 h']);
});
