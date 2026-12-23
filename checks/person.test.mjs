// CLOUD_PILOT_PERSON_CMD: only for what no session handled, one JSON object on stdin, nothing on the command line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addTrack, cmdDaemon, IDLE_MS } from '../hub/hub.mjs';
import { runPersonCommand } from '../hub/lib/alerts.mjs';
import { keyOf, LEAD_WAIT_MS } from '../hub/lib/lead.mjs';
import { makePerson, OPEN_MS, unhandledLeft } from '../hub/lib/person.mjs';
import { paths, readJson, writeJson } from '../hub/lib/store.mjs';
import { HOUR, MIN, tmpDir, T0 } from './helpers.mjs';

const MSG = { title: 'cloud-pilot', text: 'x $(boom) & %PATH%', repo: 'acme/w', pr: 7, branch: 'claude/x', key: 'acme/w#7:merged', ev: { url: 'https://claude.ai/code/session_A?from=cli&m=0' }, kind: 'merged' };

const fake = (exit = 0) => {
  const calls = [];
  const spawn = (cmd, opts) => {
    const call = { cmd, opts, input: '' };
    calls.push(call);
    return { pid: 0, stdin: { on() {}, end: (s) => { call.input = s; } }, on: (name, fn) => { if (name === 'exit' && exit !== null) queueMicrotask(() => fn(exit)); }, kill: () => { call.killed = true; }, unref() { call.unref = true; } };
  };
  return { calls, spawn };
};

test('off when unset; the message goes to stdin only, hidden, and the hub waits for the command', () => {
  const f = fake();
  runPersonCommand(MSG, { env: {}, spawn: f.spawn });
  assert.equal(f.calls.length, 0);
  runPersonCommand(MSG, { env: { CLOUD_PILOT_PERSON_CMD: 'tell me' }, spawn: f.spawn });
  runPersonCommand({ ...MSG, pr: undefined }, { env: { CLOUD_PILOT_PERSON_CMD: 'tell me' }, spawn: f.spawn });
  const [a, b] = f.calls;
  assert.deepEqual([a.cmd, a.opts.windowsHide, a.opts.shell, a.unref], ['tell me', true, true, undefined]);
  assert.deepEqual(JSON.parse(a.input), { title: 'cloud-pilot', text: MSG.text, repo: 'acme/w', pr: 7, branch: 'claude/x', url: 'https://claude.ai/code/session_A', kind: 'merged', needs: 'session', key: 'acme/w#7:merged' });
  assert.equal(JSON.parse(b.input).pr, null);
});

test('a failure or a time-out is logged and throws nothing', async () => {
  const lines = [];
  const env = { CLOUD_PILOT_PERSON_CMD: 'x' };
  const log = (l) => lines.push(l);
  runPersonCommand(MSG, { env, log, spawn: fake(3).spawn });
  runPersonCommand(MSG, { env, log, spawn: () => { throw new Error('no shell'); } });
  const hung = fake(null);
  const alive = setTimeout(() => {}, 1000);
  runPersonCommand(MSG, { env, log, spawn: (...a) => (a[0] === 'x' ? hung.spawn(...a) : { on() {}, unref() {} }), timeoutMs: 5 });
  const ends = [];
  for (const spawn of [fake(0).spawn, fake(3).spawn, () => { throw new Error('no shell'); }]) runPersonCommand(MSG, { env, spawn, done: (ok) => ends.push(ok) });
  await new Promise((r) => { setTimeout(r, 50); });
  clearTimeout(alive);
  assert.deepEqual(ends.sort(), [false, false, true], 'told once how it ended');
  assert.deepEqual(lines.sort(), ['person command failed: exit 3 (merged)', 'person command failed: no shell', 'person command failed: timed out (merged)']);
});

