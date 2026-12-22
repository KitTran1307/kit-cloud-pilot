// GitHub logins that expire (a kept token, a 401), the size of the cached PR list, and what a failed read means.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeApi, makeTokenFor, errorKind, CACHE_MAX_BODY, GH_AUTH_TIMEOUT_MS } from '../hub/lib/gh.mjs';
import { tmpDir } from './helpers.mjs';

const file = () => path.join(tmpDir(), 'etags.json');
const ok = (body) => ({ out: `HTTP/2.0 200 OK\netag: "e1"\n\n${JSON.stringify(body)}` });
const EXPIRED = { out: 'HTTP/2.0 401 Unauthorized\n\n{}', err: 'gh: Bad credentials (HTTP 401)' };

test('a token is asked for again after 10 min, with time for gh to renew it', async () => {
  let clock = 0;
  let token = 'OLD';
  const limits = [];
  const tokenFor = makeTokenFor({ exec: (_, __, o) => { limits.push(o.timeout); return token; }, now: () => clock });
  assert.equal(await tokenFor('Acme'), 'OLD');
  token = 'NEW';
  clock = 9 * 60_000;
  assert.equal(await tokenFor('acme'), 'OLD');
  clock = 11 * 60_000;
  assert.equal(await tokenFor('acme'), 'NEW');
  assert.deepEqual(limits, [GH_AUTH_TIMEOUT_MS, GH_AUTH_TIMEOUT_MS]);
  assert.ok(GH_AUTH_TIMEOUT_MS >= 180_000);
});

test('a 401 reads the token again and tries once more: get, tipSha and del', async () => {
  const calls = [
    async (api) => assert.deepEqual(await api.get('repos/acme/w/pulls/1'), { a: 1 }),
    async (api) => assert.equal(await api.tipSha('acme/w', 'claude/x'), 'c'.repeat(40)),
    (api) => api.del('repos/acme/w/git/refs/heads/claude/x'),
  ];
  for (const use of calls) {
    let token = 'OLD';
    const used = [];
    const tokenFor = makeTokenFor({ exec: () => token });
    await tokenFor('acme');
    token = 'NEW';
    const run = (args, t) => { used.push(t); return t === 'OLD' ? EXPIRED : args.includes('-i') ? ok({ a: 1 }) : { out: args.includes('--jq') ? 'c'.repeat(40) : '' }; };
    await use(makeApi(file(), { run, tokenFor, save: false }));
    assert.deepEqual(used, ['OLD', 'NEW']);
  }
});

test('a 401 that stays is tried twice, and never for gh\'s own login', async () => {
  for (const [exec, n] of [[() => 'T', 2], [() => { throw new Error('no such account'); }, 1]]) {
    let calls = 0;
    const api = makeApi(file(), { run: () => { calls += 1; return EXPIRED; }, tokenFor: makeTokenFor({ exec }), save: false });
    await assert.rejects(api.get('repos/acme/w/pulls/1'), /HTTP 401/);
    assert.equal(calls, n);
  }
});

test('a page of 50 large PRs fits the cache, so the next poll is a 304; what the hub reads is kept', async () => {
  const link = 'https://claude.ai/code/session_ABCDEFGH1234';
  const pr = (n) => ({
    number: n, state: 'open', draft: false, title: 't', html_url: 'u', body: `\nDONE: verified\n${'x'.repeat(20_000)}\n${link}\n`, user: { login: 'me', avatar_url: 'x'.repeat(500) },
    merged_at: null, merge_commit_sha: 's', created_at: 'c', updated_at: 'u', closed_at: null,
    head: { ref: 'claude/x', sha: 'h', repo: { full_name: 'a/b', description: 'x'.repeat(5000) } }, base: { ref: 'main', repo: { x: 1 } },
  });
  const page = Array.from({ length: 50 }, (_, i) => pr(i + 1));
  let n = 0;
  const api = makeApi(file(), { run: () => (n++ ? { out: 'HTTP/2.0 304 Not Modified\n\n', err: 'HTTP 304' } : ok(page)), save: false });
  const p = 'repos/a/b/pulls?state=all&per_page=50';
  const first = await api.get(p);
  assert.ok(JSON.stringify(first).length < CACHE_MAX_BODY / 2);
  assert.deepEqual(await api.get(p), first);
  assert.equal(api.stats.notModified, 1);
  assert.deepEqual(first[0], {
    number: 1, state: 'open', draft: false, title: 't', html_url: 'u', body: `DONE: verified\n${link}`, user: { login: 'me' }, merged_at: null, merge_commit_sha: 's',
    created_at: 'c', updated_at: 'u', closed_at: null, head: { ref: 'claude/x', sha: 'h', repo: { full_name: 'a/b' } }, base: { ref: 'main' },
  });
});

test('what a failed read means, whatever words the repository name holds', () => {
  const of = (text) => errorKind(`gh api repos/acme/proxyconnect-dial/pulls?x failed: ${text}`);
  assert.equal(of('gh: Bad credentials (HTTP 401)'), 'login');
  assert.equal(of('gh: Not Found (HTTP 404)'), 'denied');
  assert.equal(errorKind('gh api repos/a/b/pulls?x: 404 (no access with the a login, or the repo is gone)'), 'denied');
  assert.equal(of('gh: HTTP 502'), 'github');
  assert.equal(of('spawnSync gh ENOENT'), 'no-gh');
  for (const t of ['error connecting to api.github.com', 'Get "https://api.github.com/": dial tcp: lookup api.github.com: no such host', 'spawnSync gh ETIMEDOUT', 'proxyconnect tcp: x']) assert.equal(of(t), 'offline');
  assert.equal(of('something else'), 'other');
});
