// The hub's pace: one round reads its repositories side by side, a slow or dead one holds up no other, nothing is told twice
// or written by a hub that has left, few calls for what did not change; and how status and doctor show old news.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addTrack, cmdDaemon, doctor, lookAge, pollOnce, statusLines, POLL_MS } from '../hub/hub.mjs';
import { makeSlots } from '../hub/lib/exe.mjs';
import { makeTokenFor } from '../hub/lib/gh.mjs';
import { makeReleases, RELEASE_EVERY_MS } from '../hub/lib/poll.mjs';
import { paths, readJson, writeJson } from '../hub/lib/store.mjs';
import { tmpDir, MIN, T0, iso } from './helpers.mjs';

const owner = { sessionId: 'mine', pid: 100, account: 'a1', repoRoot: '/w' };
const shaOf = (branch) => Buffer.from(branch.padEnd(20, '.')).toString('hex').slice(0, 40).padEnd(40, '0');
const pull = (repo, branch, over = {}) => ({
  number: 7, state: 'open', draft: false, title: 't', html_url: 'u', body: '', user: { login: 'me' }, merged_at: null, created_at: iso(T0 + MIN),
  updated_at: iso(T0 + MIN), closed_at: null, head: { ref: branch, sha: shaOf(branch), repo: { full_name: repo } }, base: { ref: 'main' }, ...over,
});
// GitHub for several repositories: { 'acme/a': { pulls, branches } }. `wait(repo)` may return a promise the answer waits for.
const github = (repos, { wait = () => null } = {}) => {
  const calls = [];
  return {
    calls,
    async get(p) {
      calls.push(p);
      const [, repo, rest] = /^repos\/([^/]+\/[^/]+)\/(.*)$/.exec(p);
      await wait(repo);
      const { pulls = [], branches = [] } = repos[repo];
      if (rest.startsWith('pulls?')) return rest.includes('&head=') ? [] : pulls;
      if (rest.startsWith('pulls/')) return { mergeable_state: 'blocked' };
      if (rest.startsWith('git/matching-refs')) return branches.map((b) => ({ ref: `refs/heads/${b}`, object: { sha: shaOf(b) } }));
      if (rest.startsWith('branches/')) { const b = decodeURIComponent(rest.slice(9)); return branches.includes(b) ? { commit: { sha: shaOf(b), commit: { committer: { date: iso(T0) } } } } : null; }
      return [];
    },
  };
};
const world = () => {
  const p = paths(tmpDir());
  const opts = { aliveFn: () => true, sessionOf: () => null, notify: () => {}, alert: () => {}, autofix: () => ({ sent: false }), env: {} };
  return {
    p, opts,
    track: (repo, branch = 'claude/x') => addTrack(p, { kind: 'branch', repo, branch, url: '' }, owner, T0, {}),
    poll: (o) => pollOnce(p, { ...opts, ...o }),
    told: () => readJson(`${p.queues}/mine.json`, []).map((e) => `${e.repo} ${e.kind}`),
  };
};
const gate = () => { let open; const shut = new Promise((r) => { open = r; }); return { shut, open }; };
const until = async (what) => { for (let i = 0; i < 2000 && !what(); i += 1) await new Promise((r) => { setTimeout(r, 2); }); assert.ok(what(), String(what)); };