test('a real command gets the JSON on its standard input', async () => {
  const dir = tmpDir();
  const script = path.join(dir, 'take.cjs');
  const out = path.join(dir, 'got.json');
  fs.writeFileSync(script, 'const fs = require("fs"); let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => { fs.writeFileSync(process.argv[2] + ".tmp", s); fs.renameSync(process.argv[2] + ".tmp", process.argv[2]); });');
  runPersonCommand(MSG, { env: { ...process.env, CLOUD_PILOT_PERSON_CMD: `"${process.execPath}" "${script}" "${out}"` } });
  for (let i = 0; i < 1000 && !fs.existsSync(out); i += 1) await new Promise((r) => { setTimeout(r, 10); });
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).text, MSG.text);
});

const CMD = { CLOUD_PILOT_PERSON_CMD: 'x' };
const LEAD = { ...CMD, CLOUD_PILOT_LEAD: '1' };
const WAITED = T0 + LEAD_WAIT_MS;

// Unread events of one session, a hub that looks at them, and a command that works unless take() says no.
const world = ({ env = CMD, closed = true, take = () => true, file = 'mine.json', repoRoot = tmpDir(), fresh, deployed = async () => 'pending', gapMs = Infinity } = {}) => {
  const p = paths(tmpDir());
  const sent = [];
  let isClosed = closed;
  let clock = T0;
  let unseen = false;
  const make = (e = env) => makePerson(p, { env: e, gone: () => isClosed, now: () => clock, fresh, deployed, gapMs, send: (m, { done }) => { sent.push(m); done(take()); } });
  let person = make();
  const change = (t, fields) => { const list = readJson(p.tracked, []); Object.assign(list.find((x) => x.id === t.id), fields); writeJson(p.tracked, list); };
  let n = 0;
  return {
    p, sent, change, setClosed: (v) => { isClosed = v; }, restart: (e) => { person = make(e); }, add: (m) => person.add(m),
    texts: () => sent.map((m) => m.text), keys: () => sent.map((m) => m.key),
    // What was added is first looked at when it happened: that is when its session was seen closed, or open.
    async tick(ms) { if (unseen) { unseen = false; await person.tick(clock); } clock = ms; return person.tick(ms); },
    track(fields = {}, spec = {}) {
      n += 1;
      const t = addTrack(p, { kind: 'branch', repo: 'acme/w', branch: 'claude/b' + n, url: '', ...spec }, { sessionId: 'mine', pid: 100, account: 'a1', repoRoot }, T0, {});
      change(t, fields);
      return t;
    },
    drop() { writeJson(path.join(p.queues, file), []); },
    queue(t, ...events) {
      unseen = true;
      const f = path.join(p.queues, file);
      const old = readJson(f, []);
      const list = [...(Array.isArray(old) ? old : old.events), ...events.map((e) => ({ urgent: true, repo: 'acme/w', trackId: t.id, at: T0, ...e }))];
      writeJson(f, file.endsWith('.held.json') ? { heldMs: T0, events: list } : list);
    },
  };
};
const HEAD = 'abc123def';
const FULL = HEAD + '0'.repeat(31);

test('unread events are told once, when their session is closed or does not read them for two hours', async () => {
  const w = world();
  w.queue(w.track({ active: true }), { kind: 'error' });
  assert.equal(await w.tick(WAITED - 1), 1, 'the hub stays for it');
  assert.equal(w.sent.length, 0);
  assert.equal(await w.tick(WAITED), 0);
  assert.deepEqual(w.texts(), ['acme/w: error - its local session is closed and nobody took it; open Claude to handle it']);
  w.restart();
  await w.tick(T0 + 100 * HOUR);
  assert.equal(w.sent.length, 1);

  const open = world({ closed: false });
  open.queue(open.track({ memo: { conflict: FULL } }), { kind: 'conflict', pr: 4, head: HEAD });
  await open.tick(T0 + OPEN_MS - 1);
  assert.equal(open.sent.length, 0);
  await open.tick(T0 + OPEN_MS);
  assert.deepEqual(open.texts(), ['acme/w #4: conflict - its local session is open but does not read cloud news; open Claude to handle it']);
});

