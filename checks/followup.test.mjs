// Follow-ups a cloud session suggests (NEXT-SESSION lines): what is read, when it is told, the limits and that they
// survive a restart; --parent on start and track; the one nudge of a silent session; hub ensure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addTrack, AFTER_END_MS, pollOnce, statusLines, writeState } from '../hub/hub.mjs';
import { startStallNudge, STALL_NUDGE_MAX } from '../hub/lib/autofix.mjs';
import { NUDGE_GRACE_MS, QUIET_MS } from '../hub/lib/events.mjs';
import { admitFollowUps, DETAILS_MAX, dismissFollowUp, followUpText, listFollowUps, parseFollowUps, reserveStart, settleStart } from '../hub/lib/followup.mjs';
import { makeApi } from '../hub/lib/gh.mjs';
import { paths, readJson, writeJson } from '../hub/lib/store.mjs';
import { main as startMain } from '../start/index.mjs';
import { capture, fakeRepo, HOUR, iso, MIN, T0, tmpDir } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'acme/w';
const LINK = 'https://claude.ai/code/session_ABCDEFGH1234';
const SHA = 'a'.repeat(40);
const owner = { sessionId: 'mine', pid: 100, account: 'a1', repoRoot: '/w' };
const next = (slug, local = 'no') => `NEXT-SESSION: ${slug} | Do ${slug} | local=${local}`;
const pull = (over = {}) => ({
  number: 7, state: 'open', draft: false, title: 't', html_url: 'u', body: '', user: { login: 'me' }, merged_at: null, created_at: iso(T0 + MIN),
  updated_at: iso(T0 + MIN), closed_at: null, head: { ref: 'claude/x', sha: SHA, repo: { full_name: REPO } }, base: { ref: 'main' }, ...over,
});
const merged = (body, over = {}) => pull({ body, state: 'closed', merged_at: iso(T0 + 2 * MIN), closed_at: iso(T0 + 2 * MIN), updated_at: iso(T0 + 2 * MIN), ...over });
const github = (pulls, branches = ['claude/x']) => ({
  get(p) {
    if (/\/pulls\?/.test(p)) return p.includes('&head=') ? [] : pulls;
    if (/\/pulls\/\d+$/.test(p)) return { mergeable_state: 'blocked' };
    if (p.includes('matching-refs')) return branches.map((b) => ({ ref: `refs/heads/${b}`, object: { sha: SHA } }));
    if (/\/branches\//.test(p)) return branches.includes(decodeURIComponent(p.split('/branches/')[1])) ? { commit: { sha: SHA, commit: { committer: { date: iso(T0) } } } } : null;
    return [];
  },
});
const world = (over = {}) => {
  const p = paths(tmpDir());
  const opts = { aliveFn: () => true, sessionOf: () => null, notify: () => {}, alert: () => {}, autofix: () => ({ sent: false }), env: {}, ...over };
  const queue = () => readJson(`${p.queues}/mine.json`, []);
  return {
    p, queue,
    track: (spec = {}) => addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/x', url: LINK, ...spec }, owner, T0, {}),
    poll: (nowMs, pulls = [], branches) => pollOnce(p, { ...opts, api: github(pulls, branches), nowMs }),
    next: () => queue().filter((e) => e.kind === 'follow-up'),
  };
};

test('the lines and sections of a body are read; anything off the form is not, and the cached form says the same', () => {
  const body = ['DONE: x', next('one-more'), '- ' + next('needs-mac', 'yes'), 'NEXT-SESSION: Bad_Slug | x | local=no', 'NEXT-SESSION: no-local | x', 'NEXT-SESSION: ab | short | local=no',
    '<!-- ' + next('hidden') + ' -->', '### NEXT-SESSION one-more', 'Step 1', '#### sub', 'Step 2', '## Other', 'not this', '### NEXT-SESSION unknown', 'z'].join('\r\n');
  const found = parseFollowUps(body);
  assert.deepEqual(found, [
    { slug: 'one-more', goal: 'Do one-more', details: 'Step 1\n#### sub\nStep 2', local: false },
    { slug: 'needs-mac', goal: 'Do needs-mac', details: '', local: true },
  ]);
  assert.deepEqual(parseFollowUps(followUpText(body)), found);
  assert.equal(parseFollowUps(next('big') + '\n### NEXT-SESSION big\n' + 'x'.repeat(9000))[0].details.length, DETAILS_MAX);
  assert.deepEqual([parseFollowUps(null), parseFollowUps('')], [[], []]);
});

test('the cached PR list keeps the follow-ups of a long body', async () => {
  const body = 'DONE: x\n' + 'text\n'.repeat(3000) + next('one-more') + '\n### NEXT-SESSION one-more\nhow\n';
  const api = makeApi(path.join(tmpDir(), 'e.json'), { save: false, sleep: () => {}, run: () => ({ out: 'HTTP/2.0 200 OK\netag: "e"\n\n' + JSON.stringify([pull({ body })]) }) });
  const [got] = await api.get('repos/acme/w/pulls?state=all&per_page=50&sort=updated&direction=desc');
  assert.ok(got.body.length < 500, String(got.body.length));
  assert.deepEqual(parseFollowUps(got.body), [{ slug: 'one-more', goal: 'Do one-more', details: 'how', local: false }]);
});

test('told once when the PR is merged, with GitHub text only in untrusted fields and what to do', async () => {
  const w = world();
  const t = w.track();
  await w.poll(T0 + 2 * MIN, [pull({ body: 'WORKING\n' + next('one-more') })]);
  assert.equal(w.next().length, 0, 'not while the session works');
  await w.poll(T0 + 4 * MIN, [merged('DONE: x\n' + next('one-more') + '\n' + next('needs-mac', 'yes') + '\n' + next('third-one'))]);
  const [a, b, c] = w.next();
  assert.deepEqual([a.slug, a.untrusted_goal, a.local, a.depth, a.allowed, a.reason, a.urgent, a.pr, a.trackId], ['one-more', 'Do one-more', false, 1, true, '', true, 7, t.id]);
  assert.match(a.note, new RegExp('--parent ' + t.id));
  assert.ok(!a.note.includes('Do one-more'));
  assert.equal(b.local, true);
  assert.match(b.note, /this machine/);
  assert.deepEqual([c.allowed, c.urgent], [false, false]);
  assert.match(c.reason, /already named 2/);
  await w.poll(T0 + 6 * MIN, [merged('DONE: x\n' + next('one-more'))]);
  assert.equal(w.next().length, 3);
});

test('a line written after the merge is still told; long after it is not', async () => {
  const w = world();
  w.track();
  await w.poll(T0 + 4 * MIN, [merged('DONE: x')]);
  await w.poll(T0 + 8 * MIN, [merged('DONE: x\n' + next('late-one'))]);
  await w.poll(T0 + 10 * MIN, [merged('DONE: x\n' + next('late-one'))]);
  assert.deepEqual(w.next().map((e) => e.slug), ['late-one']);
  await w.poll(T0 + 5 * MIN + AFTER_END_MS, [merged('DONE: x\n' + next('too-late'))]);
  assert.equal(w.next().length, 1);
});

test('an open or closed PR counts only with a finished status line; blocked, a fork and a found branch start nothing', async () => {
  const told = async (pulls, { spec, at = T0 + 30 * MIN } = {}) => {
    const w = world();
    w.track(spec);
    await w.poll(T0 + 2 * MIN, []);
    await w.poll(at, pulls);
    return w.next().map((e) => e.allowed);
  };
  const line = '\n' + next('one-more');
  const closed = { state: 'closed', closed_at: iso(T0 + 2 * MIN) };
  assert.deepEqual(await told([pull({ body: 'DONE: x' + line })]), [true]);
  assert.deepEqual(await told([pull({ body: 'DONE: x' + line })], { at: T0 + 5 * MIN }), [], 'still being touched');
  assert.deepEqual(await told([pull({ body: 'WORKING' + line })]), []);
  assert.deepEqual(await told([pull({ body: 'XONG: x' + line, ...closed })]), [true]);
  assert.deepEqual(await told([pull({ body: 'gave up' + line, ...closed })]), []);
  assert.deepEqual(await told([pull({ body: 'K\u1eb8T: x' + line })]), []);
  assert.deepEqual(await told([merged('K\u1eb8T: x' + line)]), [false]);
  assert.deepEqual(await told([merged('DONE: x' + line, { head: { ref: 'claude/x', sha: SHA, repo: { full_name: 'stranger/w' } } })]), []);
  assert.deepEqual(await told([merged('DONE: x' + line)], { spec: { discoveredBy: 'watch' } }), []);
});

test('a follow-up held back by a blocked PR is told again, and may start, once the PR is no longer blocked', async () => {
  const w = world();
  const t = w.track();
  const lines = '\n' + next('one-more') + '\n' + next('two-more') + '\n' + next('third-one');
  const start = (at) => { const r = reserveStart(w.p, t.id, 'claude/one-more', at); settleStart(w.p, r.id, { started: false }); };
  await w.poll(T0 + 4 * MIN, [merged('K\u1eb8T: deploy failed' + lines)]);
  await w.poll(T0 + 6 * MIN, [merged('K\u1eb8T: deploy failed' + lines)]);
  assert.deepEqual(w.next().map((e) => [e.slug, e.allowed, e.urgent]), [['one-more', false, false], ['two-more', false, false], ['third-one', false, false]]);
  assert.match(w.next()[0].note, /Another follow-up event comes/);
  assert.throws(() => start(T0 + 6 * MIN), /says it is blocked/);
  await w.poll(T0 + 9 * MIN, [merged('DONE: shipped' + lines)]);
  await w.poll(T0 + 11 * MIN, [merged('DONE: shipped' + lines)]);
  const again = w.next().slice(3);
  assert.deepEqual(again.map((e) => [e.slug, e.allowed, e.urgent]), [['one-more', true, true], ['two-more', true, true], ['third-one', false, false]]);
  assert.deepEqual([again[0].follow_up_id, listFollowUps(w.p).length], [w.next()[0].follow_up_id, 3]);
  start(T0 + 11 * MIN);
  await w.poll(T0 + 13 * MIN, [merged('K\u1eb8T: deploy failed' + lines)]);
  assert.equal(w.next().length, 6);
  assert.throws(() => start(T0 + 13 * MIN), /says it is blocked/, 'blocked after it was allowed');
});

const event = (slug, over = {}) => ({ kind: 'follow-up', slug, pr: 7, depth: 1, local: false, blocked: false, untrusted_goal: 'g', ...over });
const admit = (p, t, e, nowMs = T0) => { const r = admitFollowUps(p, t, [e], nowMs); r.commit(); return r.events[0]; };

test('the limits hold in the store: a slug once per repository, depth 2, six starts a day', () => {
  const p = paths(tmpDir());
  const track = (n, over = {}) => addTrack(p, { kind: 'branch', repo: `acme/r${n}`, branch: 'claude/x', url: '', ...over }, owner, T0, {});
  const first = track(1);
  assert.equal(admit(p, first, event('same')).allowed, true);
  assert.equal(admit(p, first, event('same', { pr: 9 })), undefined);
  assert.equal(admit(p, track(2), event('same')).allowed, true, 'another repository');
  assert.match(admit(p, first, event('deep', { depth: 3, pr: 10 })).reason, /more than 2 sessions/);

  const deep = track(3, { parentId: first.id, depth: 2 });
  assert.throws(() => reserveStart(p, deep.id, 'claude/more', T0), /refused: it would be more than 2/);
  assert.throws(() => reserveStart(p, 'nope', 'claude/more', T0), /no tracked session/);

  const one = reserveStart(p, first.id, 'claude/same', T0);
  assert.equal(one.depth, 1);
  assert.throws(() => reserveStart(p, first.id, 'claude/same', T0), /started before/);
  settleStart(p, one.id, { started: false });
  const again = reserveStart(p, first.id, 'claude/same', T0);
  assert.equal(again.id, one.id, 'a failed start gives the place back');
  settleStart(p, again.id, { started: true, trackId: 'child' });
  assert.equal(listFollowUps(p, T0).find((f) => f.id === one.id).state, 'started');

  for (let n = 4; n < 9; n += 1) { const r = reserveStart(p, track(n).id, 'claude/next', T0); settleStart(p, r.id, { started: true }); }
  assert.throws(() => reserveStart(p, track(9).id, 'claude/next', T0 + HOUR), /6 follow-ups were started/);
  assert.match(admit(p, track(9), event('later'), T0 + HOUR).reason, /6 follow-ups were started/);
  assert.equal(reserveStart(p, track(9).id, 'claude/next', T0 + 25 * HOUR).depth, 1);
});

test('two starts per PR; a start cut off half way frees its place', () => {
  const p = paths(tmpDir());
  const t = addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/x', url: '' }, owner, T0, {});
  reserveStart(p, t.id, 'claude/aaa', T0);
  reserveStart(p, t.id, 'claude/bbb', T0);
  assert.throws(() => reserveStart(p, t.id, 'claude/ccc', T0), /2 follow-ups of that PR/);
  assert.equal(reserveStart(p, t.id, 'claude/ccc', T0 + 2 * HOUR).depth, 1);
});

test('start --parent: refused before anything starts; a session gets its depth, a failed start none', async () => {
  const dir = tmpDir();
  const p = paths(dir);
  const cwd = fakeRepo();
  spawnSync('git', ['init', '-q', cwd]);
  spawnSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'https://github.com/acme/w.git']);
  const parent = addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/x', url: LINK }, owner, T0, {});
  let started = 0;
  const env = { ...process.env, CLOUD_PILOT_DIR: dir, CLOUD_PILOT_CLAUDE_BIN: process.execPath, CLAUDE_CODE_SESSION_ID: 'mine', CLAUDE_CONFIG_DIR: '', CLOUD_PILOT_LOCAL_ONLY: '', KIT_HUB_LOCAL_ONLY: '', CLOUD_PILOT_DENY_MODELS: '', CLOUD_PILOT_FOR_SESSION: '' };
  const run = async (args, text) => {
    const c = capture();
    const start = () => { started += 1; return { onData: (f) => { setTimeout(() => f(text), 1); }, onClose: (f) => { setTimeout(() => f({ code: 1 }), 50); }, stop: async () => {} }; };
    const code = await startMain(['--brief', 'b', '--cwd', cwd, ...args], { env, out: c.out, start, spawnHub: () => {}, settleMs: 0 });
    return { code, ...c.json().at(-1) };
  };
  for (const args of [['--parent', 'nope', '--branch', 'claude/aaa'], ['--parent', parent.id, '--no-track'], ['--parent', '../x']]) {
    const r = await run(args, '');
    assert.equal(r.ok, false);
    assert.match(r.error, /--parent/);
  }
  assert.equal(started, 0);
  const failed = await run(['--parent', parent.id, '--branch', 'claude/grown'], 'some error\r\n');
  assert.deepEqual([failed.ok, listFollowUps(p)], [false, []]);
  const ok = await run(['--parent', parent.id, '--branch', 'claude/grown'], 'Created cloud session\r\nhttps://claude.ai/code/session_ZYXWVUTS4321\r\n');
  assert.equal(ok.ok, true, ok.error);  const grown = readJson(p.tracked, []).find((t) => t.id === ok.hub.id);
  assert.deepEqual([grown.depth, grown.parentId, grown.owner.sessionId], [1, parent.id, 'mine']);
  assert.deepEqual(listFollowUps(p).map((f) => [f.state, f.track]), [['started', grown.id]]);
  const track = spawnSync(process.execPath, [path.join(ROOT, 'bin/cloud-pilot.mjs'), 'track', '--repo', REPO, '--branch', 'claude/child', '--parent', parent.id], { env: (writeJson(p.pid, { pid: process.pid, startedMs: Date.now(), heartbeatMs: Date.now() }), env), encoding: 'utf8' });
  assert.equal(track.status, 0, track.stdout + track.stderr);
  const child = readJson(p.tracked, []).find((t) => t.branch === 'claude/child');
  assert.deepEqual([child.depth, child.parentId], [1, parent.id]);
  assert.deepEqual(listFollowUps(p).map((f) => [f.state, f.track]).sort(), [['started', grown.id], ['started', child.id]].sort());
  const state = writeState(p, {}) ?? readJson(p.state, {});
  assert.ok(statusLines(readJson(p.state, state), { hub: { running: true }, all: true }).some((l) => l.includes('claude/child') && l.includes('depth 1')));
});

