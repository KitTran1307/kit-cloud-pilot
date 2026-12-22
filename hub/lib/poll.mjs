// One look at one repo for every track on it: claude/* PRs (one cached list call), branch tips for tracked branches
// with no PR yet, CI of open PR heads, pending kit-channel asks, and (repo tracks with a release tree) main vs release.
import { setting } from './config.mjs';
import { runAsync } from './exe.mjs';
import {
  pendingQuestions, staleQuestions, stripHidden, displayQuestion, fileNames, isAgentConfigPath, PR_FILES_PAGE, PR_FILES_PAGES,
} from './asks.mjs';
import { sessionFromBody, sessionIdOf } from './send.mjs';
import { parseFollowUps } from './followup.mjs';

const toMs = (iso) => (iso ? Date.parse(iso) : NaN);

// The cloud side accepts an answer given for an earlier commit that the PR head is built on (channel.mjs
// answerOnAncestor), so such an ask is not stale: only a rebase or force-push (compare "diverged" / "behind") is.
// `known` holds the compare status per "answered...head" pair for the current head, carried from the last look (one
// call per new head). Returns { stale, unsure }: unsure when a compare failed and no answered head is known to be an
// ancestor; the ask is then not stale this poll (never a wake on a GitHub error) and is looked at again next poll.
// A 404 (the answered commit is not in the repository) is a known answer: not an ancestor.
async function staleAfterCompare(api, repo, ask, headSha, known) {
  let unsure = false;
  for (const base of ask.answeredHeads ?? [ask.answeredHead]) {
    const key = `${String(base).toLowerCase()}...${headSha.toLowerCase()}`;
    if (!(key in known)) {
      try {
        const res = await api.get(`repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(headSha)}?per_page=1`);
        known[key] = typeof res?.status === 'string' ? res.status.slice(0, 20) : 'none';
      } catch { unsure = true; continue; }
    }
    if (known[key] === 'ahead' || known[key] === 'identical') return { stale: false, unsure: false };
  }
  return { stale: !unsure, unsure };
}

export function ciOf(checkRuns, status) {
  const runs = checkRuns?.check_runs ?? [];
  const states = status?.statuses ?? [];
  if (!runs.length && !states.length) return '';
  if (runs.some((r) => ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(r.conclusion))
    || states.some((s) => ['failure', 'error'].includes(s.state))) return 'failure';
  if (runs.some((r) => r.status !== 'completed') || states.some((s) => s.state === 'pending')) return 'pending';
  return 'success';
}

async function prComments(api, repo, number) {
  const all = [];
  for (let page = 1; page <= 20; page += 1) {
    const rows = await api.get(`repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`) ?? [];
    all.push(...rows);
    if (rows.length < 100) break;
  }
  return all;
}

async function agentConfigCheck(api, repo, number) {
  try {
    const names = [];
    let truncated = true;
    for (let page = 1; page <= PR_FILES_PAGES; page += 1) {
      const rows = await api.get(`repos/${repo}/pulls/${number}/files?per_page=${PR_FILES_PAGE}&page=${page}`) ?? [];
      names.push(...fileNames(rows));
      if (rows.length < PR_FILES_PAGE) { truncated = false; break; }
    }
    const hits = names.filter(isAgentConfigPath).slice(0, 5).map((n) => stripHidden(n).slice(0, 200));
    return { touches_agent_config: truncated || hits.length > 0, ...(hits.length ? { agent_config_files: hits } : {}), ...(truncated ? { agent_config_check: 'truncated' } : {}) };
  } catch {
    return { touches_agent_config: true, agent_config_check: 'failed' };
  }
}