test('news that needs nobody, a taken event, an untracked one and news a watch found are not told; without the command nothing is kept', async () => {
  const w = world();
  w.queue(w.track(), { kind: 'gone' }, { kind: 'quiet', urgent: false }, { kind: 'ci-failed', head: HEAD, autofix: { sent: true } });
  w.queue(w.track({ view: { state: 'untracked' } }), { kind: 'merged', pr: 1 });
  w.queue(w.track({ discoveredBy: 'r1' }), { kind: 'merged', pr: 2 });
  assert.equal(await w.tick(T0 + 9 * HOUR), 0);
  assert.deepEqual(w.sent, []);
  const off = world({ env: {} });
  off.queue(off.track(), { kind: 'merged', pr: 1 });
  off.add({ key: 'k' });
  assert.equal(await off.tick(T0 + 9 * HOUR), 0);
  assert.deepEqual([off.sent, readJson(off.p.person, null)], [[], null]);
});

test('an event that is over is not told: pushed after all, green again, answered, merged, dismissed, started', async () => {
  const told = async (e, fields = {}, more = {}) => {
    const w = world();
    const t = w.track({ active: true, ...fields });
    if (more.handled) writeJson(w.p.handled, { [t.id]: T0 + 1 });
    if (more.follow) writeJson(w.p.followUps, [{ id: 'f1', state: more.follow, atMs: T0 }]);
    w.queue(t, e);
    await w.tick(WAITED);
    return w.sent.length;
  };
  const ask = { kind: 'question', pr: 1, id: 'q1' };
  assert.equal(await told(ask, { view: { state: 'question' } }), 1);
  assert.equal(await told(ask, { view: { state: 'working' } }), 0);
  assert.equal(await told(ask, { view: { state: 'question' } }, { handled: true }), 0);
  assert.equal(await told({ kind: 'ready-to-merge', pr: 1 }, { view: { ready: true } }), 1);
  assert.equal(await told({ kind: 'ready-to-merge', pr: 1 }, { view: { ready: false } }), 0);
  assert.equal(await told({ kind: 'ready-to-merge', pr: 1 }, { active: false, view: { state: 'done', ready: true } }), 0);
  assert.equal(await told({ kind: 'ci-failed', head: HEAD }, { view: { ci: 'failure' }, memo: { ciFailed: FULL } }), 1);
  assert.equal(await told({ kind: 'ci-failed', head: HEAD }, { view: { ci: 'success' } }), 0);
  assert.equal(await told({ kind: 'conflict', head: HEAD }, { memo: {} }), 0);
  assert.equal(await told({ kind: 'no-push' }), 1);
  assert.equal(await told({ kind: 'no-push' }, { memo: { sawBranch: true } }), 0);
  assert.equal(await told({ kind: 'no-push' }, { title: 'cloud-run nightly' }), 0);
  assert.equal(await told({ kind: 'abandoned' }, { title: 'cloud-run nightly', active: false }), 0);
  assert.equal(await told({ kind: 'abandoned' }, { title: 'fix login', active: false }), 1);
  assert.equal(await told({ kind: 'follow-up', follow_up_id: 'f1', slug: 'aaa', allowed: false }, {}, { follow: 'open' }), 1);
  assert.equal(await told({ kind: 'follow-up', follow_up_id: 'f1', slug: 'aaa', allowed: false }, {}, { follow: 'dismissed' }), 0);
});

