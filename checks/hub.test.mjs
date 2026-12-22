// The hub over time: failed polls, sessions tracked by link only, unread events, accounts set aside, the answer key;
// and its commands: status after track/untrack, numbers, doctor, GitHub remotes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addTrack, claimSiblings, cmdDaemon, doctor, ghSlug, hubPublicKey, notifyUnread, peekQueue, pollOnce, DEAF_MS, ERROR_ALONE_MS, PARK_REPO_AFTER_MS, POLL_MS, SLOW_POLL_MS, TOAST_EVERY_MS } from '../hub/hub.mjs';
import { ASIDE_MS, asideMessage, setAsideAccounts } from '../hub/lib/accounts.mjs';
import { ABANDON_MS } from '../hub/lib/events.mjs';
import { paths, readJson, writeJson } from '../hub/lib/store.mjs';
import { checkTerminal } from '../start/runner.mjs';
import { writeState } from '../hub/hub.mjs';
import { tmpDir, publicPem, MIN, HOUR, T0, iso } from './helpers.mjs';

const REPO = 'acme/w';
const LINK = 'https://claude.ai/code/session_ABCDEFGH1234';
const owner = { sessionId: 'mine', pid: 100, account: 'a1', repoRoot: '/w' };
const SHA = 'a'.repeat(40);
const pull = (over = {}) => ({
  number: 7, state: 'open', draft: false, title: 't', html_url: 'https://github.com/acme/w/pull/7', body: `WORKING\n${LINK}`, user: { login: 'me' },
  merged_at: null, created_at: iso(T0 + MIN), updated_at: iso(T0 + MIN), closed_at: null, head: { ref: 'claude/x', sha: SHA, repo: { full_name: REPO } }, base: { ref: 'main' }, ...over,
});
// GitHub as the hub reads it: the PR list, the branches that exist, nothing else.
// A branch is the time of its last commit, or { at, sha }. `compare` answers "base...head" with GitHub's status.
const github = ({ pulls = [], branches = {}, fail = null, compare = () => 'diverged' } = {}) => ({
  get(p) {
    if (fail) throw new Error(`gh api ${p} failed: ${fail}`);
    if (/\/pulls\?/.test(p)) return p.includes('&head=') ? pulls.filter((x) => p.endsWith(encodeURIComponent(`acme:${x.head.ref}`))) : pulls;
    if (/\/pulls\/\d+$/.test(p)) return { mergeable_state: 'blocked' };
    const b = /\/branches\/(.+)$/.exec(p);
    if (b) { const at = branches[decodeURIComponent(b[1])]; return at ? { commit: { sha: at.sha ?? SHA, commit: { committer: { date: iso(at.at ?? at) } } } } : null; }
    const c = /\/compare\/(\w+)\.\.\.(\w+)\?/.exec(p);
    if (c) return { status: compare(c[1], c[2]) };
    return p.includes('matching-refs') ? Object.keys(branches).map((x) => ({ ref: `refs/heads/${x}`, object: { sha: branches[x].sha ?? SHA } })) : [];
  },
});
const world = () => {
  const p = paths(tmpDir());
  const toasts = [];
  let alive = [100];
  const opts = { aliveFn: (pid) => alive.includes(pid), sessionOf: () => null, notify: (_, text) => toasts.push(text) };
  return {
    p, toasts, close: () => { alive = []; },
    poll: (nowMs, api) => pollOnce(p, { api: github(api), nowMs, env: {}, alert: () => {}, autofix: () => ({ sent: false, reason: 'test' }), ...opts }),
    unread: (nowMs) => notifyUnread(p, { nowMs, ...opts }),
    track: (spec = {}, nowMs = T0) => addTrack(p, { kind: 'branch', repo: REPO, branch: 'claude/x', url: LINK, ...spec }, owner, nowMs, {}),
    tracks: () => readJson(p.tracked, []),
    kinds: (sid = 'mine') => readJson(`${p.queues}/${sid}.json`, []).map((e) => e.kind),
  };
};

