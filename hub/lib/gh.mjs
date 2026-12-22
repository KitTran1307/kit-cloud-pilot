// GitHub REST GETs through the gh CLI with ETag caching: an unchanged resource answers 304, which GitHub does not
// count against the rate limit. The cache keeps the last body per path, so a 304 returns it.
import { execFileSync } from 'node:child_process';
import { readJson, writeJson } from './store.mjs';
import { resolveExe, safeCwd } from './exe.mjs';
import { sessionFromBody } from './send.mjs';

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

function runGh(args, token) {
  try {
    const env = token ? { ...process.env, GH_TOKEN: token } : process.env;
    return { out: execFileSync(resolveExe('gh'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: token ? 60_000 : GH_AUTH_TIMEOUT_MS, windowsHide: true, maxBuffer: 1 << 26, env, cwd: safeCwd() }) };
  } catch (err) {
    // A timeout, overflowed buffer or kill leaves a cut-off body: flagged so it is never read as an answer.
    return { out: String(err.stdout ?? ''), err: String(err.stderr || err.message), broken: Boolean(err.killed || err.signal || err.code === 'ETIMEDOUT' || err.code === 'ENOBUFS') };
  }
}

// The repo owner's own gh login when it is one of the logged-in accounts (gh can hold several), else the active one.
// The token stays in this process (passed to gh as GH_TOKEN), never written or logged.
// Kept only this long: a token of an expiring login dies within hours, and a login added later is picked up.
const TOKEN_KEEP_MS = 10 * 60_000;

// tokenFor(owner) -> token or null; tokenFor.drop(owner) forgets it, so the next call asks gh again.
export function makeTokenFor({ exec = execFileSync, now = Date.now } = {}) {
  const cache = new Map();
  const tokenFor = (owner) => {
    if (!owner) return null;
    const key = owner.toLowerCase();
    const hit = cache.get(key);
    if (!hit || now() - hit.at > TOKEN_KEEP_MS) {
      let token = null;
      try {
        token = String(exec(resolveExe('gh'), ['auth', 'token', '--user', owner], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: GH_AUTH_TIMEOUT_MS, cwd: safeCwd() })).trim() || null;
      } catch (err) {
        // Not a logged-in account: the active one is used. gh too slow to answer: the token it gave before still counts.
        if (err?.code === 'ETIMEDOUT') token = hit?.token ?? null;
      }
      cache.set(key, { token, at: now() });
    }
    return cache.get(key).token;
  };
  tokenFor.drop = (owner) => { cache.delete(String(owner).toLowerCase()); };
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
// poll.mjs reads; of the body its first line (the status line) and the session link at its end.
const isPrList = (path) => /^repos\/[^/]+\/[^/]+\/pulls\?/.test(path);
const pickPrBody = (body) => {
  const first = String(body ?? '').split('\n').find((l) => l.trim()) ?? '';
  const session = sessionFromBody(body);
  return first.slice(0, 1000) + (session ? `\n${session.url}` : '');
};
const pickPr = (p) => ({
  number: p.number, state: p.state, draft: p.draft, html_url: p.html_url, title: p.title, body: pickPrBody(p.body),
  user: { login: p.user?.login }, merged_at: p.merged_at, merge_commit_sha: p.merge_commit_sha,
  created_at: p.created_at, updated_at: p.updated_at, closed_at: p.closed_at,
  head: { ref: p.head?.ref, sha: p.head?.sha, repo: p.head?.repo ? { full_name: p.head.repo.full_name } : null }, base: { ref: p.base?.ref },
});
const pick = (path, b) => (isCompare(path) ? pickCompare(b) : isPrList(path) && Array.isArray(b) ? b.map(pickPr) : b);
const blip = (res, err) => [502, 503, 504].includes(res.status) || (!res.status && /error connecting/i.test(err ?? ''));
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// makeApi(etagFile) -> { get(path, { notFound }) -> parsed JSON, stats }. A 404 answers null, or throws with
// { notFound: 'throw' } (a repo-level read: 404 there means no access, never "nothing there"). Other failures throw.
export function makeApi(etagFile, { run = runGh, save = true, tokenFor = () => null, now = Date.now, onCall = () => {}, sleep = sleepSync } = {}) {
  const cache = readJson(etagFile, {}, { cache: true });
  const stats = { calls: 0, notModified: 0, fetched: 0 };
  let dirty = false;
  // One gh run as the login that owns the path. A 401 on a kept token (expired, or renewed by gh meanwhile): once more
  // with a fresh one. onCall runs before each step that may take minutes, so the hub's heartbeat never looks dead.
  const call = (args, path) => {
    const owner = ownerOf(path);
    for (let again = false; ; again = true) {
      onCall();
      const token = tokenFor(owner);
      onCall();
      const r = run(args, token);
      if (again || !token || r.broken || !(/^HTTP\/[\d.]+ 401/.test(r.out ?? '') || /HTTP 401/.test(r.err ?? ''))) return r;
      tokenFor.drop?.(owner);
    }
  };
  return {
    stats,
    get(path, { notFound = 'null' } = {}) {
      stats.calls += 1;
      const hit = cache[path];
      const args = ['api', '-i', path];
      if (hit?.etag) args.push('-H', `If-None-Match: ${hit.etag}`);
      let { out, err, broken } = call(args, path);
      let res = parseInclude(out);
      if (!broken && blip(res, err)) {
        sleep(RETRY_MS);
        ({ out, err, broken } = call(args, path));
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
    del(path) {
      const { err } = call(['api', '-X', 'DELETE', path], path);
      if (err && !/HTTP 422|HTTP 404/.test(err)) throw new Error(`gh api DELETE ${path} failed: ${err.trim().split('\n')[0]}`);
    },
    flush() {
      const cut = now() - ETAG_KEEP_MS;
      for (const [k, v] of Object.entries(cache)) if ((v.used ?? 0) < cut) { delete cache[k]; dirty = true; }
      if (dirty && save) writeJson(etagFile, cache);
      dirty = false;
    },
    // Read a branch tip sha without the cache (right before a delete).
    tipSha(repo, branch) {
      const { out } = call(['api', `repos/${repo}/branches/${branch.split('/').map(encodeURIComponent).join('%2F')}`, '--jq', '.commit.sha'], `repos/${repo}/`);
      const sha = String(out ?? '').trim();
      return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : ''; // a deleted branch prints an error body or "null"
    },
  };
}