// Release check of a coordinator track (track-repo --release-tree): is the main branch ahead of the release branch
// with changes that need a release? CLOUD_PILOT_RELEASE_BRANCHES="main:release" names the two branches,
// CLOUD_PILOT_RELEASE_PATHS a regular expression of the paths that count (default: every path).
export function releaseSettings(env = process.env) {
  const [main = 'main', release = 'release'] = String(setting('RELEASE_BRANCHES', env) || 'main:release').split(':');
  const ok = (b) => /^[\w.\/-]+$/.test(b) && !b.startsWith('-') && !b.includes('..');
  let paths = null;
  try { const re = setting('RELEASE_PATHS', env); paths = re ? new RegExp(re) : null; } catch { paths = null; }
  return { main: ok(main) ? main : 'main', release: ok(release) ? release : 'release', paths };
}

async function releaseState(tree, env = process.env) {
  const run = async (args) => (await runAsync('git', ['-C', tree, ...args], { timeout: 120_000 })).trim();
  const cfg = releaseSettings(env);
  try {
    await run(['fetch', '-q', 'origin', cfg.main, cfg.release]);
    const ahead = Number(await run(['rev-list', '--count', `origin/${cfg.release}..origin/${cfg.main}`]));
    const files = ahead ? (await run(['diff', '--name-only', `origin/${cfg.release}`, `origin/${cfg.main}`])).split('\n').filter(Boolean) : [];
    return {
      main: await run(['rev-parse', '--short=9', `origin/${cfg.main}`]),
      release: await run(['rev-parse', '--short=9', `origin/${cfg.release}`]),
      ahead,
      buildsApps: files.some((f) => (cfg.paths ? cfg.paths.test(f) : true)),
    };
  } catch (e) {
    return { error: String(e.message).slice(0, 200) };
  }
}

export const CI_SETTLE_MS = 30 * 60_000; // a head with no checks this long after it was first seen has no CI
export const RELEASE_EVERY_MS = 10 * 60_000; // git fetch of the release tree at most this often

// release(tree, nowMs) -> what is known of a release tree now, null at first. The git fetch behind it may take minutes on
// a slow line, so it runs beside the looks and its answer counts at the next one; a failed one is tried again then.
export function makeReleases(read = releaseState) {
  const trees = new Map();
  return (tree, nowMs) => {
    if (!trees.has(tree)) trees.set(tree, { value: null, running: false });
    const e = trees.get(tree);
    if (!e.running && (!e.value || e.value.error || nowMs - e.value.fetchedMs >= RELEASE_EVERY_MS)) {
      e.running = true;
      Promise.resolve(read(tree)).catch((err) => ({ error: String(err?.message ?? err).slice(0, 200) }))
        .then((value) => { e.value = { ...value, fetchedMs: nowMs }; e.running = false; });
    }
    return e.value;
  };
}
export const BY_NAME_EVERY_MS = 10 * 60_000; // a tracked branch's PR looked up by name at most this often
// Which PR of a tracked branch belongs to this track's session. A PR opened after the track registered (minus
// TRACK_GRACE_MS) does; so does an open PR (the session's, tracked late). An older closed/merged PR does only when the
// branch tip is still its head (tracked late, nothing pushed since) or, with the branch gone, when it closed within
// LATE_CLOSE_MS of registering. Otherwise it is an old PR of a reused branch name: it must not end the new track, and
// must never get the new work's branch deleted (cleanup re-checks the tip anyway).
export const TRACK_GRACE_MS = 10 * 60_000;
export const LATE_CLOSE_MS = 24 * 3600_000;

export function currentPr(pr, track, tipSha) {
  if (!pr) return null;
  if (toMs(pr.createdAt) >= (track.createdMs ?? 0) - TRACK_GRACE_MS) return pr;
  if (pr.state === 'open') return pr;
  if (tipSha) return tipSha === pr.headSha ? pr : null;
  return (track.createdMs ?? 0) - toMs(pr.closedAt) <= LATE_CLOSE_MS ? pr : null;
}