test('failed polls around a long sleep, and any time offline or signed out, never end the track of an open session', async () => {
  for (const fail of ['gh: Not Found (HTTP 404)', 'error connecting to api.github.com', 'gh: Bad credentials (HTTP 401)']) {
    const w = world();
    w.track();
    await w.poll(T0 + 3 * MIN);
    await w.poll(T0 + 5 * MIN, { fail });
    await w.poll(T0 + 60 * HOUR, { fail });
    assert.equal(w.tracks()[0].active, true, fail);
    assert.deepEqual(w.kinds(), []);
  }
  const w = world();
  w.track();
  let res;
  for (let i = 0; i < 40; i += 1) res = await w.poll(T0 + i * HOUR, { fail: 'error connecting to api.github.com' });
  assert.equal(w.tracks()[0].active, true);
  assert.deepEqual(w.kinds(), [], 'being offline is no urgent event');
  assert.match(res.errors[REPO], /error connecting/);
});

test('a repository answered 404 for a day ends the track; a signed-out gh is told once', async () => {
  const w = world();
  w.track();
  for (let i = 0; i <= 24 * 6; i += 1) await w.poll(T0 + i * 10 * MIN, { fail: 'gh: Not Found (HTTP 404)' });
  assert.equal(w.tracks()[0].active, false);
  assert.deepEqual(w.kinds(), ['error', 'error']);
  const s = world();
  s.track();
  for (let i = 0; i < 40; i += 1) await s.poll(T0 + i * HOUR, { fail: 'gh: Bad credentials (HTTP 401)' });
  assert.equal(s.tracks()[0].active, true);
  assert.deepEqual(s.kinds(), ['error']);
});

test('with the local session gone, a track GitHub never answers for ends; one whose session is back goes on', async () => {
  for (const fail of ['error connecting to api.github.com', 'To get started with GitHub CLI, please run: gh auth login', 'spawnSync gh ENOENT', 'gh: Server Error (HTTP 502)']) {
    const run = async (spec, hours, leave = 0) => {
      const w = world();
      w.track(spec);
      for (let i = 0; i <= hours * 12; i += 1) { if (i === leave * 12) w.close(); await w.poll(T0 + i * SLOW_POLL_MS, { fail }); }
      return w;
    };
    const alone = ERROR_ALONE_MS / HOUR;
    assert.equal((await run({}, alone - 1)).tracks()[0].active, true, fail);
    assert.equal((await run({}, alone)).tracks()[0].active, false, fail);
    assert.equal((await run({}, alone + 10, 20)).tracks()[0].active, true, 'the time the session was open does not count');
    const watch = (await run({ kind: 'repo', branch: '', url: '', discover: true }, PARK_REPO_AFTER_MS / HOUR)).tracks()[0];
    assert.deepEqual([watch.active, watch.view.state], [false, 'parked'], fail);
  }
});

// The daemon loop itself, 5 s of its clock per tick, until `stopAt` or its own exit.
const daemon = async (w, { fail, stopAt, onPoll = () => {} }) => {
  let nowMs = T0;
  const polls = [];
  const poll = (p, o) => { polls.push(o.nowMs - T0); onPoll(polls.length, o.nowMs); return w.poll(o.nowMs, { fail }); };
  await cmdDaemon(w.p, { tickMs: 1, poll, now: () => { nowMs += 2500; if (nowMs - T0 >= stopAt) writeJson(`${w.p.dir}/stop`, { at: nowMs }); return nowMs; } });
  return { polls, ranMs: nowMs - T0 };
};

test('the hub looks at a failing repository once per round, and early only for a new track', async () => {
  for (const fail of ['spawnSync gh ENOENT', 'please run: gh auth login', 'error connecting to api.github.com', 'gh: Not Found (HTTP 404)']) {
    const w = world();
    w.track();
    const { polls } = await daemon(w, { fail, stopAt: 11 * MIN, onPoll: (n, nowMs) => { if (n === 3) w.track({ branch: 'claude/y', repo: 'acme/z' }, nowMs); } });
    const gaps = polls.slice(1).map((at, i) => at - polls[i]);
    assert.ok(gaps.length >= 5, fail);
    assert.ok(gaps[2] <= 15_000, `the new track waited ${gaps[2]} ms`);
    assert.ok(gaps.every((g, i) => i === 2 || g >= POLL_MS), `${fail}: ${gaps}`);
  }
});

