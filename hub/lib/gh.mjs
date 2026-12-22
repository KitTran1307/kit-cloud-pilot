// GitHub REST GETs through the gh CLI with ETag caching: an unchanged resource answers 304, which GitHub does not
// count against the rate limit. The cache keeps the last body per path, so a 304 returns it.
import { readJson, writeJson } from './store.mjs';
import { makeSlots, runAsync } from './exe.mjs';
import { sessionFromBody } from './send.mjs';
import { followUpText } from './followup.mjs';

// gh may renew an expiring login (2.103+) inside any call that uses its own stored login, and a kill half way can lose
// that login: such calls get as long as gh itself may take (60 s for its lock, 120 s for the exchange).
export const GH_AUTH_TIMEOUT_MS = 200_000;

export function parseInclude(raw) {
  // `gh api -i` prints the status line and headers, a blank line, then the body.
  const text = String(raw).replace(/\r/g, '');
  const cut = text.indexOf('\n\n');
  const head = cut >= 0 ? text.slice(0, cut) : text;
  const body = cut >= 0 ? text.slice(cut + 2) : '';
  const status = Number((head.match(/^HTTP\/[\d.]+ (\d{3})/) || [])[1] || 0);
  const etag = (head.match(/^etag:\s*(.+)$/im) || [])[1]?.trim() || '';
  return { status, etag, body };
}

// Starting gh is most of what a read costs on a busy machine, so reads run side by side, but only this many: each is a
// process of some 40 MB. One look asks a repository's PR list alone first, so one that does not answer holds one slot.
export const GH_AT_ONCE = 6;
const slots = makeSlots(GH_AT_ONCE);

async function runGh(args, token) {
  try {
    const env = token ? { ...process.env, GH_TOKEN: token } : process.env;
    return { out: await slots(() => runAsync('gh', args, { timeout: token ? 60_000 : GH_AUTH_TIMEOUT_MS, env })) };
  } catch (err) {
    // A timeout, overflowed buffer or kill leaves a cut-off body: flagged so it is never read as an answer.
    const cut = Boolean(err.killed || err.signal || err.code === 'ETIMEDOUT');
    return { out: String(err.stdout ?? ''), err: String((cut ? '' : err.stderr) || err.message), broken: cut };
  }
}

// The repo owner's own gh login when it is one of the logged-in accounts (gh can hold several), else the active one.
// The token stays in this process (passed to gh as GH_TOKEN), never written or logged.
// Kept only this long: a token of an expiring login dies within hours, and a login added later is picked up.
const TOKEN_KEEP_MS = 10 * 60_000;

// await tokenFor(owner) -> token or null; tokenFor.drop(owner, token) forgets that token, so the next call asks gh again
// (one that another read renewed meanwhile stays). Reads that need the same login at once share one gh run.
export function makeTokenFor({ exec = (...run) => slots(() => runAsync(...run)), now = Date.now } = {}) {
  const cache = new Map();
  const asking = new Map();
  const ask = async (owner, key) => {
    let token = null;
    try {
      token = String(await exec('gh', ['auth', 'token', '--user', owner], { timeout: GH_AUTH_TIMEOUT_MS })).trim() || null;
    } catch (err) {
      // Not a logged-in account: the active one is used. gh too slow to answer: the token it gave before still counts.
      if (err?.code === 'ETIMEDOUT') token = cache.get(key)?.token ?? null;
    }
    cache.set(key, { token, at: now() });
    asking.delete(key);
    return token;
  };
  const tokenFor = async (owner) => {
    if (!owner) return null;
    const key = owner.toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.at <= TOKEN_KEEP_MS) return hit.token;
    if (!asking.has(key)) asking.set(key, ask(owner, key));
    return asking.get(key);
  };
  tokenFor.drop = (owner, token) => { const key = String(owner).toLowerCase(); if (cache.get(key)?.token === token) cache.delete(key); };
  return tokenFor;
}

const OFFLINE_RE = /error connecting|\bdial\b|proxyconnect|proxy error|time(?:d[ -]?)? ?out|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONN|no such host|\blookup\b|connection re(?:set|fused)|unreachable|\bEOF\b|TLS handshake|deadline exceeded/i;
export const isOffline = (text) => OFFLINE_RE.test(String(text));