// A branch the watch found by itself is no session of its own while every commit of it is already in the default branch
// or in another tracked branch (a superseded copy, or one just created): { [track id]: tip sha }. What was contained
// stays so until the branch moves, also after the other branch is merged and deleted. Of two equal branches the one
// tracked first is the session. `known` holds the answers per pair of commits. An answer GitHub does not give now
// leaves the branch listed, never the poll failed.
const CONTAINED_CALLS = 10; // branches compared with each other per look; the rest wait for the next one
async function containedBranches(api, repo, branchTracks, branches, current, prev, known) {
  const out = {};
  let calls = 0;
  const within = async (base, sha, status) => {
    const key = `${base}...${sha}`;
    let is = prev?.compared?.[key];
    if (is === undefined && (base === 'HEAD' || calls < CONTAINED_CALLS)) {
      if (base !== 'HEAD') calls += 1;
      try { is = (await api.get(`repos/${repo}/compare/${base}...${sha}?per_page=1`))?.status; } catch { /* asked again at the next look */ }
    }
    if (is && base !== 'HEAD') known[key] = is; // HEAD, the default branch, moves
    return status.includes(is);
  };
  const live = branchTracks.filter((t) => branches[t.branch].sha);
  const found = (t) => t.discoveredBy && !t.claimed && !current[t.id];
  const inAnother = async (t, sha, i) => {
    for (const [j, o] of live.entries()) {
      if (o.branch === t.branch) continue;
      if (branches[o.branch].sha === sha ? !found(o) || j < i : await within(branches[o.branch].sha, sha, ['behind'])) return true;
    }
    return false;
  };
  await Promise.all(live.map(async (t, i) => {
    const { sha } = branches[t.branch];
    if (!found(t)) return;
    if (prev?.contained?.[t.id] === sha || await within('HEAD', sha, ['behind', 'identical']) || await inAnother(t, sha, i)) out[t.id] = sha;
  }));
  return out;
}

function prFact(p) {
  const followUps = parseFollowUps(p.body);
  return {
    number: p.number, state: p.state, merged: Boolean(p.merged_at), mergedSha: p.merge_commit_sha ?? null,
    draft: p.draft === true, url: p.html_url, title: stripHidden(String(p.title ?? '')).slice(0, 200),
    flag: stripHidden(String(p.body ?? '').split('\n').find((l) => l.trim()) ?? '').slice(0, 300),
    author: p.user?.login ?? '', headSha: p.head?.sha ?? '', createdAt: p.created_at, closedAt: p.closed_at ?? null,
    updatedMs: toMs(p.updated_at), headRepo: headRepoOf(p), baseRef: typeof p.base?.ref === 'string' ? p.base.ref : '',
    // The cloud session that made the PR, from the link Claude Code ends its body with (an id only, never body text).
    sessionId: sessionFromBody(p.body)?.sessionId ?? '',
    ...(followUps.length ? { followUps } : {}),
  };
}

// GitHub's mergeable_state of one PR ('dirty' = merge conflict); '' when unknown or unreadable. Only the enum word is kept.
async function mergeStateOf(api, repo, number) {
  try {
    const s = (await api.get(`repos/${repo}/pulls/${number}`))?.mergeable_state;
    return typeof s === 'string' && /^[a-z_]{1,30}$/.test(s) ? s : '';
  } catch { return ''; }
}

// A PR closed without GitHub's merge whose head commit is already in its base branch (merged locally and pushed, the
// branch deleted first) counts as merged: `landed`. Read while the close is recent (CLOSE_GRACE_MS: the push to the base
// branch often comes right after the close) and at most LATE_CLOSE_MS after it; then the answer is kept.
export const CLOSE_GRACE_MS = 15 * 60_000;
export async function landedCheck(api, repo, pr, before, nowMs) {
  if (pr.state !== 'closed' || pr.merged || !pr.headSha || !pr.baseRef) return;
  const same = before && before.number === pr.number && before.closedAt === pr.closedAt;
  if (same && (before.landed || before.landedFinal)) { pr.landed = Boolean(before.landed); pr.landedFinal = true; return; }
  const since = nowMs - toMs(pr.closedAt);
  if (!(since <= LATE_CLOSE_MS)) { pr.landedFinal = true; return; }
  try {
    const cmp = await api.get(`repos/${repo}/compare/${encodeURIComponent(pr.baseRef)}...${pr.headSha}?per_page=1`);
    pr.landed = cmp?.status === 'behind' || cmp?.status === 'identical';
  } catch { pr.landed = false; }
  pr.landedFinal = pr.landed || since > CLOSE_GRACE_MS;
  if (pr.landed) { pr.merged = true; pr.mergedSha = null; }
}