test('the hub leaves when idle, also with an unread event of a track whose notifications were turned off', async () => {
  const w = world();
  w.track();
  await w.poll(T0 + MIN, { pulls: [pull({ state: 'closed', merged_at: iso(T0 + MIN), closed_at: iso(T0 + MIN) })] });
  assert.equal(w.unread(T0 + 2 * MIN), 1);
  writeJson(w.p.tracked, w.tracks().map((t) => ({ ...t, notify: false })));
  assert.equal(w.unread(T0 + 2 * MIN), 0);
  writeJson(`${w.p.queues}/mine.json`, readJson(`${w.p.queues}/mine.json`, []).map((e) => ({ ...e, toastDue: true })));
  const { ranMs } = await daemon(w, { stopAt: 5 * HOUR });
  assert.ok(ranMs < HOUR, `still there after ${ranMs / MIN} min`);
  assert.equal(w.toasts.length, 0);
});

test('a link-only track does not take the PR its session finished before the track', async () => {
  const merged = { number: 7, state: 'closed', merged_at: iso(T0 - 2 * HOUR), closed_at: iso(T0 - 2 * HOUR), created_at: iso(T0 - 3 * HOUR), updated_at: iso(T0 - 2 * HOUR) };
  const w = world();
  w.track({ branch: '' });
  await w.poll(T0 + 2 * MIN, { pulls: [pull(merged)], branches: { 'claude/x': T0 } });
  assert.deepEqual([w.tracks()[0].active, w.tracks()[0].branch, w.kinds()], [true, '', []]);
  await w.poll(T0 + 30 * MIN, { pulls: [pull({ number: 8 }), pull(merged)], branches: { 'claude/x': T0 } });
  assert.deepEqual([w.tracks()[0].active, w.tracks()[0].branch, w.kinds()], [true, 'claude/x', ['pr-opened']]);
  const quick = world(); // opened and merged between two looks
  quick.track({ branch: '' });
  await quick.poll(T0 + 30 * MIN, { pulls: [pull({ state: 'closed', merged_at: iso(T0 + 5 * MIN), closed_at: iso(T0 + 5 * MIN) })] });
  assert.ok(quick.kinds().includes('merged'));
});

test('a session tracked by its link follows the branch of its PR, however late', async () => {
  const w = world();
  w.track({ branch: '' });
  await w.poll(T0 + 20 * MIN, { pulls: [pull({ body: 'someone else' })] });
  assert.deepEqual([w.tracks()[0].active, w.tracks()[0].branch], [true, '']);
  const later = { pulls: [pull({ created_at: iso(T0 + 100 * MIN), updated_at: iso(T0 + 100 * MIN) })], branches: { 'claude/x': T0 + 100 * MIN } };
  await w.poll(T0 + 101 * MIN, later);
  await w.poll(T0 + 103 * MIN, later);
  assert.equal(w.tracks()[0].branch, 'claude/x');
  assert.deepEqual(w.kinds(), ['pr-opened']);
});

test('no PR ever: the link-only track ends with an event; with no link it ends quietly', async () => {
  const w = world();
  w.track({ branch: '' });
  await w.poll(T0 + ABANDON_MS - MIN);
  assert.deepEqual([w.tracks()[0].active, w.kinds().length], [true, 0], 'and no no-push: its branch cannot be seen');
  await w.poll(T0 + ABANDON_MS);
  assert.deepEqual([w.tracks()[0].active, w.kinds()], [false, ['abandoned']]);
  const n = world();
  n.track({ branch: '', url: '' });
  await n.poll(T0 + 16 * MIN);
  assert.deepEqual([n.tracks()[0].active, n.kinds()], [false, []]);
});