test('a repository that does not answer holds up no other, is not read twice at once, and its news comes once', { timeout: 60_000 }, async () => {
  const w = world();
  for (const r of ['acme/dead', 'acme/a', 'acme/b']) w.track(r);
  const repos = Object.fromEntries(['acme/dead', 'acme/a', 'acme/b'].map((r) => [r, { pulls: [pull(r, 'claude/x')], branches: ['claude/x'] }]));
  const dead = gate();
  const api = github(repos, { wait: (repo) => (repo === 'acme/dead' ? dead.shut : null) });
  const busy = new Set();
  const seen = [];
  const first = w.poll({ api, busy, nowMs: T0 + 2 * MIN, onLook: (repo) => seen.push(repo) });
  await until(() => seen.length === 2);
  assert.deepEqual(w.told().sort(), ['acme/a pr-opened', 'acme/b pr-opened']);
  const second = await w.poll({ api, busy, nowMs: T0 + 4 * MIN, onLook: (repo) => seen.push(repo) });
  assert.deepEqual([second.errors, seen.filter((r) => r === 'acme/dead')], [{}, []]);
  assert.equal(api.calls.filter((c) => c.includes('acme/dead')).length, 1);
  dead.open();
  await first;
  await w.poll({ api, busy, nowMs: T0 + 6 * MIN });
  assert.deepEqual(w.told().sort(), ['acme/a pr-opened', 'acme/b pr-opened', 'acme/dead pr-opened']);
  assert.deepEqual(Object.keys(readJson(w.p.snapshots, {})).sort(), ['acme/a', 'acme/b', 'acme/dead']);
});

test('a look that cannot be written is made again; the others count', async () => {
  const w = world();
  w.track('acme/a');
  w.track('acme/b');
  const api = github({ 'acme/a': { pulls: [pull('acme/a', 'claude/x')] }, 'acme/b': { pulls: [pull('acme/b', 'claude/x')] } });
  const res = await w.poll({ api, nowMs: T0 + 2 * MIN, onLook: (repo) => { if (repo === 'acme/a') throw new Error('cloud-pilot: lock busy'); } });
  assert.deepEqual([res.broken, res.errors, w.told().length], [1, {}, 2]);
});

test('a second look at branches that did not move asks for no branch by itself', async () => {
  const w = world();
  const branches = Array.from({ length: 6 }, (_, i) => `claude/b${i}`);
  for (const b of branches) w.track('acme/a', b);
  const repos = { 'acme/a': { branches } };
  const api = github(repos);
  await w.poll({ api, nowMs: T0 + 2 * MIN });
  assert.equal(api.calls.filter((c) => c.includes('/branches/')).length, 6);
  api.calls.length = 0;
  await w.poll({ api, nowMs: T0 + 4 * MIN });
  assert.deepEqual(api.calls.map((c) => c.split('/').slice(3).join('/').split('?')[0]), ['pulls', 'git/matching-refs/heads/claude/']);
  repos['acme/a'].branches = branches.slice(1);
  api.calls.length = 0;
  await w.poll({ api, nowMs: T0 + 6 * MIN });
  assert.deepEqual(api.calls.filter((c) => c.includes('/branches/')), ['repos/acme/a/branches/claude%2Fb0'], 'one that left the list is asked for by name');
  assert.equal(readJson(w.p.snapshots, {})['acme/a'].branches['claude/b0'].exists, false);
});

// The daemon over a repository that does not answer, 5 s of its clock per tick.
const daemonWith = (w, api, clock) => cmdDaemon(w.p, { tickMs: 1, poll: (p, o) => pollOnce(p, { ...o, ...w.opts, api: Object.assign(api, { stats: {} }) }), now: () => { clock.ms += 2500; return clock.ms; } });

test('while a repository hangs the hub keeps its heartbeat, its rounds and what it shows; stop is heard, and nothing is written after', async () => {
  const w = world();
  w.track('acme/dead');
  w.track('acme/a');
  const dead = gate();
  const api = github({ 'acme/dead': { pulls: [pull('acme/dead', 'claude/x')] }, 'acme/a': { pulls: [pull('acme/a', 'claude/x')] } }, { wait: (repo) => (repo === 'acme/dead' ? dead.shut : null) });
  const clock = { ms: T0 };
  const run = daemonWith(w, api, clock);
  const looks = () => api.calls.filter((c) => c.startsWith('repos/acme/a/pulls?state=all&per_page=50')).length;
  await until(() => looks() >= 4);
  assert.ok(clock.ms - readJson(w.p.pid, {}).heartbeatMs < MIN);
  assert.ok(looks() <= 1 + (clock.ms - T0) / POLL_MS, 'and no faster than one look per interval');
  assert.deepEqual(w.told(), ['acme/a pr-opened']);
  assert.deepEqual(Object.keys(readJson(w.p.state, {}).hub.looks), ['acme/a']);
  writeJson(`${w.p.dir}/stop`, { at: clock.ms });
  await run;
  dead.open();
  await new Promise((r) => { setTimeout(r, 50); });
  assert.deepEqual(w.told(), ['acme/a pr-opened'], 'the hub that comes next tells it');
  assert.equal(readJson(w.p.snapshots, {})['acme/dead'], undefined);
});