// The repository the PR's head branch lives in, lowercase "owner/name"; '' when GitHub gives none (a deleted fork).
const headRepoOf = (p) => (typeof p?.head?.repo?.full_name === 'string' ? p.head.repo.full_name.toLowerCase() : '');
const OUT_OF_WINDOW_KEEP_MS = 7 * 24 * 3600_000; // a repo track forgets closed PRs this long out of the window

// Every claude/* branch of a repository with its tip, in one cached call.
export const claudeRefsPath = (repo) => `repos/${repo}/git/matching-refs/heads/claude/`;
export const claudeRefs = (rows) => (Array.isArray(rows) ? rows : [])
  .map((r) => ({ branch: String(r?.ref ?? '').replace(/^refs\/heads\//, ''), sha: String(r?.object?.sha ?? '') }))
  .filter((r) => r.branch.startsWith('claude/'));

// tracks: the active tracks of this repo. publicKey: kit-channel key (null = no answer verifies).
// also: branches of tracks that ended just now, whose PR is still read when the list holds it (it costs no call).
// prev: this repo's previous snapshot (reused for PRs that did not change). The PR list is read first and alone; what
// does not depend on each other after it is read side by side.
export async function snapshot(api, repo, tracks, { nowMs = Date.now(), publicKey = null, release = () => null, prev = null, also = [] } = {}) {
  const repoKey = repo.toLowerCase();
  // 404 here means no access (wrong login, private repo, renamed): an error, never "no PRs".
  const pulls = await api.get(`repos/${repo}/pulls?state=all&per_page=50&sort=updated&direction=desc`, { notFound: 'throw' }) ?? [];
  const branchTracks = tracks.filter((t) => t.kind === 'branch' && t.branch);
  const watchedBranches = new Set(branchTracks.map((t) => t.branch));
  // Sessions tracked by their link only: their PR is known by the session link in its body.
  const sessions = new Set(tracks.filter((t) => t.kind === 'branch' && !t.branch).map((t) => sessionIdOf(t.url)).filter(Boolean));
  const wholeRepo = tracks.some((t) => t.kind === 'repo');
  const discover = tracks.some((t) => t.kind === 'repo' && t.discover);
  const askAuthors = tracks.find((t) => t.askAuthors?.length)?.askAuthors ?? null;
  const prs = {};
  // Used for the PR list, the by-name lookups and so for discovery too: a PR counts only when its head branch is in
  // this very repository. A fork never does, and neither does a PR whose head repository is gone (GitHub answers
  // head.repo null for a deleted fork): that one cannot be told from a stranger's.
  const take = (p) => {
    const ref = p.head?.ref ?? '';
    // Only a branch name the hub's own rule allows (claude/ + letters, digits, . _ / -, no ..): a name with line or
    // bidi characters never reaches an event, where it would read like trusted text.
    if (!/^claude\/[\w./-]+$/.test(ref) || ref.includes('..') || headRepoOf(p) !== repoKey) return;
    if (prs[ref] && toMs(prs[ref].createdAt) > toMs(p.created_at)) return; // newest PR of the branch
    prs[ref] = prFact(p);
  };
  for (const p of pulls) {
    if (wholeRepo || watchedBranches.has(p.head?.ref) || also.includes(p.head?.ref) || (sessions.size && sessions.has(sessionFromBody(p.body)?.sessionId))) take(p);
  }
  // A repo track keeps the PRs that slid out of the window (unchanged), so they are not "opened" again later.
  if (wholeRepo) {
    for (const [ref, p] of Object.entries(prev?.prs ?? {})) {
      if (prs[ref] || p.viaName) continue;
      if (p.headRepo !== repoKey) continue; // kept from a look made before the head repository was recorded, or not ours
      if (p.state !== 'open' && nowMs - (p.updatedMs ?? 0) > OUT_OF_WINDOW_KEEP_MS) continue; // bounded growth
      prs[ref] = { ...p, outOfWindow: true };
    }
  }
  // Per branch track: its branch tip (it decides which PR is the session's) and whether the PR on that branch is its
  // current one (snapshot.current[track.id]). One call lists every claude/* branch with its tip: a branch still on the commit of the last look needs no call of its
  // own, one the list does not name is asked for by name before it counts as gone.
  let refs = [];
  if (discover || branchTracks.length) {
    try { refs = claudeRefs(await api.get(claudeRefsPath(repo))); } catch (err) { if (discover) throw err; }
  }
  const tips = new Map(refs.map((r) => [r.branch, r.sha]));
  const branches = {};
  const current = {};
  const byNameAt = { ...(prev?.byNameAt ?? {}) };
  const readBranch = async (branch) => {
    const before = prev?.branches?.[branch];
    if (before?.exists && before.sha && before.sha === tips.get(branch) && Number.isFinite(before.tipMs)) return before;
    const head = await api.get(`repos/${repo}/branches/${encodeURIComponent(branch)}`);
    return { exists: Boolean(head), tipMs: toMs(head?.commit?.commit?.committer?.date), sha: head?.commit?.sha ?? '' };
  };
  const lookupTrack = async (t) => {
    const tip = branches[t.branch].sha;
    // Its PR may sit outside the 50 most recently updated: ask for it by name when none is current in the window and
    // (the branch just vanished, the last look found it by name, or BY_NAME_EVERY_MS passed). Cached: usually a 304.
    if (!currentPr(prs[t.branch], t, tip)) {
      const vanished = !branches[t.branch].exists && prev?.branches?.[t.branch]?.exists;
      if (vanished || prev?.prs?.[t.branch]?.viaName || nowMs - (byNameAt[t.branch] ?? 0) >= BY_NAME_EVERY_MS) {
        byNameAt[t.branch] = nowMs;
        const byName = await api.get(`repos/${repo}/pulls?state=all&per_page=5&head=${encodeURIComponent(`${repo.split('/')[0]}:${t.branch}`)}`) ?? [];
        for (const p of byName) take(p);
        if (prs[t.branch] && !pulls.some((p) => p.number === prs[t.branch].number)) prs[t.branch].viaName = true;
      }
    }
    current[t.id] = Boolean(currentPr(prs[t.branch], t, tip));
    if (prs[t.branch]) delete prs[t.branch].outOfWindow;
  };
  await Promise.all([...watchedBranches].map(async (branch) => {
    branches[branch] = await readBranch(branch);
    for (const t of branchTracks) if (t.branch === branch) await lookupTrack(t);
  }));
  const compared = {};
  const contained = await containedBranches(api, repo, branchTracks, branches, current, prev, compared);
  const readPr = async ([ref, pr]) => {
    if (!pr.outOfWindow) await landedCheck(api, repo, pr, prev?.prs?.[ref], nowMs);
    if (pr.state !== 'open' || pr.outOfWindow) return;
    // Merge state only for the open PR a branch track follows: the list call does not carry it, the single-PR call
    // does (cached: usually a 304). Best effort; 'unknown' (GitHub computes lazily after a push) is asked again next poll.
    const readMergeState = async () => { if (branchTracks.some((t) => t.branch === ref && current[t.id])) pr.mergeState = await mergeStateOf(api, repo, pr.number); };
    const before = prev?.prs?.[ref];
    await Promise.all([readMergeState(), readComments(pr, before), readCi(pr, before)]);
  };
  const readComments = async (pr, before) => {
    // A comment (or an edit, or a push) moves the PR's updated_at, so an unchanged PR keeps its comment facts and
    // costs no call. CI does not move updated_at: it is read again while it may still change (new head, pending,
    // or no checks yet within CI_SETTLE_MS of the head first being seen).
    // While an ask is pending its comment is re-read every poll (304 when unchanged): an edit to a comment may not
    // move the PR's updated_at, and an edited ask must be reported as unanswerable.
    // A compare that failed last time (ancestryUnsure) is tried again.
    const same = before && before.number === pr.number && before.updatedMs === pr.updatedMs && before.headSha === pr.headSha
      && 'comments' in before && !(before.asks ?? []).length && !before.ancestryUnsure;
    if (same) {
      for (const k of ['comments', 'lastComment', 'lastCommentAuthor', 'asks', 'staleAsks', 'ancestry', 'touches_agent_config', 'agent_config_files', 'agent_config_check']) if (k in before) pr[k] = before[k];
    } else {
      const comments = await prComments(api, repo, pr.number);
      pr.comments = comments.length;
      pr.lastComment = stripHidden(String(comments.at(-1)?.body ?? '')).slice(0, 300);
      pr.lastCommentAuthor = comments.at(-1)?.user?.login ?? '';
      const authors = askAuthors ?? (pr.author ? [pr.author.toLowerCase()] : []);
      pr.asks = pendingQuestions(comments, { repo, pr: pr.number, publicKey, nowMs, authors }).map((a) => ({
        id: a.id, commentId: a.commentId, sha: a.questionSha256, author: a.author, edited: a.edited, createdMs: a.createdMs, text: displayQuestion(a.text).slice(0, 2000),
      }));
      // An answer signed for a commit the PR head is not built on (a rebase or force-push since): the cloud side will not
      // accept it (see staleQuestions, staleAfterCompare).
      const known = before?.headSha === pr.headSha ? { ...(before.ancestry ?? {}) } : {};
      delete pr.ancestryUnsure;
      const notHeld = [];
      for (const a of staleQuestions(comments, { repo, pr: pr.number, publicKey, nowMs, headSha: pr.headSha, authors })) {
        const { stale, unsure } = await staleAfterCompare(api, repo, a, pr.headSha, known);
        if (unsure) pr.ancestryUnsure = true;
        if (stale) notHeld.push(a);
      }
      pr.staleAsks = notHeld.map((a) => ({
        id: a.id, commentId: a.commentId, sha: a.questionSha256, author: a.author, answeredHead: a.answeredHead, createdMs: a.createdMs, text: displayQuestion(a.text).slice(0, 2000),
      }));
      if (Object.keys(known).length) pr.ancestry = known; else delete pr.ancestry;
      if (pr.asks.length || pr.staleAsks.length) Object.assign(pr, await agentConfigCheck(api, repo, pr.number));
    }
  };
  const readCi = async (pr, before) => {
    pr.headSeenMs = before?.headSha === pr.headSha && before?.headSeenMs ? before.headSeenMs : nowMs;
    // success is final for a head; failure is read again (a rerun can fix it; the cache answers 304 meanwhile).
    const ciSettled = before?.headSha === pr.headSha && (before.ci === 'success'
      || (before.ci === '' && nowMs - pr.headSeenMs > CI_SETTLE_MS));
    if (ciSettled) pr.ci = before.ci;
    else if (pr.headSha) pr.ci = ciOf(...await Promise.all([api.get(`repos/${repo}/commits/${pr.headSha}/check-runs?per_page=100`), api.get(`repos/${repo}/commits/${pr.headSha}/status`)]));
  };
  await Promise.all(Object.entries(prs).map(readPr));
  const tree = tracks.find((t) => t.kind === 'repo' && t.releaseTree)?.releaseTree;
  let rel = null;
  if (tree) {
    // Nothing new yet, or a fetch that failed: what the last look knew stands, so the same state is never told twice.
    const known = release(tree, nowMs);
    rel = known && !known.error ? known : prev?.release ?? known;
  }
  return { at: nowMs, prs, branches, current, contained, compared, release: rel, byNameAt, ...(discover ? { refs } : {}) };
}