test('a link-only track and another track of the same branch end up as one', async () => {
  const api = { pulls: [pull()], branches: { 'claude/x': T0 } };
  const hand = world();
  hand.track({ branch: '' });
  hand.track({ url: '' }, T0 + 1);
  await hand.poll(T0 + 5 * MIN, api);
  assert.deepEqual(hand.tracks().map((t) => [t.branch, t.active]), [['', false], ['claude/x', true]]);
  const found = world();
  found.track({ branch: '' });
  found.track({ url: '', discoveredBy: 'w1' }, T0 + 1);
  await found.poll(T0 + 5 * MIN, api);
  assert.deepEqual(found.tracks().map((t) => [t.branch, t.active]), [['claude/x', true], ['claude/x', false]]);
  assert.deepEqual(claimSiblings(found.p, REPO, { prs: {} }), []);
});

test('an urgent event left unread for 15 min is shown once on the desktop, also after its track ended', async () => {
  const w = world();
  w.track();
  await w.poll(T0 + 2 * MIN, { pulls: [pull({ state: 'closed', merged_at: iso(T0 + MIN), closed_at: iso(T0 + MIN) })] });
  assert.equal(w.tracks()[0].active, false);
  assert.equal(w.unread(T0 + 10 * MIN), 1, 'the hub must stay for it');
  assert.equal(w.toasts.length, 0);
  assert.equal(w.unread(T0 + 2 * MIN + DEAF_MS), 0);
  assert.match(w.toasts[0], /merged.*not reading cloud news/);
  w.unread(T0 + 5 * HOUR);
  assert.equal(w.toasts.length, 1);
  assert.ok(peekQueue(w.p, 'mine', { nowMs: T0 + 5 * HOUR }).events.every((e) => !('toastDue' in e)));
});

test('a session that closes with an urgent event unread: shown at once; one that read it: nothing', async () => {
  const merged = { pulls: [pull({ state: 'closed', merged_at: iso(T0 + MIN), closed_at: iso(T0 + MIN) })] };
  const w = world();
  w.track();
  await w.poll(T0 + 2 * MIN, merged);
  w.close();
  w.unread(T0 + 3 * MIN);
  assert.match(w.toasts[0], /has ended/);
  const r = world();
  r.track();
  await r.poll(T0 + 2 * MIN, merged);
  peekQueue(r.p, 'mine', { nowMs: T0 + 3 * MIN });
  assert.equal(r.unread(T0 + 5 * HOUR), 0);
  assert.equal(r.toasts.length, 0);
});

test('no desktop notification for a branch a watch found, with notify off, or twice within the hour', async () => {
  const merged = { pulls: [pull({ state: 'closed', merged_at: iso(T0 + MIN), closed_at: iso(T0 + MIN) })] };
  for (const spec of [{ discoveredBy: 'w1' }, { notify: false }]) {
    const w = world();
    w.track(spec);
    await w.poll(T0 + 2 * MIN, merged);
    assert.equal(w.unread(T0 + 5 * HOUR), 0);
    assert.equal(w.toasts.length, 0);
  }
  const w = world();
  w.track();
  await w.poll(T0 + 2 * MIN, merged);
  writeJson(w.p.tracked, w.tracks().map((t) => ({ ...t, lastToastMs: T0 })));
  assert.equal(w.unread(T0 + 30 * MIN), 1);
  assert.equal(w.unread(T0 + TOAST_EVERY_MS), 0);
  assert.equal(w.toasts.length, 1);
});

test('a silent session sets its account aside for 4 hours, and not when the account pushed today', async () => {
  const w = world();
  w.track();
  await w.poll(T0 + 21 * MIN);
  assert.deepEqual(w.kinds(), ['no-push']);
  assert.ok(setAsideAccounts(w.p, T0 + 22 * MIN).a1);
  assert.deepEqual(setAsideAccounts(w.p, T0 + 21 * MIN + ASIDE_MS), {});
  const q = world();
  q.track({ branch: 'claude/other', repo: 'acme/z', url: '' }, T0 - 2 * HOUR);
  writeJson(q.p.tracked, q.tracks().map((t) => ({ ...t, active: false, endedMs: T0, memo: { sawBranch: true }, view: { pushedMs: T0 - 30 * MIN } })));
  q.track();
  await q.poll(T0 + 21 * MIN);
  assert.deepEqual(q.kinds(), ['no-push']);
  assert.deepEqual(setAsideAccounts(q.p, T0 + 21 * MIN), {});
});