test('follow-ups lists them and dismiss closes one', () => {
  const dir = tmpDir();
  const p = paths(dir);
  const t = addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/x', url: LINK }, owner, Date.now(), {});
  const e = admit(p, t, event('one-more'), Date.now());
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/cloud-pilot.mjs'), ...args], { env: { ...process.env, CLOUD_PILOT_DIR: dir }, encoding: 'utf8' });
  assert.match(run('follow-ups').stdout, new RegExp(`\\* ${e.follow_up_id} open .*one-more`));
  assert.equal(run('dismiss', '--follow-up', e.follow_up_id).status, 0);
  assert.equal(run('dismiss', '--follow-up', 'nope').status, 1);
  assert.equal(JSON.parse(run('follow-ups', '--json').stdout).follow_ups[0].state, 'dismissed');
  assert.equal(dismissFollowUp(p, 'nope'), false);
});

test('a silent session is told once before its local session is, and once per silence', async () => {
  const sent = [];
  const w = world({ stallNudge: (t) => { sent.push(t.id); return { sent: true }; } });
  w.track();
  const pr = () => [pull({ body: 'WORKING' })];
  const stalled = () => w.queue().filter((e) => e.kind === 'stalled');
  await w.poll(T0 + 2 * MIN, pr());
  const quiet = T0 + MIN + QUIET_MS;
  await w.poll(quiet, pr());
  await w.poll(quiet + 2 * MIN, pr());
  assert.deepEqual([sent.length, stalled().length], [1, 0]);
  await w.poll(quiet + NUDGE_GRACE_MS, pr());
  await w.poll(quiet + 2 * NUDGE_GRACE_MS, pr());
  assert.deepEqual([sent.length, stalled().map((e) => e.nudge)], [1, [{ sent: true }]]);
});

