// The hub over time: failed polls, sessions tracked by link only, unread events, accounts set aside, the answer key;
// and its commands: status after track/untrack, numbers, doctor, GitHub remotes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addTrack, claimSiblings, cmdDaemon, doctor, ghSlug, hubPublicKey, notifyUnread, peekQueue, pollOnce, DEAF_MS, ERROR_ALONE_MS, PARK_REPO_AFTER_MS, POLL_MS, SLOW_POLL_MS, TOAST_EVERY_MS } from '../hub/hub.mjs';
import { ASIDE_MS, setAsideAccounts } from '../hub/lib/accounts.mjs';
import { ABANDON_MS } from '../hub/lib/events.mjs';
import { paths, readJson, writeJson } from '../hub/lib/store.mjs';
import { checkTerminal } from '../start/runner.mjs';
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
const github = ({ pulls = [], branches = {}, fail = null } = {}) => ({
  get(p) {
    if (fail) throw new Error(`gh api ${p} failed: ${fail}`);
    if (/\/pulls\?/.test(p)) return p.includes('&head=') ? pulls.filter((x) => p.endsWith(encodeURIComponent(`acme:${x.head.ref}`))) : pulls;
    if (/\/pulls\/\d+$/.test(p)) return { mergeable_state: 'blocked' };
    const b = /\/branches\/(.+)$/.exec(p);
    if (b) { const at = branches[decodeURIComponent(b[1])]; return at ? { commit: { sha: SHA, commit: { committer: { date: iso(at) } } } } : null; }
    return p.includes('matching-refs') ? Object.keys(branches).map((x) => ({ ref: `refs/heads/${x}`, object: { sha: SHA } })) : [];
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

test('failed polls around a long sleep, and any time offline or signed out, never end the track of an open session', () => {
  for (const fail of ['gh: Not Found (HTTP 404)', 'error connecting to api.github.com', 'gh: Bad credentials (HTTP 401)']) {
    const w = world();
    w.track();
    w.poll(T0 + 3 * MIN);
    w.poll(T0 + 5 * MIN, { fail });
    w.poll(T0 + 60 * HOUR, { fail });
    assert.equal(w.tracks()[0].active, true, fail);
    assert.deepEqual(w.kinds(), []);
  }
  const w = world();
  w.track();
  const res = Array.from({ length: 40 }, (_, i) => w.poll(T0 + i * HOUR, { fail: 'error connecting to api.github.com' })).at(-1);
  assert.equal(w.tracks()[0].active, true);
  assert.deepEqual(w.kinds(), [], 'being offline is no urgent event');
  assert.match(res.errors[REPO], /error connecting/);
});

test('a repository answered 404 for a day ends the track; a signed-out gh is told once', () => {
  const w = world();
  w.track();
  for (let i = 0; i <= 24 * 6; i += 1) w.poll(T0 + i * 10 * MIN, { fail: 'gh: Not Found (HTTP 404)' });
  assert.equal(w.tracks()[0].active, false);
  assert.deepEqual(w.kinds(), ['error', 'error']);
  const s = world();
  s.track();
  for (let i = 0; i < 40; i += 1) s.poll(T0 + i * HOUR, { fail: 'gh: Bad credentials (HTTP 401)' });
  assert.equal(s.tracks()[0].active, true);
  assert.deepEqual(s.kinds(), ['error']);
});

test('with the local session gone, a track GitHub never answers for ends; one whose session is back goes on', () => {
  for (const fail of ['error connecting to api.github.com', 'To get started with GitHub CLI, please run: gh auth login', 'spawnSync gh ENOENT', 'gh: Server Error (HTTP 502)']) {
    const run = (spec, hours, leave = 0) => {
      const w = world();
      w.track(spec);
      for (let i = 0; i <= hours * 12; i += 1) { if (i === leave * 12) w.close(); w.poll(T0 + i * SLOW_POLL_MS, { fail }); }
      return w;
    };
    const alone = ERROR_ALONE_MS / HOUR;
    assert.equal(run({}, alone - 1).tracks()[0].active, true, fail);
    assert.equal(run({}, alone).tracks()[0].active, false, fail);
    assert.equal(run({}, alone + 10, 20).tracks()[0].active, true, 'the time the session was open does not count');
    const watch = run({ kind: 'repo', branch: '', url: '', discover: true }, PARK_REPO_AFTER_MS / HOUR).tracks()[0];
    assert.deepEqual([watch.active, watch.view.state], [false, 'parked'], fail);
  }
});

// The daemon loop itself, 5 s of its clock per tick, until `stopAt` or its own exit.
const daemon = async (w, { fail, stopAt, onPoll = () => {} }) => {
  let nowMs = T0;
  const polls = [];
  const poll = (p, o) => { polls.push(o.nowMs - T0); onPoll(polls.length, o.nowMs); return { errors: {}, waiters: 0, ...w.poll(o.nowMs, { fail }) }; };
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
  w.poll(T0 + MIN, { pulls: [pull({ state: 'closed', merged_at: iso(T0 + MIN), closed_at: iso(T0 + MIN) })] });
  assert.equal(w.unread(T0 + 2 * MIN), 1);
  writeJson(w.p.tracked, w.tracks().map((t) => ({ ...t, notify: false })));
  assert.equal(w.unread(T0 + 2 * MIN), 0);
  writeJson(`${w.p.queues}/mine.json`, readJson(`${w.p.queues}/mine.json`, []).map((e) => ({ ...e, toastDue: true })));
  const { ranMs } = await daemon(w, { stopAt: 5 * HOUR });
  assert.ok(ranMs < HOUR, `still there after ${ranMs / MIN} min`);
  assert.equal(w.toasts.length, 0);
});

test('a link-only track does not take the PR its session finished before the track', () => {
  const merged = { number: 7, state: 'closed', merged_at: iso(T0 - 2 * HOUR), closed_at: iso(T0 - 2 * HOUR), created_at: iso(T0 - 3 * HOUR), updated_at: iso(T0 - 2 * HOUR) };
  const w = world();
  w.track({ branch: '' });
  w.poll(T0 + 2 * MIN, { pulls: [pull(merged)], branches: { 'claude/x': T0 } });
  assert.deepEqual([w.tracks()[0].active, w.tracks()[0].branch, w.kinds()], [true, '', []]);
  w.poll(T0 + 30 * MIN, { pulls: [pull({ number: 8 }), pull(merged)], branches: { 'claude/x': T0 } });
  assert.deepEqual([w.tracks()[0].active, w.tracks()[0].branch, w.kinds()], [true, 'claude/x', ['pr-opened']]);
  const quick = world(); // opened and merged between two looks
  quick.track({ branch: '' });
  quick.poll(T0 + 30 * MIN, { pulls: [pull({ state: 'closed', merged_at: iso(T0 + 5 * MIN), closed_at: iso(T0 + 5 * MIN) })] });
  assert.ok(quick.kinds().includes('merged'));
});

test('a session tracked by its link follows the branch of its PR, however late', () => {
  const w = world();
  w.track({ branch: '' });
  w.poll(T0 + 20 * MIN, { pulls: [pull({ body: 'someone else' })] });
  assert.deepEqual([w.tracks()[0].active, w.tracks()[0].branch], [true, '']);
  const later = { pulls: [pull({ created_at: iso(T0 + 100 * MIN), updated_at: iso(T0 + 100 * MIN) })], branches: { 'claude/x': T0 + 100 * MIN } };
  w.poll(T0 + 101 * MIN, later);
  w.poll(T0 + 103 * MIN, later);
  assert.equal(w.tracks()[0].branch, 'claude/x');
  assert.deepEqual(w.kinds(), ['pr-opened']);
});

test('no PR ever: the link-only track ends with an event; with no link it ends quietly', () => {
  const w = world();
  w.track({ branch: '' });
  w.poll(T0 + ABANDON_MS - MIN);
  assert.deepEqual([w.tracks()[0].active, w.kinds().length], [true, 0], 'and no no-push: its branch cannot be seen');
  w.poll(T0 + ABANDON_MS);
  assert.deepEqual([w.tracks()[0].active, w.kinds()], [false, ['abandoned']]);
  const n = world();
  n.track({ branch: '', url: '' });
  n.poll(T0 + 16 * MIN);
  assert.deepEqual([n.tracks()[0].active, n.kinds()], [false, []]);
});

test('a link-only track and another track of the same branch end up as one', () => {
  const api = { pulls: [pull()], branches: { 'claude/x': T0 } };
  const hand = world();
  hand.track({ branch: '' });
  hand.track({ url: '' }, T0 + 1);
  hand.poll(T0 + 5 * MIN, api);
  assert.deepEqual(hand.tracks().map((t) => [t.branch, t.active]), [['', false], ['claude/x', true]]);
  const found = world();
  found.track({ branch: '' });
  found.track({ url: '', discoveredBy: 'w1' }, T0 + 1);
  found.poll(T0 + 5 * MIN, api);
  assert.deepEqual(found.tracks().map((t) => [t.branch, t.active]), [['claude/x', true], ['claude/x', false]]);
  assert.deepEqual(claimSiblings(found.p, REPO, { prs: {} }), []);
});

test('an urgent event left unread for 15 min is shown once on the desktop, also after its track ended', () => {
  const w = world();
  w.track();
  w.poll(T0 + 2 * MIN, { pulls: [pull({ state: 'closed', merged_at: iso(T0 + MIN), closed_at: iso(T0 + MIN) })] });
  assert.equal(w.tracks()[0].active, false);
  assert.equal(w.unread(T0 + 10 * MIN), 1, 'the hub must stay for it');
  assert.equal(w.toasts.length, 0);
  assert.equal(w.unread(T0 + 2 * MIN + DEAF_MS), 0);
  assert.match(w.toasts[0], /merged.*not reading cloud news/);
  w.unread(T0 + 5 * HOUR);
  assert.equal(w.toasts.length, 1);
  assert.ok(peekQueue(w.p, 'mine', { nowMs: T0 + 5 * HOUR }).events.every((e) => !('toastDue' in e)));
});

test('a session that closes with an urgent event unread: shown at once; one that read it: nothing', () => {
  const merged = { pulls: [pull({ state: 'closed', merged_at: iso(T0 + MIN), closed_at: iso(T0 + MIN) })] };
  const w = world();
  w.track();
  w.poll(T0 + 2 * MIN, merged);
  w.close();
  w.unread(T0 + 3 * MIN);
  assert.match(w.toasts[0], /has ended/);
  const r = world();
  r.track();
  r.poll(T0 + 2 * MIN, merged);
  peekQueue(r.p, 'mine', { nowMs: T0 + 3 * MIN });
  assert.equal(r.unread(T0 + 5 * HOUR), 0);
  assert.equal(r.toasts.length, 0);
});

test('no desktop notification for a branch a watch found, with notify off, or twice within the hour', () => {
  const merged = { pulls: [pull({ state: 'closed', merged_at: iso(T0 + MIN), closed_at: iso(T0 + MIN) })] };
  for (const spec of [{ discoveredBy: 'w1' }, { notify: false }]) {
    const w = world();
    w.track(spec);
    w.poll(T0 + 2 * MIN, merged);
    assert.equal(w.unread(T0 + 5 * HOUR), 0);
    assert.equal(w.toasts.length, 0);
  }
  const w = world();
  w.track();
  w.poll(T0 + 2 * MIN, merged);
  writeJson(w.p.tracked, w.tracks().map((t) => ({ ...t, lastToastMs: T0 })));
  assert.equal(w.unread(T0 + 30 * MIN), 1);
  assert.equal(w.unread(T0 + TOAST_EVERY_MS), 0);
  assert.equal(w.toasts.length, 1);
});

test('a silent session sets its account aside for 4 hours, and not when the account pushed today', () => {
  const w = world();
  w.track();
  w.poll(T0 + 21 * MIN);
  assert.deepEqual(w.kinds(), ['no-push']);
  assert.ok(setAsideAccounts(w.p, T0 + 22 * MIN).a1);
  assert.deepEqual(setAsideAccounts(w.p, T0 + 21 * MIN + ASIDE_MS), {});
  const q = world();
  q.track({ branch: 'claude/other', repo: 'acme/z', url: '' }, T0 - 2 * HOUR);
  writeJson(q.p.tracked, q.tracks().map((t) => ({ ...t, active: false, endedMs: T0, memo: { sawBranch: true }, view: { pushedMs: T0 - 30 * MIN } })));
  q.track();
  q.poll(T0 + 21 * MIN);
  assert.deepEqual(q.kinds(), ['no-push']);
  assert.deepEqual(setAsideAccounts(q.p, T0 + 21 * MIN), {});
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