test('a silent session names no cause: the note says what the other sessions of the account show', async () => {
  const noteWith = async (others) => {
    const w = world();
    for (const [i] of others.entries()) w.track({ branch: `claude/o${i}`, repo: 'acme/z', url: '' }, T0 - 2 * HOUR);
    writeJson(w.p.tracked, w.tracks().map((t, i) => ({ ...t, ...others[i] })));
    w.track();
    await w.poll(T0 + 21 * MIN, { branches: Object.fromEntries(others.flatMap((o, i) => (o.active === false || o.gone ? [] : [[`claude/o${i}`, o.view.pushedMs]]))) });
    const e = readJson(`${w.p.queues}/mine.json`, []).find((x) => x.kind === 'no-push');
    assert.match(e.note, /cause is unknown/);
    assert.doesNotMatch(e.note, /most often|probably|lapsed/i);
    assert.equal(Boolean(setAsideAccounts(w.p, T0 + 22 * MIN).a1), e.account_set_aside);
    return e;
  };
  const pushed = (ms, over = {}) => ({ memo: { sawBranch: true }, view: { pushedMs: ms }, ...over });
  const quiet = await noteWith([pushed(T0 - 3 * MIN), pushed(T0 - 4 * MIN)]);
  assert.match(quiet.note, /last commit or new PR of another session of account a1 was 24 min ago, and nothing since this one started, although 2 more are tracked as running: a usage limit/);
  assert.equal(quiet.account_set_aside, false);
  assert.match((await noteWith([pushed(T0 + 10 * MIN)])).note, /11 min ago, after this one started: look at this session and its repository first/);
  assert.match((await noteWith([pushed(T0 - 5 * HOUR, { active: false, endedMs: T0 })])).note, /5 h ago: its GitHub connection worked then/);
  assert.match((await noteWith([pushed(T0 - 5 * HOUR, { gone: true })])).note, /5 h ago: its GitHub connection worked then/);
  for (const others of [[], [pushed(T0 - 30 * HOUR)], [pushed(T0 - MIN, { discoveredBy: 'x' })]]) {
    const e = await noteWith(others);
    assert.equal(e.account_set_aside, true);
    assert.match(e.note, /No other session of account a1 pushed in the last 24 hours.*connect-github.*is set aside/);
  }
});

test('a comment or a merge by the local side is no sign that a cloud account can push', async () => {
  const run = async (lastCommitMs, { merged = false, setAsideMs = 0 } = {}) => {
    const w = world();
    w.track({ branch: 'claude/other', url: '' }, T0 - 40 * HOUR);
    w.track();
    if (setAsideMs) writeJson(w.p.accounts, { a1: { sinceMs: setAsideMs, reason: 'no-push' } });
    const touched = iso(T0 + 6 * MIN);
    const other = pull({
      body: '', created_at: iso(lastCommitMs), updated_at: touched, head: { ref: 'claude/other', sha: SHA, repo: { full_name: REPO } },
      ...(merged ? { state: 'closed', merged_at: touched, closed_at: touched } : {}),
    });
    await w.poll(T0 + 3 * MIN, { pulls: [pull({ ...other, updated_at: iso(lastCommitMs), state: 'open', merged_at: null, closed_at: null })], branches: { 'claude/other': lastCommitMs } });
    await w.poll(T0 + 21 * MIN, { pulls: [other], branches: merged ? {} : { 'claude/other': lastCommitMs } });
    return { note: readJson(`${w.p.queues}/mine.json`, []).find((e) => e.kind === 'no-push').note, aside: Boolean(setAsideAccounts(w.p, T0 + 22 * MIN).a1) };
  };
  for (const merged of [false, true]) {
    const recent = await run(T0 - 30 * MIN, { merged });
    assert.match(recent.note, merged ? /was 51 min ago: its GitHub connection worked then/ : /was 51 min ago, and nothing since this one started/);
    assert.doesNotMatch(recent.note, /after this one started/);
    assert.equal(recent.aside, false);
    assert.match((await run(T0 - 30 * HOUR, { merged })).note, /No other session of account a1 pushed in the last 24 hours/);
    assert.equal((await run(T0 - 30 * HOUR, { merged, setAsideMs: T0 + 5 * MIN })).aside, true, 'nor does it bring an account back');
  }
  assert.equal((await run(T0 + 10 * MIN, { setAsideMs: T0 + 5 * MIN })).aside, false, 'a commit does');
});