test('while a stand-in may still take it nothing is told; then it is, whatever became of the track, the folder or the setting', async () => {
  const w = world({ env: LEAD });
  const t = w.track({ active: true });
  w.queue(t, { kind: 'no-push' });
  await w.tick(T0 + 3 * HOUR);
  assert.equal(w.sent.length, 0);
  w.change(t, { active: false, view: { state: 'abandoned' } });
  w.queue(t, { kind: 'abandoned', at: T0 + 4 * HOUR });
  await w.tick(T0 + 5 * HOUR);
  assert.deepEqual(w.keys(), [`acme/w@${t.id}:no-push`], 'the end of the track ends the wait, and is not a second message');

  const ready = { kind: 'ready-to-merge', pr: 1, head: HEAD };
  const fields = { active: true, view: { ready: true } };
  const day = world({ env: LEAD });
  day.queue(day.track(fields), ready);
  await day.tick(T0 + 24 * HOUR - 1);
  assert.equal(day.sent.length, 0);
  await day.tick(T0 + 24 * HOUR);
  assert.equal(day.sent.length, 1, 'no stand-in had a place in a day');

  const off = world({ env: LEAD });
  off.queue(off.track(fields), ready);
  await off.tick(T0 + 2 * HOUR);
  off.restart(CMD);
  await off.tick(T0 + 2 * HOUR + MIN);
  await off.tick(T0 + 3 * HOUR);
  assert.equal(off.sent.length, 1, 'stand-ins were turned off');

  const folder = world({ env: LEAD, repoRoot: '/no/such/folder' });
  folder.queue(folder.track(fields), ready);
  await folder.tick(WAITED);
  assert.equal(folder.sent.length, 1, 'the folder of the repository is gone');

  const back = world({ env: LEAD });
  back.queue(back.track(fields), ready);
  await back.tick(WAITED);
  back.setClosed(false);
  await back.tick(T0 + 5 * HOUR);
  await back.tick(T0 + 7 * HOUR - 1);
  assert.equal(back.sent.length, 0, 'its session is back: it gets time to read');
  await back.tick(T0 + 7 * HOUR);
  assert.equal(back.sent.length, 1, 'it does not read');
});

test('what a stand-in handled is never told, also when lead.json forgot it; one that failed twice is, but not while one runs', async () => {
  const ready = { kind: 'ready-to-merge', pr: 1, head: HEAD };
  const go = async (lead, at = WAITED, extra = {}) => {
    const w = world({ env: LEAD });
    const t = w.track({ active: true, view: { ready: true } });
    const e = { ...ready, ...extra };
    w.queue(t, e);
    writeJson(w.p.lead, lead(keyOf({ trackId: t.id, ...e })));
    await w.tick(at);
    writeJson(w.p.lead, {});
    return w;
  };
  const done = await go((k) => ({ tried: { [k]: { n: 1, ok: true } } }));
  await done.tick(T0 + 60 * HOUR);
  assert.equal(done.sent.length, 0);
  assert.equal((await go(() => ({}), T0 + 60 * HOUR, { stand_in: { state: 'done' } })).sent.length, 0);
  assert.equal((await go((k) => ({ tried: { [k]: { n: 1, ok: false } } }))).sent.length, 0, 'it is tried once more');
  assert.deepEqual((await go((k) => ({ tried: { [k]: { n: 2, ok: false } } }))).texts(), ['acme/w #1: ready-to-merge - 2 stand-in sessions failed; open Claude to handle it']);
  assert.equal((await go((k) => ({ running: { keys: [k] }, tried: { [k]: { n: 2, ok: false } } }))).sent.length, 0, 'the second one still runs');
});

test('merged: told unless the deploy check says it is live, also when the check cannot tell', async () => {
  const env = { ...LEAD, CLOUD_PILOT_DEPLOY_CHECK: 'c' };
  const go = async (is, e = env) => { const w = world({ env: e, deployed: async () => is }); w.queue(w.track({ active: false, view: { state: 'done' } }), { kind: 'merged', pr: 1 }); await w.tick(WAITED); const early = w.sent.length; await w.tick(T0 + 24 * HOUR); return [early, w.sent.length]; };
  assert.deepEqual(await go('pending'), [0, 1]);
  assert.deepEqual(await go('unknown'), [0, 1]);
  assert.deepEqual(await go('live'), [0, 0]);
  assert.deepEqual(await go('live', LEAD), [1, 1], 'no check is set: no stand-in takes it');
});

