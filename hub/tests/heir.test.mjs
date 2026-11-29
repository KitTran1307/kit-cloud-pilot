// 2026-11-29: a cloud PR waited two days. Its local session had ended; the one open on the repository ran under
// another account and had changed session id in the same process (/clear), and no new event came to trigger a
// handover. These tests pin each piece of the fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { route, ownerAlive, watchersOf, inside } from '../lib/route.mjs';
import { sessionOfPid } from '../lib/sessions.mjs';
import { paths, readJson, writeJson, withLock } from '../lib/store.mjs';
import { addTrack, pollOnce, enqueue, takeOwn, ownerDeaf, DEAF_MS } from '../hub.mjs';

for (const k of Object.keys(process.env)) if (/^(KIT_HUB|CLOUD_PILOT)_/.test(k)) delete process.env[k];

const T0 = Date.parse('2026-11-29T08:00:00Z');
const MIN = 60_000;
const REPO = 'octo/demo';
const ROOT = 'D:/Work/demo';

function tmpHub() {
  const dir = mkdtempSync(join(tmpdir(), 'kit-hub-heir-'));
  return { p: paths(dir), dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const alive = (...pids) => (pid) => pids.includes(pid);
const none = () => null;
// GitHub with one open PR on claude/hud that never changes: after the first poll, no news.
const quietApi = () => ({
  get(path) {
    if (/^repos\/[^/]+\/[^/]+$/.test(path)) return { default_branch: 'main' };
    if (path.startsWith(`repos/${REPO}/pulls?`)) return [{ number: 7, state: 'open', merged_at: null, html_url: 'u', title: 'Fix', body: 'WORKING', user: { login: 'octo' },
      head: { ref: 'claude/hud', sha: 'abc', repo: { owner: { login: 'octo' }, full_name: REPO } }, base: { ref: 'main' }, created_at: '2026-11-29T07:00:00Z', updated_at: '2026-11-29T07:10:00Z' }];
    if (path.startsWith(`repos/${REPO}/commits/`)) return { check_runs: [], statuses: [] };
    if (path.startsWith(`repos/${REPO}/issues/`)) return [];
    return null;
  },
  del() {}, flush() {},
});

test('route: a branch track with no session of its account goes to another account, keeping its account and config for messages', () => {
  const t = { kind: 'branch', repo: REPO, owner: { sessionId: 'GONE', pid: 1, account: 'acc2', configDir: 'C:/u/.claude-acc2', repoRoot: ROOT } };
  const w = { sessionId: 'W', pid: 7, waiterPid: 7, account: 'acc4', configDir: 'C:/u/.claude-acc4', gh: REPO, repoRoot: ROOT, watcher: true };
  const r = route(t, [w], alive(7));
  assert.deepEqual(r, { to: 'W', newOwner: { sessionId: 'W', pid: 7, account: 'acc2', repoRoot: ROOT, configDir: 'C:/u/.claude-acc2', listenerConfigDir: 'C:/u/.claude-acc4' }, orphaned: false });
  // A same-account session still wins, and a running wait wins over a watcher.
  const same = { ...w, sessionId: 'S', account: 'acc2', configDir: 'C:/u/.claude-acc2' };
  assert.equal(route(t, [w, same], alive(7)).to, 'S');
  const waiter = { ...same, sessionId: 'R', watcher: undefined, since: 0 };
  assert.equal(route(t, [{ ...same, since: 99 }, waiter], alive(7)).to, 'R');
  // Another repository never hears it.
  assert.equal(route(t, [{ ...w, gh: 'octo/other' }], alive(7)).orphaned, true);
});

test('ownerAlive: the same process now running another session in the repository hands the track to it', () => {
  const t = { kind: 'branch', repo: REPO, owner: { sessionId: 'OLD', pid: 5, account: 'acc4', repoRoot: ROOT } };
  const now = (sessionId, cwd) => (pid) => (pid === 5 ? { sessionId, cwd } : null);
  assert.equal(ownerAlive(t, [], alive(5), now('NEW', 'D:\\Work\\demo')).sessionId, 'NEW');
  assert.equal(ownerAlive(t, [], alive(5), now('NEW', 'd:/work/demo/website')).sessionId, 'NEW', 'a folder inside, any case');
  assert.equal(ownerAlive(t, [], alive(5), now('NEW', 'D:/Work/other')).sessionId, 'OLD', 'elsewhere: unsure, kept');
  assert.equal(ownerAlive(t, [], alive(5), none).sessionId, 'OLD', 'unknown: the pid counts');
  assert.equal(ownerAlive(t, [], alive(), now('NEW', ROOT)), null, 'dead pid');
  const r = route(t, [], alive(5), { sessionOf: now('NEW', ROOT) });
  assert.equal(r.to, 'NEW');
  assert.equal(r.newOwner.sessionId, 'NEW');
  assert.equal(inside('D:/Work/demo2', ROOT), false);
});

test('review 2026-11-29: a deaf old session is still followed to the new session of its process; the heir config is where its pid is looked up', () => {
  const t = { kind: 'branch', repo: REPO, owner: { sessionId: 'OLD', pid: 5, account: 'acc2', configDir: 'C:/u/.claude-acc2', listenerConfigDir: 'C:/u/.claude-acc4', repoRoot: ROOT } };
  const seen = [];
  const sessionOf = (pid, dir) => { seen.push(dir); return pid === 5 ? { sessionId: 'NEW', cwd: ROOT } : null; };
  const r = route(t, [], alive(5), { deaf: true, sessionOf });
  assert.deepEqual([r.to, r.orphaned, r.newOwner.sessionId, r.newOwner.account], ['NEW', false, 'NEW', 'acc2']);
  assert.deepEqual(seen, ['C:/u/.claude-acc4']);
  // Deaf with no new session and nobody else: orphaned as before.
  assert.equal(route(t, [], alive(5), { deaf: true, sessionOf: () => ({ sessionId: 'OLD', cwd: ROOT }) }).orphaned, true);
});

test('watchersOf: live repo watches are listeners under their current session; ended or dead ones are not', () => {
  const tracked = [
    { kind: 'repo', discover: true, active: true, repo: REPO, createdMs: 3, owner: { sessionId: 'A', pid: 7, account: 'acc4', repoRoot: ROOT } },
    { kind: 'repo', discover: true, active: true, repo: REPO, owner: { sessionId: 'B', pid: 8, account: 'acc2', repoRoot: ROOT } },
    { kind: 'repo', discover: true, active: false, repo: REPO, owner: { sessionId: 'C', pid: 7, account: 'acc4', repoRoot: ROOT } },
    { kind: 'branch', active: true, repo: REPO, owner: { sessionId: 'D', pid: 7, account: 'acc4', repoRoot: ROOT } },
  ];
  const ws = watchersOf(tracked, alive(7), (pid) => (pid === 7 ? { sessionId: 'A2', cwd: ROOT } : null));
  assert.deepEqual(ws, [{ sessionId: 'A2', pid: 7, waiterPid: 7, account: 'acc4', repoRoot: ROOT, gh: REPO, since: 3, watcher: true }]);
});

test('poll with no news: a track whose session ended moves, with its queue, to the session watching the repo (another account, new session id)', (t) => {
  const { p, done } = tmpHub();
  t.after(done);
  const api = quietApi();
  const found = addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud', discoveredBy: 'w0' }, { sessionId: 'GONE', pid: 11, account: 'acc2', repoRoot: ROOT }, T0);
  addTrack(p, { kind: 'repo', repo: REPO, discover: true }, { sessionId: 'OLD', pid: 22, account: 'acc4', repoRoot: ROOT }, T0);
  pollOnce(p, { api, nowMs: T0 + MIN, aliveFn: alive(11, 22), notify() {}, sessionOf: none, cleanup: false });
  withLock(p, () => enqueue(p, 'GONE', [{ kind: 'conflict', urgent: true, trackId: found.id, at: T0 + MIN }]));
  const backlog = readJson(`${p.queues}/GONE.json`, []).length;
  assert.ok(backlog >= 1);
  // GONE ends; pid 22 now runs session NEW in the same repository; GitHub has nothing new.
  const toasts = [];
  pollOnce(p, { api, nowMs: T0 + 10 * MIN, aliveFn: alive(22), notify: (a, b) => toasts.push(b), sessionOf: (pid) => (pid === 22 ? { sessionId: 'NEW', cwd: ROOT } : null), cleanup: false });
  const list = readJson(p.tracked, []);
  const tr = list.find((x) => x.id === found.id);
  assert.deepEqual([tr.owner.sessionId, tr.owner.account, tr.orphanedSinceMs], ['NEW', 'acc2', undefined]);
  assert.equal(list.find((x) => x.kind === 'repo').owner.sessionId, 'NEW', 'the watch follows its process to the new session');
  assert.deepEqual(readJson(`${p.queues}/GONE.json`, []), []);
  // The band of NEW takes the handed events, watch-found or not.
  const got = takeOwn(p, 'NEW', { nowMs: T0 + 10 * MIN });
  assert.equal(got.events.length, backlog);
  assert.ok(got.events.every((e) => e.handed_over));
  assert.equal(toasts.length, 0);
});

test('poll with no news: nobody listening keeps the queue and marks the track orphaned; a dead watch handed to a session that already watches is closed', (t) => {
  const { p, done } = tmpHub();
  t.after(done);
  const api = quietApi();
  addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/hud' }, { sessionId: 'GONE', pid: 11, account: 'acc2', repoRoot: ROOT }, T0);
  pollOnce(p, { api, nowMs: T0 + MIN, aliveFn: alive(11), notify() {}, sessionOf: none, cleanup: false });
  pollOnce(p, { api, nowMs: T0 + 5 * MIN, aliveFn: alive(), notify() {}, sessionOf: none, cleanup: false });
  assert.equal(readJson(p.tracked, [])[0].orphanedSinceMs, T0 + 5 * MIN);
  assert.ok(readJson(`${p.queues}/GONE.json`, []).length > 0, 'kept for whoever comes');
  // Two watches of the repo, one dead: the dead one is handed over and closed, not doubled.
  addTrack(p, { kind: 'repo', repo: REPO, discover: true }, { sessionId: 'GONE', pid: 11, account: 'acc2', repoRoot: ROOT }, T0);
  addTrack(p, { kind: 'repo', repo: REPO, discover: true }, { sessionId: 'LIVE', pid: 33, account: 'acc4', repoRoot: ROOT }, T0);
  pollOnce(p, { api, nowMs: T0 + 9 * MIN, aliveFn: alive(33), notify() {}, sessionOf: none, cleanup: false });
  const repos = readJson(p.tracked, []).filter((x) => x.kind === 'repo');
  assert.deepEqual(repos.map((x) => [x.owner.sessionId, x.active]), [['LIVE', false], ['LIVE', true]]);
  assert.equal(readJson(p.tracked, []).find((x) => x.kind === 'branch').owner.sessionId, 'LIVE');
});

test('deaf heir: handed events of a watch-found branch count, so an heir that never reads them passes them on', (t) => {
  const { p, done } = tmpHub();
  t.after(done);
  const owner = { sessionId: 'H', pid: 5, account: 'acc4', repoRoot: ROOT };
  const tr = { id: 'f', kind: 'branch', repo: REPO, branch: 'claude/x', discoveredBy: 'w', active: true, owner };
  writeJson(p.tracked, [tr]);
  withLock(p, () => enqueue(p, 'H', [{ kind: 'conflict', urgent: true, trackId: 'f', at: T0 }]));
  assert.equal(ownerDeaf(p, tr, T0 + DEAF_MS), false, 'plain watch-found news is left for hub-wait');
  withLock(p, () => enqueue(p, 'H', [{ kind: 'conflict', urgent: true, trackId: 'f', at: T0, handed_over: true }]));
  assert.equal(ownerDeaf(p, tr, T0 + DEAF_MS), true);
});

test('sessionOfPid: reads <config>/sessions/<pid>.json, then ~/.claude; anything odd is unknown', (t) => {
  const { dir, done } = tmpHub();
  t.after(done);
  const cfg = join(dir, 'cfg');
  const home = join(dir, 'home');
  mkdirSync(join(cfg, 'sessions'), { recursive: true });
  mkdirSync(join(home, '.claude', 'sessions'), { recursive: true });
  writeFileSync(join(cfg, 'sessions', '41.json'), JSON.stringify({ pid: 41, sessionId: 's41', cwd: ROOT, status: 'idle' }));
  writeFileSync(join(home, '.claude', 'sessions', '42.json'), JSON.stringify({ pid: 42, sessionId: 's42' }));
  writeFileSync(join(cfg, 'sessions', '43.json'), JSON.stringify({ pid: 99, sessionId: 'other' }));
  writeFileSync(join(cfg, 'sessions', '44.json'), '{not json');
  assert.deepEqual(sessionOfPid(41, cfg, { home }), { sessionId: 's41', cwd: ROOT });
  assert.deepEqual(sessionOfPid(42, cfg, { home }), { sessionId: 's42', cwd: '' });
  assert.equal(sessionOfPid(43, cfg, { home }), null, 'pid mismatch');
  assert.equal(sessionOfPid(44, cfg, { home }), null, 'bad json');
  assert.equal(sessionOfPid(45, cfg, { home }), null, 'missing');
  assert.equal(sessionOfPid(0, cfg, { home }), null);
});