test('the refusal of an account set aside says the cause is unknown and what to check first', () => {
  const text = asideMessage('a1', { sinceMs: T0, repo: REPO, url: LINK });
  assert.match(text, /cause is unknown\. Look at that session's page first \(a usage limit.*connect-github.*account --ok a1/);
  assert.doesNotMatch(text, /probably|lapsed/);
});

test('the hub checks answers with the key keygen made; a set but unreadable key file is not replaced by it', () => {
  const dir = tmpDir();
  const env = { CLOUD_PILOT_KEY_DIR: dir };
  assert.equal(hubPublicKey(env), null);
  fs.writeFileSync(path.join(dir, 'ed25519-public.pem'), publicPem());
  assert.equal(hubPublicKey(env)?.asymmetricKeyType, 'ed25519');
  assert.equal(hubPublicKey({ ...env, CLOUD_PILOT_ASK_KEY_FINGERPRINT: '0'.repeat(64) }), null);
  assert.equal(hubPublicKey({ ...env, CLOUD_PILOT_ASK_PUBLIC_KEY: path.join(dir, 'none.pem') }), null);
});

test('GitHub remotes in every spelling, and only GitHub', () => {
  const hostname = (h) => ({ 'gh-work': 'github.com', gl: 'gitlab.com' }[h] ?? '');
  for (const r of ['git@github.com:acme/w.git', 'https://github.com/acme/w', 'https://user:tok@github.com/acme/w.git/', 'https://mirror.example/https://github.com/acme/w.git', 'git@github.com-work:acme/w.git',
    'ssh://git@ssh.github.com:443/acme/w.git', 'ssh://git@github.com:22/acme/w.git', 'git@GitHub.com:acme/w.git', 'git@gh-work:acme/w.git', 'gh-work:acme/w', 'ssh://git@gh-work/acme/w']) {
    assert.equal(ghSlug(r, { hostname }), 'acme/w', r);
  }
  assert.equal(ghSlug('git@github.com:123/w.git', { hostname }), '123/w');
  const asked = [];
  for (const r of ['https://notgithub.com/acme/w.git', 'https://mirror.example/https://notgithub.com/acme/w', 'https://github.com.evil.example/acme/w', 'https://github.com-evil.example/acme/w', 'https://gh-work/acme/w', 'git@gl:acme/w.git',
    'C:/acme/w', 'C:\\acme\\w', '/srv/acme/w', '../acme/w', '']) assert.equal(ghSlug(r, { hostname: (h) => { asked.push(h); return hostname(h); } }), '', r);
  assert.deepEqual(asked, ['gl'], 'ssh is asked only for an ssh host');
});

test('doctor: offline, a slow gh and missing tools are named as what they are', () => {
  const p = paths(tmpDir());
  const good = { claude: { path: '/c', prefix: ['/c'] }, terminal: { ok: true }, version: 'v22.0.0' };
  const gh = (auth) => (exe, args) => { if (args[0] === '--version') return 'gh version 2.108.0'; return auth(args); };
  const fail = (stderr, over = {}) => () => { throw Object.assign(new Error('x'), { stderr, status: 1, ...over }); };
  assert.deepEqual(doctor(p, { ...good, exec: gh(() => 'ok') }).problems, []);
  const old = [];
  assert.equal(doctor(p, { ...good, exec: gh((args) => { old.push(args.includes('--active')); if (args.includes('--active')) fail('unknown flag: --active')(); return 'ok'; }) }).ok, true);
  assert.deepEqual(old, [true, false]);
  assert.match(doctor(p, { ...good, exec: gh(fail('Error: Get "https://api.github.com/": proxyconnect tcp: dial tcp 127.0.0.1:9')) }).problems[0], /cannot be reached/);
  let tries = 0;
  assert.match(doctor(p, { ...good, exec: gh(() => { tries += 1; fail('', { code: 'ETIMEDOUT', status: null })(); }) }).problems[0], /slow to answer/);
  assert.equal(tries, 1, 'gh is not killed and started again while it may renew a login');
  assert.match(doctor(p, { ...good, exec: gh(fail('You are not logged into any GitHub hosts.')) }).problems[0], /not signed in/);
  const none = doctor(p, { version: 'v22.0.0', exec: fail('', { code: 'ENOENT', status: null }), claude: { error: 'claude not found' }, terminal: { ok: false, problem: 'Python is required' } });
  assert.equal(none.ok, false);
  assert.equal(none.problems.length, 4);
});

test('the terminal check installs nothing and says what to install', () => {
  const calls = [];
  const exec = (cmd, args) => { calls.push([cmd, ...args].join(' ')); throw new Error('not here'); };
  assert.match(checkTerminal({ env: {}, platform: 'darwin', exec }).problem, /xcode-select/);
  assert.equal(checkTerminal({ env: {}, platform: 'win32', exec }).ok, false);
  assert.ok(!calls.some((c) => /venv|pip/.test(c)));
});

test('a branch the watch found is no session while another tracked branch or the base holds all its commits', async () => {
  const [OLD, NEW, MOVED] = ['b', 'c', 'd'].map((x) => x.repeat(40));
  const shown = (w) => { writeState(w.p, {}, T0); return readJson(w.p.state, {}).rows.filter((r) => r.active).map((r) => r.branch).sort(); };
  const asked = [];
  const compare = (base, head) => { asked.push(`${base}...${head}`); return base === NEW && head === OLD ? 'behind' : 'ahead'; };
  const w = world();
  w.track();
  w.track({ branch: 'claude/x-2', url: '', discoveredBy: 'w1' });
  const at = (sha) => ({ branches: { 'claude/x': { at: T0, sha: NEW }, 'claude/x-2': { at: T0, sha } }, compare });
  await w.poll(T0 + 2 * MIN, at(OLD));
  assert.deepEqual(shown(w), ['claude/x']);
  await w.poll(T0 + 61 * MIN, at(OLD));
  assert.deepEqual(w.kinds(), ['stalled'], 'only of the real session');
  assert.deepEqual(asked, [`HEAD...${OLD}`, `${NEW}...${OLD}`], 'not asked again while the branch stands still');
  await w.poll(T0 + 62 * MIN, { ...at(OLD), pulls: [pull({ state: 'closed', merged_at: iso(T0 + 61 * MIN), closed_at: iso(T0 + 61 * MIN), head: { ref: 'claude/x', sha: NEW, repo: { full_name: REPO } } })] });
  assert.deepEqual(shown(w), [], 'nor when the branch that held it is merged');
  await w.poll(T0 + 63 * MIN, at(MOVED));
  assert.deepEqual(shown(w), ['claude/x-2'], 'a commit of its own makes it a session');

  const base = async (over, how) => { const b = world(); b.track({ url: '', discoveredBy: 'w1', ...over }); await b.poll(T0 + 40 * MIN, { branches: { 'claude/x': T0 }, compare: how }); return shown(b); };
  assert.deepEqual(await base({}, () => 'identical'), []);
  assert.deepEqual(await base({ discoveredBy: undefined }, () => 'identical'), ['claude/x'], 'a session started here is always shown');
  assert.deepEqual(await base({}, () => { throw new Error('gh: Server Error (HTTP 502)'); }), ['claude/x'], 'no answer hides nothing and fails no poll');

  const gone = world();
  gone.track({ url: '', discoveredBy: 'w1' });
  await gone.poll(T0 + 2 * MIN, { branches: { 'claude/x': T0 }, compare: () => 'behind' });
  await gone.poll(T0 + 4 * MIN, {});
  writeState(gone.p, {}, T0 + 4 * MIN);
  assert.deepEqual([gone.kinds(), readJson(gone.p.state, {}).rows], [[], []], 'its deletion is no news either');

  const twins = world();
  for (const branch of ['claude/x', 'claude/y']) twins.track({ branch, url: '', discoveredBy: 'w1' });
  await twins.poll(T0 + 2 * MIN, { branches: { 'claude/x': T0, 'claude/y': T0 } });
  assert.deepEqual(shown(twins), ['claude/x'], 'one of two equal branches');
});

// ---- the commands, as they are run ----

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const cli = () => {
  const dir = tmpDir();
  const env = { ...process.env, CLOUD_PILOT_DIR: dir, CLAUDE_CODE_SESSION_ID: 's1', CLAUDE_PID: String(process.pid) };
  // A live hub on record: the commands start none.
  writeJson(path.join(dir, 'hub.pid'), { pid: process.pid, startedMs: Date.now(), heartbeatMs: Date.now() });
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'cloud-pilot.mjs'), ...args], { env, cwd: dir, encoding: 'utf8', timeout: 20_000 });
  return { dir, env, run, json: (...args) => { const r = run(...args); return { code: r.status, ...JSON.parse(r.stdout) }; } };
};