test('a hub whose place was taken writes nothing more', async () => {
  const w = world();
  w.track('acme/a');
  const slow = gate();
  const api = github({ 'acme/a': { pulls: [pull('acme/a', 'claude/x')] } }, { wait: () => slow.shut });
  const run = daemonWith(w, api, { ms: T0 });
  await until(() => api.calls.length > 0);
  writeJson(w.p.pid, { pid: 1, startedMs: T0, heartbeatMs: T0 });
  slow.open();
  await run;
  assert.deepEqual([w.told(), readJson(w.p.snapshots, null), readJson(w.p.pid, {}).pid], [[], null, 1]);
});

test('at most n jobs run at once, in order, also after one fails', async () => {
  const slots = makeSlots(2);
  let now = 0;
  let most = 0;
  const order = [];
  const jobs = Array.from({ length: 7 }, (_, i) => slots(async () => {
    order.push(i); now += 1; most = Math.max(most, now);
    await new Promise((r) => { setTimeout(r, 2); });
    now -= 1;
    if (i === 1) throw new Error('x');
    return i;
  }).catch(() => 'failed'));
  assert.deepEqual(await Promise.all(jobs), [0, 'failed', 2, 3, 4, 5, 6]);
  assert.deepEqual([most, order], [2, [0, 1, 2, 3, 4, 5, 6]]);
});

test('reads that need the same login at once start gh once; a renewed token is not thrown away by a late 401', async () => {
  let runs = 0;
  const tokenFor = makeTokenFor({ exec: async () => { runs += 1; return `T${runs}`; } });
  assert.deepEqual(await Promise.all([tokenFor('acme'), tokenFor('Acme'), tokenFor('acme')]), ['T1', 'T1', 'T1']);
  tokenFor.drop('acme', 'T1');
  assert.equal(await tokenFor('acme'), 'T2');
  tokenFor.drop('acme', 'T1');
  assert.deepEqual([await tokenFor('acme'), runs], ['T2', 2]);
});

test('the release fetch runs beside the looks; its first answer is where the track starts from, a failed one changes nothing', async () => {
  const w = world();
  addTrack(w.p, { kind: 'repo', repo: 'acme/a', releaseTree: '/tree' }, owner, T0, {});
  const api = github({ 'acme/a': {} });
  let state = { main: 'm1', release: 'r', ahead: 1, buildsApps: true };
  let reads = 0;
  const release = makeReleases(async () => { reads += 1; return state; });
  const look = async (min) => { await w.poll({ api, release, nowMs: T0 + min * MIN }); await new Promise((r) => { setTimeout(r, 1); }); };
  await look(0);
  assert.equal(release('/tree', T0)?.main, 'm1');
  await look(2);
  await look(4);
  assert.deepEqual([reads, w.told()], [1, []]);
  state = { error: 'offline' };
  await look(4 + RELEASE_EVERY_MS / MIN);
  await look(6 + RELEASE_EVERY_MS / MIN);
  state = { main: 'm2', release: 'r', ahead: 2, buildsApps: true };
  await look(8 + RELEASE_EVERY_MS / MIN);
  await look(10 + RELEASE_EVERY_MS / MIN);
  await look(12 + RELEASE_EVERY_MS / MIN);
  assert.deepEqual(w.told(), ['acme/a needs-release']);
});

// ---- status and doctor ----

const show = (state, opts) => statusLines(state, opts).join('\n');
const row = (branch, over = {}) => ({ id: branch, kind: 'branch', repo: 'acme/a', branch, account: 'a1', active: true, state: 'pr', detail: 'PR #1', ...over });