test('an event taken but never confirmed counts as unread once its session is closed', async () => {
  const w = world({ file: 'mine.held.json', closed: false });
  w.queue(w.track(), { kind: 'closed', pr: 3 });
  await w.tick(T0 + 9 * HOUR);
  assert.equal(w.sent.length, 0);
  w.setClosed(true);
  await w.tick(T0 + 9 * HOUR + MIN);
  assert.equal(w.sent.length, 0);
  await w.tick(T0 + 10 * HOUR);
  assert.equal(w.sent.length, 1);
});

test('one question is one message, its reminders are none; two questions or two follow-ups of a PR keep their own keys', async () => {
  const w = world();
  const t = w.track({ active: true, view: { state: 'question' } });
  w.queue(t, { kind: 'question', pr: 1, id: 'q1' }, { kind: 'question_waiting', pr: 1 }, { kind: 'question', pr: 1, id: 'q2' }, { kind: 'question_waiting', pr: 1, at: T0 + HOUR });
  writeJson(w.p.followUps, [{ id: 'f1', state: 'open', atMs: T0 }, { id: 'f2', state: 'open', atMs: T0 }]);
  w.queue(t, { kind: 'follow-up', follow_up_id: 'f1', slug: 'aaa', pr: 1 }, { kind: 'follow-up', follow_up_id: 'f2', slug: 'bbb', pr: 1 });
  await w.tick(T0 + 2 * HOUR);
  await w.tick(T0 + 3 * HOUR);
  assert.deepEqual(w.keys(), ['acme/w#1:question:q1', 'acme/w#1:question:q2', 'acme/w#1:follow-up:aaa', 'acme/w#1:follow-up:bbb']);
  const alone = world();
  alone.queue(alone.track({ active: true, view: { state: 'question' } }), { kind: 'question_waiting', pr: 1 }, { kind: 'question_waiting', pr: 1, at: T0 + MIN });
  await alone.tick(T0 + 2 * HOUR);
  assert.deepEqual(alone.keys(), ['acme/w#1:question_waiting']);
});

test('a message the command did not take is sent again: soon at first, then once a day and at each start of the hub', async () => {
  let works = false;
  const w = world({ take: () => works });
  w.queue(w.track(), { kind: 'merged', pr: 1 });
  assert.equal(await w.tick(WAITED), 1);
  await w.tick(WAITED + MIN);
  assert.equal(w.sent.length, 1);
  assert.equal(await w.tick(WAITED + 5 * MIN), 1);
  for (let h = 1; h <= 9; h += 1) await w.tick(WAITED + h * HOUR);
  assert.equal(w.sent.length, 5);
  assert.equal(await w.tick(WAITED + 10 * HOUR), 0, 'no hub stays only for a command that is broken');
  await w.tick(WAITED + 30 * HOUR);
  assert.equal(w.sent.length, 6);
  w.restart();
  works = true;
  await w.tick(WAITED + 31 * HOUR);
  await w.tick(WAITED + 99 * HOUR);
  assert.deepEqual([w.sent.length, readJson(w.p.person, {}).out], [7, {}]);
});

test('a session that pushed late and then stopped half-way is told, whatever became of its no-push', async () => {
  const w = world();
  const t = w.track({ active: true });
  w.queue(t, { kind: 'no-push' });
  await w.tick(T0 + MIN);
  w.change(t, { memo: { sawBranch: true } });
  await w.tick(T0 + HOUR);
  assert.equal(w.sent.length, 0);
  w.change(t, { active: false, view: { state: 'abandoned' } });
  w.queue(t, { kind: 'abandoned', at: T0 + 9 * HOUR });
  await w.tick(T0 + 10 * HOUR);
  assert.deepEqual(w.sent.map((m) => [m.kind, m.branch]), [['abandoned', t.branch]]);
});