test('status follows track and untrack at once and keeps what the hub wrote; a wrong id is refused', () => {
  const c = cli();
  writeJson(path.join(c.dir, 'state.json'), { updatedMs: Date.parse('2026-01-02T10:00:00Z'), rows: [], hub: { polledMs: 5 }, errors: { 'a/b': 'gh api repos/a/b/pulls?x failed: spawnSync gh ENOENT' } });
  assert.match(c.run('status').stdout, /2026/);
  const t = c.json('track', '--repo', REPO, '--branch', 'claude/x');
  assert.equal(t.warning, undefined);
  const shown = c.run('status').stdout;
  assert.match(shown, /claude\/x/);
  assert.match(shown, /Error: a\/b: the GitHub CLI \(gh\) was not found/);
  assert.equal(c.json('untrack', '--id', t.id).ok, true);
  assert.match(c.run('status').stdout, /- .*claude\/x.*untracked/);
  assert.equal(c.json('status', '--json').hub !== undefined && readJson(path.join(c.dir, 'state.json')).hub.polledMs, 5);
  for (const args of [['--id', 'nope'], []]) {
    const r = c.json('untrack', ...args);
    assert.deepEqual([r.code, r.ok, typeof r.reason], [1, false, 'string']);
  }
  assert.match(c.json('track', '--repo', REPO).warning, /--branch/);
});