test('status and doctor say how old the last complete look is, only when it is older than the interval allows', () => {
  const at = (min, over = {}) => ({ updatedMs: Date.now(), rows: [row('claude/x'), row('claude/y', { repo: 'acme/b' })], hub: { polledMs: Date.now() - min * MIN, intervalMs: POLL_MS, looks: {}, ...over } });
  assert.doesNotMatch(show(at(3)), /ago/);
  assert.match(show(at(6)), /Outdated: the last complete look at GitHub was 6 min ago \(every 2 min is normal\)/);
  assert.doesNotMatch(show(at(6, { intervalMs: 5 * MIN })), /ago/);
  assert.doesNotMatch(show({ ...at(6), rows: [row('claude/x', { active: false })] }), /Outdated/, 'nothing is tracked: nothing is late');
  const one = { looks: { 'acme/a': Date.now() - MIN, 'acme/b': Date.now() - 40 * MIN, 'acme/gone': 5 } };
  const text = show(at(1, one));
  assert.match(text, /Outdated: acme\/b was last read 40 min ago/);
  assert.doesNotMatch(text, /acme\/a was|acme\/gone|complete look/);
  assert.match(show({ ...at(1, one), errors: { 'acme/b': 'gh: HTTP 502' } }), /Error: acme\/b: .*502.* \(last read 40 min ago\)/);
  const hung = { looks: { 'acme/a': Date.now() - MIN, 'acme/b': Date.now() - 6 * MIN } };
  assert.match(show(at(6, hung)), /complete look[^]*Outdated: acme\/b was last read 6 min ago/, 'the one that holds the look back is named');
  assert.equal(lookAge(at(6)).look.late, true);
  const p = paths(tmpDir());
  const good = { claude: { path: '/c', prefix: ['/c'] }, terminal: { ok: true }, version: 'v22.0.0', exec: () => 'gh version 2.108.0' };
  writeJson(p.state, at(6));
  const d = doctor(p, good);
  assert.deepEqual([d.ok, d.problems], [true, []]);
  assert.match(d.note, /6 min ago/);
  writeJson(p.state, at(1));
  assert.equal(doctor(p, good).note, undefined);
  writeJson(p.state, at(1, one));
  assert.equal(doctor(p, good).note, 'acme/b was last read 40 min ago', 'one repository that keeps failing is named too');
  const began = Date.now() - 5000;
  const fresh = { ...at(600, { looks: { 'acme/a': Date.now() - 600 * MIN } }), rows: [row('claude/x', { createdMs: began })] };
  assert.doesNotMatch(show(fresh), /Outdated/, 'a track of a second ago is not late because the last hub ended hours ago');
});

test('status shows what runs first and leaves out rows followed elsewhere; --all shows them', () => {
  const rows = [
    row('claude/done', { active: false, state: 'merged', detail: 'PR #3 merged' }),
    row('', { kind: 'repo', active: false, state: 'parked', detail: 'stopped: the new owner already watches this repository' }),
    row('claude/twin', { active: false, state: 'adopted', detail: 'followed by track 12' }),
    row('', { kind: 'repo', repo: 'acme/alone', active: false, state: 'parked', detail: 'stopped: no local session is watching' }),
    row('claude/run'),
    row('', { kind: 'repo', state: 'repo', detail: 'watching' }),
  ];
  const lines = (opts) => show({ updatedMs: Date.now(), rows }, opts).split('\n').slice(1);
  const short = lines();
  assert.deepEqual(short.map((l) => l[0]), ['*', '*', '-', '-', '2']);
  assert.match(short[0], /claude\/run/);
  assert.match(short.join('\n'), /claude\/done[^]*acme\/alone[^]*2 finished rows followed elsewhere left out \(cloud-pilot status --all\)/);
  assert.doesNotMatch(short.join('\n'), /new owner|claude\/twin/);
  const all = lines({ all: true });
  assert.equal(all.length, 6);
  assert.match(all.join('\n'), /new owner[^]*claude\/twin/);
});