test('many messages go out three at a time', async () => {
  const w = world();
  for (let i = 1; i <= 8; i += 1) w.queue(w.track(), { kind: 'merged', pr: i });
  const counts = [];
  for (let i = 0; i < 4; i += 1) { await w.tick(WAITED + i * MIN); counts.push(w.sent.length); }
  assert.deepEqual(counts, [3, 6, 8, 8]);
});

test('what was told is forgotten once its session took it: later news of the same kind is told again', async () => {
  const w = world();
  const t = w.track({ active: true, view: { state: 'question' } });
  w.queue(t, { kind: 'question', pr: 1, id: 'q1' });
  await w.tick(WAITED);
  w.drop();
  await w.tick(WAITED + MIN);
  assert.deepEqual(readJson(w.p.person, {}).told, {});
  w.queue(t, { kind: 'question_waiting', pr: 1, at: T0 + 2 * HOUR });
  await w.tick(T0 + 3 * HOUR);
  assert.deepEqual(w.keys(), ['acme/w#1:question:q1', 'acme/w#1:question_waiting']);
  w.change(t, { active: false, view: { state: 'abandoned' } });
  w.queue(t, { kind: 'abandoned', at: T0 + 90 * HOUR });
  await w.tick(T0 + 99 * HOUR);
  assert.equal(w.sent.length, 3);
  const repo = world();
  const r = repo.track({ kind: 'repo', active: true });
  repo.queue(r, { kind: 'needs-release', main: 'a' }, { kind: 'needs-release', main: 'b', at: T0 + 1 }, { kind: 'comment', pr: 1 }, { kind: 'comment', pr: 1, at: T0 + 2 });
  await repo.tick(WAITED + MIN);
  assert.equal(Object.keys(readJson(repo.p.person, {}).told).length, 4, 'two of a kind without a commit are two');
});

test('a sleep starts the waits over; a status line that changed and a PR of a watched repository that is closed or green are not told', async () => {
  const w = world({ gapMs: 5 * MIN });
  w.queue(w.track(), { kind: 'merged', pr: 1 });
  await w.tick(T0 + 10 * HOUR);
  assert.equal(w.sent.length, 0);
  for (let i = 1; i <= 31; i += 1) await w.tick(T0 + 10 * HOUR + i * MIN);
  assert.equal(w.sent.length, 1);

  const flag = world();
  const t = flag.track({ active: true, memo: { flag: 'DONE' } });
  flag.queue(t, { kind: 'status-line', pr: 1, head: HEAD, untrusted_text: 'BLOCKED: merge' });
  await flag.tick(WAITED);
  assert.equal(flag.sent.length, 0);
  flag.change(t, { memo: { flag: 'BLOCKED: merge' } });
  await flag.tick(WAITED + MIN);
  assert.equal(flag.sent.length, 1);

  const watched = async (e, pr) => {
    const r = world();
    writeJson(r.p.snapshots, { 'acme/w': { prs: { 'claude/z': { number: 5, state: 'open', ...pr } } } });
    r.queue(r.track({ kind: 'repo', active: true }), { pr: 5, ...e });
    await r.tick(WAITED);
    return r.sent.length;
  };
  assert.equal(await watched({ kind: 'ci-failed', head: HEAD }, { ci: 'failure' }), 1);
  assert.equal(await watched({ kind: 'ci-failed', head: HEAD }, { ci: 'success' }), 0);
  assert.equal(await watched({ kind: 'question', id: 'q' }, { asks: [{ id: 'q' }] }), 1);
  assert.equal(await watched({ kind: 'question', id: 'q' }, { asks: [] }), 0);
  assert.equal(await watched({ kind: 'comment' }, { state: 'closed' }), 0);
});