test('status lists first what waits for someone, and says how long a session is silent', () => {
  const c = cli();
  const row = (branch, over) => ({ id: branch, kind: 'branch', repo: REPO, branch, account: 'a1', active: true, state: 'pr', ...over });
  const show = (...rows) => { writeJson(path.join(c.dir, 'state.json'), { updatedMs: Date.now(), rows }); return c.run('status').stdout.trim().split('\n').slice(1); };
  const ready = row('claude/ready', { detail: 'PR #1 · ready to merge' });
  const lines = show(ready, row('claude/draft', { state: 'silent', draft: true, detail: 'PR #2 · silent 2 h 20 min · draft' }), row('claude/red', { ci: 'failure', detail: 'PR #3 · CI failed' }));
  assert.deepEqual(lines.map((l) => /claude\/\w+/.exec(l)?.[0] ?? l), ['Needs attention:', 'claude/draft', 'claude/red', 'Others:', 'claude/ready']);
  assert.match(lines[1], /silent 2 h 20 min/);
  assert.equal(show(ready).length, 1);
});

test('a number that is none is refused with one JSON line, also by hub-wait.sh', { timeout: 60_000 }, () => {
  const c = cli();
  for (const args of [['wait', '--max-min', 'abc'], ['wait', '--settle-sec', '-1'], ['take', '--settle-sec', ''], ['wait-take', '--since', 'x']]) {
    const r = c.json(...args);
    assert.deepEqual([r.code, r.status], [1, 'usage'], args.join(' '));
  }
  for (const args of [['--max-min', 'abc'], ['--max-min'], ['--settle-sec', '1.5']]) {
    const r = spawnSync('bash', [path.join(ROOT, 'hub', 'hub-wait.sh').replace(/\\/g, '/'), ...args], { env: c.env, encoding: 'utf8', timeout: 20_000 });
    assert.deepEqual([r.status, JSON.parse(r.stdout).status], [1, 'usage'], args.join(' '));
  }
});