test('a nudge that cannot go out, or does not arrive, holds nothing back; a session that says it waits gets none', async () => {
  const run = async (stallNudge, body = 'WORKING') => {
    const w = world({ stallNudge });
    w.track();
    await w.poll(T0 + 2 * MIN, [pull({ body })]);
    for (const m of [0, 2]) await w.poll(T0 + MIN + QUIET_MS + m * MIN, [pull({ body })]);
    return w.queue().filter((e) => e.kind === 'stalled').map((e) => e.nudge);
  };
  assert.deepEqual(await run(() => ({ sent: false, reason: 'off' })), [{ sent: false, reason: 'off' }]);
  assert.deepEqual(await run((t, { onFail }) => { onFail('offline'); return { sent: true }; }), [{ sent: false, reason: 'offline' }]);
  let asked = 0;
  assert.deepEqual(await run(() => { asked += 1; return { sent: true }; }, 'BLOCKED: x'), [undefined]);
  assert.equal(asked, 0);
});

test('the nudge itself: the settings turn it off, and one session gets a few at most', async () => {
  const texts = [];
  const t = { id: 't', repo: REPO, url: LINK, owner, memo: {} };
  const send = async (text) => { texts.push(text); return { sent: true }; };
  const claude = { prefix: ['claude'] };
  for (const env of [{ CLOUD_PILOT_NUDGE: '0' }, { CLOUD_PILOT_AUTOFIX: '0' }]) assert.equal(startStallNudge(t, { env, send, claude }).sent, false);
  for (let i = 0; i < STALL_NUDGE_MAX; i += 1) assert.equal(startStallNudge(t, { env: {}, send, claude }).sent, true);
  assert.match(startStallNudge(t, { env: {}, send, claude }).reason, /limit/);
  await new Promise((r) => { setTimeout(r, 5); });
  assert.equal(texts.length, STALL_NUDGE_MAX);
});

test('hub ensure is silent and starts nothing with nothing tracked or a hub that runs', () => {
  const dir = tmpDir();
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin/cloud-pilot.mjs'), 'hub', ...args], { env: { ...process.env, CLOUD_PILOT_DIR: dir }, encoding: 'utf8' });
  const quiet = () => { const r = run('ensure'); return [r.status, r.stdout, r.stderr]; };
  assert.deepEqual(quiet(), [0, '', '']);
  assert.equal(fs.existsSync(path.join(dir, 'hub.pid')), false);
  const p = paths(dir);
  addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/x', url: LINK }, owner, Date.now(), {});
  const pid = { pid: process.pid, startedMs: Date.now(), heartbeatMs: Date.now() };
  writeJson(p.pid, pid);
  assert.deepEqual(quiet(), [0, '', '']);
  assert.deepEqual(readJson(p.pid, null), pid);
  assert.equal(run('nonsense').status, 1);
});