test('an event its session took during the deploy check, or that another hub told, is not told', async () => {
  const env = { ...CMD, CLOUD_PILOT_DEPLOY_CHECK: 'c' };
  const taken = world({ env, deployed: async () => { taken.drop(); return 'pending'; } });
  taken.queue(taken.track(), { kind: 'merged', pr: 1 });
  await taken.tick(WAITED);
  assert.equal(taken.sent.length, 0);
  const other = world({ env, deployed: async () => { const [e] = readJson(`${other.p.queues}/mine.json`, []); writeJson(other.p.person, { since: 0, told: { [`${keyOf(e)}|${e.at}`]: 1 }, out: {} }); return 'pending'; } });
  other.queue(other.track(), { kind: 'merged', pr: 1 });
  await other.tick(WAITED);
  assert.equal(other.sent.length, 0);
});

test('a damaged person.json is read from its copy, a clock that ran ahead holds nothing back', async () => {
  const w = world({ take: () => false });
  w.queue(w.track(), { kind: 'merged', pr: 1 }, { kind: 'merged', pr: 2 });
  await w.tick(WAITED);
  await w.tick(WAITED + 5 * MIN);
  fs.writeFileSync(w.p.person, '{ torn');
  await w.tick(WAITED + 6 * MIN);
  assert.deepEqual([Object.keys(readJson(w.p.person, {}).told).length, Object.keys(readJson(w.p.person, {}).out).length], [2, 2], 'what was told and what is not delivered yet are both still known');
  const ahead = world();
  writeJson(ahead.p.person, { since: T0 + 700 * HOUR, told: {}, out: {} });
  ahead.queue(ahead.track(), { kind: 'merged', pr: 1 });
  await ahead.tick(WAITED);
  assert.equal(ahead.sent.length, 1);
});

test('after a restart nothing is told from the state before it, and what lay there before the command was set is not sent at once', async () => {
  let read = false;
  const w = world({ fresh: () => read });
  w.queue(w.track({ active: true }), { kind: 'no-push' });
  await w.tick(T0 + 9 * HOUR);
  assert.equal(w.sent.length, 0);
  read = true;
  await w.tick(T0 + 10 * HOUR);
  assert.equal(w.sent.length, 1);
  const old = world();
  old.queue(old.track(), { kind: 'merged', pr: 1, at: T0 - 30 * HOUR }, { kind: 'merged', pr: 2, at: T0 - HOUR });
  assert.equal(unhandledLeft(old.p, T0), true);
  await old.tick(WAITED);
  assert.deepEqual(old.sent.map((m) => m.pr), [2]);
  assert.equal(unhandledLeft(old.p, T0 + 90 * HOUR), false);
  old.queue(old.track(), { kind: 'merged', pr: 3 });
  assert.equal(unhandledLeft(old.p, T0 + 900 * HOUR), true, 'the machine was off for weeks');
  const ended = world();
  ended.queue(ended.track({ active: false, view: { state: 'done' } }), { kind: 'ready-to-merge', pr: 1, head: HEAD });
  await ended.tick(WAITED);
  assert.deepEqual([ended.sent.length, unhandledLeft(ended.p, WAITED)], [0, false], 'merged meanwhile: no hub for it at the next logon');
});

test('the hub stays while something waits for the command, and gives it what a stand-in left', { timeout: 60_000 }, async () => {
  const p = paths(tmpDir());
  let nowMs = T0;
  const person = { tick: async (ms) => (ms - T0 < 3 * IDLE_MS ? 1 : 0), add: () => {} };
  await cmdDaemon(p, { tickMs: 1, now: () => { nowMs += 20_000; return nowMs; }, poll: async () => ({ waiters: 0, broken: 0 }), person });
  assert.ok(nowMs - T0 >= 4 * IDLE_MS && nowMs - T0 < 6 * IDLE_MS, String((nowMs - T0) / MIN));
});