// What a failed read means: 'login' (signed out, an expired token), 'denied' (no access, or the repository is gone),
// 'github' (GitHub answered with another error), 'no-gh', 'offline' (no answer at all) or 'other'.
export function errorKind(message) {
  const m = String(message).replace(/^gh api (?:DELETE )?\S+ failed: /, ''); // the path may hold any word
  if (/HTTP 401|gh auth login/i.test(m)) return 'login';
  if (/HTTP 40[34]|: 404 \(/.test(m)) return 'denied';
  if (/HTTP [45]\d\d/.test(m)) return 'github';
  if (/ENOENT/.test(m)) return 'no-gh';
  return isOffline(m) ? 'offline' : 'other';
}

const ownerOf = (path) => (String(path).match(/^repos\/([^/]+)\//) || [])[1] || '';
export const ETAG_KEEP_MS = 3 * 24 * 3600_000; // cache entries unused this long are dropped at flush
export const CACHE_MAX_BODY = 256 * 1024; // larger answers are not kept in the ETag cache
export const RETRY_MS = 2000;
// compare answers can carry 200 KB of files; callers read only these fields
const isCompare = (path) => /^repos\/[^/]+\/[^/]+\/compare\//.test(path);
const pickCompare = (b) => (b && typeof b === 'object' ? { status: b.status, ahead_by: b.ahead_by, behind_by: b.behind_by } : b);
// One pull request of a list is about 20 KB, so a page of 50 passed CACHE_MAX_BODY and was downloaded on every poll. Kept: the fields
// poll.mjs reads; of the body its first line (the status line), its follow-ups and the session link at its end.
const isPrList = (path) => /^repos\/[^/]+\/[^/]+\/pulls\?/.test(path);
const pickPrBody = (body) => {
  const first = String(body ?? '').split('\n').find((l) => l.trim()) ?? '';
  const session = sessionFromBody(body);
  const next = followUpText(body);
  return first.slice(0, 1000) + (next ? `\n${next}` : '') + (session ? `\n${session.url}` : '');
};
const pickPr = (p) => ({
  number: p.number, state: p.state, draft: p.draft, html_url: p.html_url, title: p.title, body: pickPrBody(p.body),
  user: { login: p.user?.login }, merged_at: p.merged_at, merge_commit_sha: p.merge_commit_sha,
  created_at: p.created_at, updated_at: p.updated_at, closed_at: p.closed_at,
  head: { ref: p.head?.ref, sha: p.head?.sha, repo: p.head?.repo ? { full_name: p.head.repo.full_name } : null }, base: { ref: p.base?.ref },
});
const pick = (path, b) => (isCompare(path) ? pickCompare(b) : isPrList(path) && Array.isArray(b) ? b.map(pickPr) : b);
const blip = (res, err) => [502, 503, 504].includes(res.status) || (!res.status && isOffline(err ?? ''));
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// makeApi(etagFile) -> { await get(path, { notFound }) -> parsed JSON, stats }. A 404 answers null, or throws with
// { notFound: 'throw' } (a repo-level read: 404 there means no access, never "nothing there"). Other failures throw.
export function makeApi(etagFile, { run = runGh, save = true, tokenFor = () => null, now = Date.now, sleep = pause } = {}) {
  const cache = readJson(etagFile, {}, { cache: true });
  const stats = { calls: 0, notModified: 0, fetched: 0 };
  let dirty = false;
  // One gh run as the login that owns the path. A 401 on a kept token (expired, or renewed by gh meanwhile): once more
  // with a fresh one.
  const call = async (args, path) => {
    const owner = ownerOf(path);
    for (let again = false; ; again = true) {
      const token = await tokenFor(owner);
      const r = await run(args, token);
      if (again || !token || r.broken || !(/^HTTP\/[\d.]+ 401/.test(r.out ?? '') || /HTTP 401/.test(r.err ?? ''))) return r;
      tokenFor.drop?.(owner, token);
    }
  };
  return {
    stats,
    async get(path, { notFound = 'null' } = {}) {
      stats.calls += 1;
      const hit = cache[path];
      const args = ['api', '-i', path];
      if (hit?.etag) args.push('-H', `If-None-Match: ${hit.etag}`);
      let { out, err, broken } = await call(args, path);
      let res = parseInclude(out);
      if (!broken && blip(res, err)) {
        await sleep(RETRY_MS);
        ({ out, err, broken } = await call(args, path));
        res = parseInclude(out);
      }
      if (broken) throw new Error(`gh api ${path} failed: ${(err || 'gh did not finish').trim().split('\n')[0]}`);
      if (res.status === 304 && hit) {
        stats.notModified += 1;
        if (now() - (hit.used ?? 0) > 3600_000) { hit.used = now(); dirty = true; } // coarse: no rewrite on every 304
        return pick(path, hit.body);
      }
      if (res.status === 404) {
        if (notFound === 'throw') throw new Error(`gh api ${path}: 404 (no access with the ${ownerOf(path)} login, or the repo is gone)`);
        return null;
      }
      if (res.status >= 200 && res.status < 300) {
        if (err) throw new Error(`gh api ${path} failed: ${err.trim().split('\n')[0]}`);
        stats.fetched += 1;
        const body = pick(path, res.body.trim() ? JSON.parse(res.body) : null);
        // A large answer (say a page of long comments someone flooded a public PR with) is used but not cached, so
        // the cache file the hub rewrites stays small.
        if (res.etag && JSON.stringify(body ?? null).length <= CACHE_MAX_BODY) { cache[path] = { etag: res.etag, body, used: now() }; dirty = true; }
        else if (cache[path]) { delete cache[path]; dirty = true; }
        return body;
      }
      throw new Error(`gh api ${path} failed: ${(err || `HTTP ${res.status}`).trim().split('\n')[0]}`);
    },
    // Non-cached write (only the merged-branch cleanup uses it).
    async del(path) {
      const { err } = await call(['api', '-X', 'DELETE', path], path);
      if (err && !/HTTP 422|HTTP 404/.test(err)) throw new Error(`gh api DELETE ${path} failed: ${err.trim().split('\n')[0]}`);
    },
    flush() {
      const cut = now() - ETAG_KEEP_MS;
      for (const [k, v] of Object.entries(cache)) if ((v.used ?? 0) < cut) { delete cache[k]; dirty = true; }
      if (dirty && save) writeJson(etagFile, cache);
      dirty = false;
    },
    // Read a branch tip sha without the cache (right before a delete).
    async tipSha(repo, branch) {
      const { out } = await call(['api', `repos/${repo}/branches/${branch.split('/').map(encodeURIComponent).join('%2F')}`, '--jq', '.commit.sha'], `repos/${repo}/`);
      const sha = String(out ?? '').trim();
      return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : ''; // a deleted branch prints an error body or "null"
    },
  };
}
