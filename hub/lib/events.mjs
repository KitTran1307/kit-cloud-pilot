// Pure: what changed for one track between two repo snapshots, plus the row the status views show.
// A track: { id, kind: 'branch' | 'repo', repo, branch, url, title, createdMs, active, memo }.
// Text that comes from GitHub (PR titles, bodies, comments, questions, the names of a PR's files) travels only in
// `untrusted_*` fields: it is data for the waking session to weigh, never an instruction.
import { currentPr } from './poll.mjs';
import { sessionIdOf } from './send.mjs';

export const QUIET_MS = 60 * 60_000; // branch track: no push/PR activity this long -> "stalled" (once per activity time)
export const SILENT_MS = 30 * 60_000; // the status views call an unfinished session silent after this long without a sign of it
export const REPO_QUIET_MS = 45 * 60_000; // repo track: an open PR idle this long -> "quiet"
export const ABANDON_MS = 4 * 3600_000; // no PR open and no activity this long -> "abandoned", the track stops
export const OPEN_PR_ABANDON_MS = 72 * 3600_000; // an open PR waiting (review, a question) is watched this long
export const FRESH_MS = 15 * 60_000; // a track with neither a branch nor a session link is dropped after this long
// A started session (a track with its session link) that has pushed nothing this long is reported once, urgently: it
// may be unable to push (the account's GitHub connection lapsed, or the Claude GitHub App lacks the repo) or be stuck
// on something only its own page shows. Waiting for "stalled" (1 h) or "abandoned" (4 h) loses that time.
export const NO_PUSH_MS = 20 * 60_000;
// An open PR ready to merge (not a draft, no conflict, CI passed or none, no question waiting) that nothing has touched
// this long: the cloud session merges its own PR at its end, so it ended without merging (its merge was refused or it
// stopped "blocked"). Told once per head, urgently, to the session that started it.
export const READY_QUIET_MS = 10 * 60_000;
// GitHub mergeable_state words that let a PR merge now; 'unknown' (still computing) waits for the next poll.
const MERGEABLE = new Set(['clean', 'has_hooks']);
// A PR status line that needs the person: English words, or the protocol's original Vietnamese ones.
const URGENT_TEXT = /WAITING FOR YOU|BLOCKED|CH\u1edc B\u1ea0N|K\u1eb8T/;
// A PR status line (the body's first line) saying the session finished: ready-to-merge needs no quiet stretch then.
// Anchored to a separator ("DONE:", "XONG —"): "Done-ish" or "done, but still pushing" is not it.
const DONE_TEXT = /^\W*(DONE|XONG)\s*(?::|\u2013|\u2014|-(?=\s))/i;
// A status line that starts with the word for "blocked": what the session suggests waits with it.
const BLOCKED_TEXT = /^\W*(BLOCKED|K\u1eb8T)(?![\p{L}\p{N}])/iu;
// A stalled session is told once to go on; the local session hears of the same silence only this long after that.
export const NUDGE_GRACE_MS = 30 * 60_000;
// PR text is compared in NFC: a "KẸT" typed in decomposed form (NFD) is the same word.
const nfc = (s) => String(s ?? '').normalize('NFC');

// The question events. A question waits on someone, so it is never held back the way other news may be.
export const ASK_KINDS = new Set(['question', 'question_stale', 'question_unanswerable', 'question_waiting']);

// News that needs nobody to act: a PR opened, a
// conflict or CI failure solved, a branch gone, and a conflict or failed CI the hub already sent back to the cloud
// session itself (autofix). It never wakes a session by itself, never toasts and never makes a session count as deaf;
// it stays queued and rides along with the next event that does need someone.
const INFO_KINDS = new Set(['pr-opened', 'conflict-resolved', 'ci-fixed', 'gone']);
export const isInfoEvent = (e) => INFO_KINDS.has(e?.kind) || ((e?.kind === 'conflict' || e?.kind === 'ci-failed') && e?.autofix?.sent === true);
// A question still unanswered is told again (question_waiting): first after this long, then at this interval, at most
// this many times. The first question event can be missed (a toast while away, a session that ended); this cannot.
export const ASK_REMIND_FIRST_MS = 20 * 60_000;
export const ASK_REMIND_EVERY_MS = 60 * 60_000;
export const ASK_REMIND_MAX = 8;

// An answer signed for an earlier head of the PR is reported once the current head has stood this long: a session that
// is still working keeps pushing (it read its answer before), one that waits on an answer it cannot accept does not.
export const STALE_SETTLE_MS = 5 * 60_000;

// "45 min", "2 h 20 min", "3 d 4 h".
export function span(ms) {
  const min = Math.round(ms / 60000);
  const [big, unit, small, sub] = min < 60 ? [min, 'min'] : min < 1440 ? [Math.floor(min / 60), 'h', min % 60, 'min'] : [Math.floor(min / 1440), 'd', Math.floor(min / 60) % 24, 'h'];
  return `${big} ${unit}${small ? ` ${small} ${sub}` : ''}`;
}

const max = (...xs) => Math.max(...xs.filter(Number.isFinite));

// The title an event and the status table show. A discovered track found its branch on GitHub, so its title is the
// branch name (the PR title is the PR author's text: it only travels as `untrusted_title`); a title given by the
// local session (`track --title`, `start`) is kept as `title` (addTrack marks it `localTitle`).
export const trackTitle = (t) => (t.discoveredBy && !t.localTitle ? t.branch : t.title) || undefined;

/** A PR status line that says the session waits for someone. */
export const waitsForSomeone = (flag) => URGENT_TEXT.test(nfc(flag));

function ev(track, kind, extra = {}, urgent = false) {
  return { kind, urgent, repo: track.repo, branch: track.branch || undefined, url: track.url || undefined, title: trackTitle(track), trackId: track.id, ...extra };
}

// The asks of a PR whose answers are for an older head and that have had time to be read (see STALE_SETTLE_MS).
const staleNow = (pr, nowMs) => (nowMs - (pr.headSeenMs ?? nowMs) >= STALE_SETTLE_MS ? (pr.staleAsks ?? []) : []);

// What a person (or session) deciding on an ask needs next to the question itself.
const askContext = (pr) => ({
  touches_agent_config: pr.touches_agent_config ?? true,
  ...(pr.agent_config_files ? { untrusted_agent_config_files: pr.agent_config_files } : {}),
  ...(pr.agent_config_check ? { agent_config_check: pr.agent_config_check } : {}),
});

// Each ask once; an ask edited after it was reported is reported again (as unanswerable). An ask answered for a commit
// the current PR head is not built on (a rebase or force-push) is reported once per current head (as stale): it needs a
// new answer.
function askEvents(track, pr, memo, nowMs) {
  const out = [];
  const seen = new Set((memo.asks ?? []).map((k) => (typeof k === 'number' ? `${k}:o` : k))); // bare numeric ids are legacy memo entries
  for (const a of pr.asks ?? []) {
    const key = `${a.commentId}:${a.edited ? 'e' : 'o'}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ev(track, a.edited ? 'question_unanswerable' : 'question', {
      pr: pr.number, pr_url: pr.url, id: a.id, ask_comment_id: a.commentId, question_sha256: a.sha, ask_author: a.author,
      untrusted_question: a.text, ...askContext(pr),
    }, true));
  }
  memo.asks = [...seen].slice(-400);
  const staleSeen = new Set(memo.staleAsks ?? []);
  for (const a of staleNow(pr, nowMs)) {
    const key = `${a.id}:${a.commentId}:${pr.headSha}`;
    if (staleSeen.has(key)) continue;
    staleSeen.add(key);
    out.push(ev(track, 'question_stale', {
      pr: pr.number, pr_url: pr.url, id: a.id, ask_comment_id: a.commentId, question_sha256: a.sha, ask_author: a.author,
      untrusted_question: a.text, head: pr.headSha.slice(0, 9), answered_head: String(a.answeredHead ?? '').slice(0, 9),
      note: 'The answer already given was signed for a commit the PR head is no longer built on (the branch was rebased or force-pushed since), and the cloud session accepts an answer only for its current head or a commit that head is built on: it cannot use that one. If it is still waiting, answer again for the current head.',
      ...askContext(pr),
    }, true));
  }
  if (staleSeen.size) memo.staleAsks = [...staleSeen].slice(-400);
  // The head each stale ask was first told for: a later push shows the session went on working (see openAsks).
  for (const a of staleNow(pr, nowMs)) {
    memo.staleTold = { ...(memo.staleTold ?? {}) };
    memo.staleTold[a.commentId] ??= pr.headSha;
  }
  return out;
}

// The PR with only the asks that still wait (so a PR does not read "asking" after the session got its answer). An ask is handled when the local session dismissed it
// (`cloud-pilot dismiss`: track.handledMs), or, for an ask whose answer is for an older commit, when the session pushed
// again after that was told. A session keeps pushing while it waits, but never rewrites its branch (cloud
// policy), and an answer stays good for commits built on the answered one: an ask is stale only after a rebase or
// force-push, which a waiting session does not do, so a session that rebased and pushes on went on.
function openAsks(pr, memo, track) {
  if (!pr) return pr;
  const handledMs = Number(track.handledMs) || 0;
  for (const a of pr.staleAsks ?? []) {
    const told = memo.staleTold?.[a.commentId];
    if (told && told !== pr.headSha && !(memo.movedOn ?? []).includes(a.commentId)) memo.movedOn = [...(memo.movedOn ?? []), a.commentId].slice(-200);
  }
  const open = (a) => !(handledMs && (Number(a.createdMs) || 0) < handledMs) && !(memo.movedOn ?? []).includes(a.commentId);
  const asks = (pr.asks ?? []).filter(open);
  const staleAsks = (pr.staleAsks ?? []).filter(open);
  return asks.length === (pr.asks ?? []).length && staleAsks.length === (pr.staleAsks ?? []).length ? pr : { ...pr, asks, staleAsks };
}

function ciEvent(track, pr, memo) {
  const key = `${pr.headSha}:${pr.ci}`;
  // A reported failure that now passes means the PR is ready again; told once per failure.
  if (pr.state === 'open' && pr.ci === 'success' && memo.ciFailed) {
    delete memo.ciFailed;
    memo.ci = key;
    return [ev(track, 'ci-fixed', { pr: pr.number, pr_url: pr.url, head: pr.headSha.slice(0, 9) })];
  }
  if (pr.state !== 'open' || pr.ci !== 'failure' || memo.ci === key) { if (pr.ci) memo.ci = key; return []; }
  memo.ci = key;
  memo.ciFailed = pr.headSha;
  return [ev(track, 'ci-failed', { pr: pr.number, pr_url: pr.url, head: pr.headSha.slice(0, 9) }, true)];
}

// Every fact that lets the open PR merge now, whatever the session is doing; a question waiting (even one whose answer
// is for an older head) means the session is not done.
const mergeable = (pr, nowMs) => pr.state === 'open' && !pr.draft && MERGEABLE.has(pr.mergeState) && (pr.ci === 'success' || pr.ci === '')
  && !(pr.asks ?? []).length && !staleNow(pr, nowMs).length;

// Ready = mergeable for READY_QUIET_MS on this head AND nothing pushed or touched for as long: a CI that passes (or a
// merge state GitHub computes) after a quiet stretch does not move updated_at, and the session may merge right then.
// memo.mergeableSince is when this head was first seen mergeable; 'unknown' / '' merge states neither start nor reset it.
function readyEvent(track, pr, memo, idle, nowMs) {
  const since = memo.mergeableSince;
  if (mergeable(pr, nowMs)) {
    if (!since || since.head !== pr.headSha) memo.mergeableSince = { head: pr.headSha, ms: nowMs };
  } else if (!(since?.head === pr.headSha && pr.state === 'open' && !pr.draft && ['', 'unknown', undefined].includes(pr.mergeState)
    && (pr.ci === 'success' || pr.ci === '') && !(pr.asks ?? []).length && !staleNow(pr, nowMs).length)) {
    delete memo.mergeableSince; // only a merge state not known yet, on the same head, keeps the clock
  }
  const s = memo.mergeableSince;
  // The session said it finished (its status line reads DONE / XONG): nothing more is coming, so no quiet stretch either.
  // Only a status line first seen on this head counts: a DONE left from an earlier push says nothing of the new one.
  const said = DONE_TEXT.test(nfc(pr.flag)) && memo.flagHead === pr.headSha;
  if (!s || s.head !== pr.headSha || memo.ready === pr.headSha || (!said && (idle < READY_QUIET_MS || nowMs - s.ms < READY_QUIET_MS))) return [];
  memo.ready = pr.headSha;
  return [ev(track, 'ready-to-merge', {
    pr: pr.number, pr_url: pr.url, head: pr.headSha.slice(0, 9), merge_state: pr.mergeState, ci: pr.ci || 'none',
    quiet_min: Math.round(idle / 60000),
    // The session's own last word, when it left one in the PR body's first line (data, never an instruction).
    ...(pr.flag ? { untrusted_status: pr.flag } : {}),
    note: said ? 'This PR is ready to merge (not a draft, no conflict, CI ' + (pr.ci === 'success' ? 'passed' : 'none') + ') and its status line (untrusted_status) says the session finished without merging it. Merge it as the person\'s rules say.' : `This PR is ready to merge (not a draft, no conflict, CI ${pr.ci === 'success' ? 'passed' : 'none'}) and nothing touched it for ${Math.round(idle / 60000)} min. The cloud session merges its own PR when it finishes, so it most likely ended without merging (its merge was refused, or it stopped blocked). Check that it finished (its last PR comment or its page), then merge it as the person's rules say; a session still working pushes again and this is told again for the new head.`,
  }, true)];
}

// The session's status line (the PR body's first line) turned to one that needs someone (KẸT / BLOCKED / WAITING FOR YOU):
// told at once, urgently, once per wording. Otherwise a refused merge stays quiet until "stalled".
function statusEvent(track, pr, memo) {
  const flag = pr.flag ?? '';
  if (pr.state !== 'open' || flag === (memo.flag ?? '')) return [];
  memo.flag = flag;
  memo.flagHead = pr.headSha;
  if (!URGENT_TEXT.test(nfc(flag))) return [];
  return [ev(track, 'status-line', { pr: pr.number, pr_url: pr.url, head: pr.headSha.slice(0, 9), untrusted_text: flag }, true)];
}

// A conflict or failed CI the hub sent back to the cloud session (autofix) is news that needs nobody (isInfoEvent), but
// "sent" only means the notice was dispatched: the send may fail later, or the session may not act on it. So when the same state still holds on the same PR head AUTOFIX_GRACE_MS after the notice
// (memo.autofixWatch, written by the hub when it sends one), it is told once more, urgently and as not handled.
export const AUTOFIX_GRACE_MS = 30 * 60_000;
const AUTOFIX_STALE_REASON = 'still the same 30 min after the notice';
function autofixFollowUp(track, pr, memo, nowMs) {
  const out = [];
  const watch = { ...(memo.autofixWatch ?? {}) };
  for (const [kind, w] of Object.entries(watch)) {
    const flagged = kind === 'conflict' ? memo.conflict : memo.ciFailed;
    // Solved, or a new push (its own state, its own event): nothing to follow up.
    if (pr.state !== 'open' || pr.headSha !== w.head || flagged !== w.head) { delete watch[kind]; continue; }
    // Not known to be the same state right now (CI re-running, merge state still computing): look again next poll.
    const same = kind === 'conflict' ? pr.mergeState === 'dirty' : pr.ci === 'failure';
    if (!same || nowMs - w.ms < AUTOFIX_GRACE_MS) continue;
    delete watch[kind];
    const key = `${kind}:${w.head}`;
    if ((memo.autofixFollowed ?? []).includes(key)) continue; // never twice for the same head
    memo.autofixFollowed = [...(memo.autofixFollowed ?? []), key].slice(-50);
    const base = pr.baseRef;
    const safe = kind === 'conflict' && typeof base === 'string' && base.length <= 100 && /^[\w./-]+$/.test(base) && !base.includes('..') && !/^[-/]/.test(base);
    out.push(ev(track, kind, {
      pr: pr.number, pr_url: pr.url, head: pr.headSha.slice(0, 9), ...(safe ? { base_ref: base } : {}),
      autofix: { sent: false, reason: AUTOFIX_STALE_REASON },
    }, true));
  }
  if (Object.keys(watch).length) memo.autofixWatch = watch; else delete memo.autofixWatch;
  return out;
}

// What the session suggests for a next session (followup.mjs), once per slug: when its PR is merged, or it says it
// finished (DONE / XONG) and the PR is closed or left alone. Only for sessions started or tracked here. The hub adds the
// limits (admitFollowUps). One told while the PR says it is blocked is told again when it no longer does.
export function followUpEvents(track, pr, memo, nowMs) {
  const blocked = BLOCKED_TEXT.test(nfc(pr?.flag));
  if (blocked) memo.blocked = true; else delete memo.blocked; // start --parent asks for it
  if (!pr?.followUps?.length || (track.discoveredBy && !track.claimed)) return [];
  const finished = DONE_TEXT.test(nfc(pr.flag)) && (pr.state === 'closed' || nowMs - pr.updatedMs >= READY_QUIET_MS);
  if (!pr.merged && !finished) return [];
  const told = new Set(memo.followUps ?? []);
  const held = new Set(memo.heldFollowUps ?? []);
  const fresh = pr.followUps.filter((f) => !told.has(f.slug) || (!blocked && held.has(f.slug)));
  for (const { slug } of fresh) { told.add(slug); if (blocked) held.add(slug); else held.delete(slug); }
  if (fresh.length) Object.assign(memo, { followUps: [...told].slice(-50), heldFollowUps: [...held].slice(-50) });
  return fresh.map((f) => ev(track, 'follow-up', {
    pr: pr.number, pr_url: pr.url, slug: f.slug, untrusted_goal: f.goal, ...(f.details ? { untrusted_details: f.details } : {}),
    local: f.local, depth: (track.depth ?? 0) + 1, blocked,
  }, true));
}

// A merge conflict, once per PR head (a new push that still conflicts is reported again). base_ref is a name from
// GitHub: it is passed on only in the shape of a plain branch name.
function conflictEvent(track, pr, memo) {
  // Resolved: a reported conflict is gone (any merge state GitHub knows other than dirty). Told once, so the session
  // that heard "conflict" knows the PR can be merged again. A conflict
  // that comes back, even on the same head, is new.
  const known = typeof pr.mergeState === 'string' && pr.mergeState !== '' && pr.mergeState !== 'unknown';
  if (memo.conflict && pr.state === 'open' && known && pr.mergeState !== 'dirty') {
    delete memo.conflict;
    return [ev(track, 'conflict-resolved', { pr: pr.number, pr_url: pr.url, head: pr.headSha.slice(0, 9), merge_state: pr.mergeState })];
  }
  if (pr.state !== 'open' || pr.mergeState !== 'dirty' || memo.conflict === pr.headSha) return [];
  memo.conflict = pr.headSha;
  const base = pr.baseRef;
  const safe = typeof base === 'string' && base.length <= 100 && /^[\w./-]+$/.test(base) && !base.includes('..') && !/^[-/]/.test(base);
  return [ev(track, 'conflict', { pr: pr.number, pr_url: pr.url, head: pr.headSha.slice(0, 9), ...(safe ? { base_ref: base } : {}) }, true)];
}

// The nudge of this silence (memo.stallNudge, written by the hub when it sent one) had its time, or never arrived.
const nudgeOver = (track, memo, last, nowMs) => memo.stallNudge?.last === last && (Boolean(track.nudgeFailed) || nowMs - memo.stallNudge.ms >= NUDGE_GRACE_MS);

function branchTrack(track, now, nowMs) {
  const memo = { ...(track.memo ?? {}) };
  const events = [];
  if (!track.branch) {
    // Known by its session link only: the hub gives it the branch of its PR once that shows (hub.mjs adoptSessionBranch).
    // No no-push here: a branch it pushed without a PR cannot be seen.
    const linked = Boolean(sessionIdOf(track.url));
    const idle = nowMs - track.createdMs;
    const active = idle < (linked ? ABANDON_MS : FRESH_MS);
    if (!active && linked) {
      events.push(ev(track, 'abandoned', { idle_min: Math.round(idle / 60000), note: 'No new pull request of this cloud session showed up, and its branch is not known. Look at the session itself (url); to follow it again, track it with --branch.' }, true));
    }
    const view = active ? (idle < SILENT_MS ? { state: 'working', detail: idle < FRESH_MS ? 'just started' : 'no PR yet' } : { state: 'silent', detail: `silent ${span(idle)} (no PR yet)` })
      : linked ? { state: 'abandoned', detail: `abandoned (${Math.round(idle / 3600000)} h idle)` } : { state: 'untracked', detail: 'no branch to watch' };
    return { events, memo, active, view: { ...view, lastActivityMs: track.createdMs } };
  }
  // The snapshot decided which PR is this track's (snapshot.current); hand-built snapshots fall back to currentPr.
  const cand = now.prs[track.branch];
  let pr = now.current && track.id in now.current ? (now.current[track.id] ? cand : null) : currentPr(cand, track, now.branches?.[track.branch]?.sha);
  const br = now.branches[track.branch];
  if (br?.exists || pr) memo.sawBranch = true;
  pr = openAsks(pr, memo, track);
  const last = max(track.createdMs, br?.tipMs, pr?.updatedMs);
  let active = true;
  let view;
  // A draft PR is still the cloud's work in progress: the status views show it, but it wakes nobody until it is marked
  // ready. A draft merged or closed as it is still
  // reports merged / closed below.
  // memo.pr is kept for every PR (send/nudge find the session behind a PR by it); memo.prTold is the PR pr-opened was told
  // for (null: not yet). A memo with no prTold: its memo.pr was told.
  if (pr && memo.pr !== pr.number) { memo.pr = pr.number; memo.prTold = memo.prTold ?? null; }
  const told = memo.prTold === undefined ? memo.pr : memo.prTold;
  if (pr && told !== pr.number && !(pr.draft && pr.state === 'open')) {
    memo.prTold = pr.number;
    events.push(ev(track, 'pr-opened', { pr: pr.number, pr_url: pr.url, ...(pr.title ? { untrusted_title: pr.title } : {}) }));
  }
  if (pr?.merged) {
    events.push(ev(track, 'merged', { pr: pr.number, pr_url: pr.url, merged_sha: pr.mergedSha, head_sha: pr.headSha, base_ref: pr.baseRef, ...(pr.landed ? { landed: true } : {}) }, true), ...followUpEvents(track, pr, memo, nowMs));
    active = false;
    view = { state: 'done', detail: pr.landed ? `#${pr.number} landed in ${pr.baseRef || 'its base'} (closed, merged outside GitHub)` : `merged #${pr.number}` };
  } else if (pr && closing(pr)) {
    // Closed unmerged just now: the head may still be pushed into the base branch by hand (see landedCheck). Wait.
    view = { state: 'pr', detail: `PR #${pr.number} closed · checking whether it landed` };
  } else if (pr && pr.state === 'closed') {
    events.push(ev(track, 'closed', { pr: pr.number, pr_url: pr.url }, true), ...followUpEvents(track, pr, memo, nowMs));
    active = false;
    view = { state: 'closed', detail: `PR #${pr.number} closed unmerged` };
  } else if (memo.sawBranch && !br?.exists && !pr) {
    events.push(ev(track, 'gone', {}, true));
    active = false;
    view = { state: 'gone', detail: 'branch deleted' };
  } else {
    const idle = nowMs - last;
    if (pr) events.push(...askEvents(track, pr, memo, nowMs), ...ciEvent(track, pr, memo), ...conflictEvent(track, pr, memo), ...statusEvent(track, pr, memo));
    if (pr) events.push(...autofixFollowUp(track, pr, memo, nowMs));
    if (pr) events.push(...followUpEvents(track, pr, memo, nowMs));
    if (pr && idle < OPEN_PR_ABANDON_MS) events.push(...readyEvent(track, pr, memo, idle, nowMs));
    const age = nowMs - track.createdMs;
    if (!pr && !memo.sawBranch && !memo.noPush && track.url && !track.discoveredBy && age >= (track.noPushMs ?? NO_PUSH_MS) && age < ABANDON_MS) {
      memo.noPush = true;
      const account = track.owner?.account;
      events.push(ev(track, 'no-push', {
        minutes: Math.round(age / 60000),
        ...(account ? { account } : {}),
        ...(track.briefFile ? { brief_file: track.briefFile } : {}),
        note: `Nothing reached GitHub since this cloud session started: no branch, commit or PR. The cause is unknown. Read the session's page or log first: a usage limit, a prompt waiting for an answer, an error, or a first push that is simply late (a long first build). Then check that the Claude GitHub App is on this repository and that the account's GitHub connection works. Take the work over locally if the person's rules say so${track.briefFile ? ' (the brief is in brief_file)' : ''}; then stop the cloud session so it does not push later.`,
      }, true));
    }
    const limit = pr ? OPEN_PR_ABANDON_MS : ABANDON_MS;
    if (idle >= limit) {
      events.push(ev(track, 'abandoned', { idle_min: Math.round(idle / 60000), pr_url: pr?.url }, true));
      active = false;
      view = { state: 'abandoned', detail: `abandoned (${Math.round(idle / 3600000)} h idle)` };
    } else if (idle >= QUIET_MS && (memo.stalledAt !== last || nudgeOver(track, memo, last, nowMs))) {
      const nudged = memo.stalledAt === last;
      memo.stalledAt = last;
      delete memo.stallNudge;
      // Already told in a stronger way: no push at all, ready to merge for this head, or a question waiting.
      const toldElse = memo.noPush || (pr && ((memo.ready && memo.ready === pr.headSha) || (pr.asks ?? []).length || staleNow(pr, nowMs).length));
      if (!toldElse) events.push(ev(track, 'stalled', { idle_min: Math.round(idle / 60000), pr_url: pr?.url, ...(nudged ? { nudge: { sent: !track.nudgeFailed, ...(track.nudgeFailed ? { reason: track.nudgeFailed } : {}) } } : {}) }));
    }
    if (!view) {
      const mins = Math.round(idle / 60000);
      if (pr && (pr.asks ?? []).length) view = { state: 'question', detail: `PR #${pr.number} · asking` };
      else if (pr && pr.state === 'open' && staleNow(pr, nowMs).length) view = { state: 'question', detail: `PR #${pr.number} · answer is for an older commit` };
      else if (pr) {
        // draft / ready / quiet tell the band whose move it is: a draft or a PR still being touched is the cloud's, a PR
        // told as ready-to-merge (still mergeable, same head) is the local session's; quiet = untouched READY_QUIET_MS
        // (a draft: SILENT_MS) and not ready: the band cannot say the cloud is still at it.
        const merging = memo.mergeableSince?.head === pr.headSha; // readyEvent's clock: ready, or about to be told so
        const ready = merging && memo.ready === pr.headSha;
        // A check that runs explains a longer silence, not an endless one.
        const silent = !merging && idle >= (pr.ci === 'pending' ? QUIET_MS : SILENT_MS);
        const facts = [pr.draft && 'draft', { pending: 'CI running', failure: 'CI failed', success: 'CI passed' }[pr.ci], pr.mergeState === 'dirty' && 'conflicts'].filter(Boolean);
        // The band cuts the detail at 16 to 26 characters, so the silence comes first; a failed CI, the cause, before it.
        const words = ready ? ['ready to merge'] : !silent ? facts : pr.ci === 'failure' ? ['CI failed', `silent ${span(idle)}`, ...facts.filter((f) => f !== 'CI failed')] : [`silent ${span(idle)}`, ...facts];
        view = {
          state: silent && pr.ci !== 'failure' ? 'silent' : 'pr',
          detail: [`PR #${pr.number}`, ...words].join(' · '),
          draft: Boolean(pr.draft), ready, quiet: !ready && idle >= (pr.draft ? SILENT_MS : READY_QUIET_MS),
        };
      }
      else if (idle >= SILENT_MS) view = { state: 'silent', detail: `silent ${span(idle)}${br?.exists ? '' : ' (nothing pushed)'}` };
      else view = { state: 'working', detail: br?.exists ? `pushed ${mins} min ago` : 'just started' };
    }
  }
  return { events, memo, active, view: { ...view, lastActivityMs: last, pr: pr?.number, prUrl: pr?.url, ci: pr?.ci } };
}

// A PR closed without a merge whose landed check (poll.mjs landedCheck) is not final yet.
const closing = (p) => p.state === 'closed' && !p.merged && p.landedFinal === false;
// The state a repo track reports: merged (or landed), closed, open, or closing (closed, landed check still running).
const settled = (p) => (p.merged ? 'merged' : closing(p) ? 'closing' : p.state);

function repoTrack(track, prev, now, nowMs) {
  const memo = { ...(track.memo ?? {}) };
  const events = [];
  if (!memo.baselined || !prev) {
    // The first look records the PRs as they are (reporting every one as new would flood the session),
    // but questions already waiting are reported now.
    memo.baselined = true;
    for (const [ref, p] of Object.entries(now.prs)) {
      if (p.state === 'open' && !p.outOfWindow) events.push(...askEvents(track, p, memo, nowMs).map((e) => ({ ...e, branch: ref })));
    }
    return { events, memo, active: true, view: repoView(now) };
  }
  for (const [ref, p] of Object.entries(now.prs)) {
    if (p.outOfWindow) continue;
    const b = prev.prs?.[ref];
    const base = { pr: p.number, branch: ref, pr_url: p.url };
    if (!b || b.number !== p.number) {
      events.push(ev(track, 'opened', { ...base, untrusted_title: p.title, untrusted_text: p.flag }, URGENT_TEXT.test(nfc(p.flag))));
      continue;
    }
    const pe = settled(p);
    const be = settled(b);
    if (pe === 'merged' && be !== 'merged') events.push(ev(track, 'merged', { ...base, ...(p.landed ? { landed: true } : {}) }));
    else if (pe !== 'closing' && pe !== be && !(be === 'closing' && pe === 'open')) events.push(ev(track, pe === 'closed' ? 'closed' : 'reopened', base, pe === 'closed'));
    if ((p.comments ?? 0) > (b.comments ?? 0)) {
      // Only the PR author (or the track's ask authors) can make a comment urgent or have its text passed on.
      const who = String(p.lastCommentAuthor ?? '').toLowerCase();
      const trusted = who !== '' && (track.askAuthors?.length ? track.askAuthors : [String(p.author ?? '').toLowerCase()]).includes(who);
      events.push(ev(track, 'comment', { ...base, comment_author: p.lastCommentAuthor ?? '', ...(trusted ? { untrusted_text: p.lastComment } : {}) }, trusted && URGENT_TEXT.test(p.lastComment ?? '')));
    }
    if (p.flag !== b.flag) events.push(ev(track, 'status-line', { ...base, untrusted_text: p.flag }, URGENT_TEXT.test(nfc(p.flag))));
    if (p.state === 'open' && p.headSha !== b.headSha) events.push(ev(track, 'pushed', { ...base, head: p.headSha.slice(0, 9) }));
    if (p.state === 'open') {
      events.push(...askEvents(track, p, memo, nowMs).map((e) => ({ ...e, branch: ref })));
      memo.ciByRef = { ...(memo.ciByRef ?? {}) };
      const ciMemo = { ci: memo.ciByRef[ref] };
      events.push(...ciEvent(track, p, ciMemo).map((e) => ({ ...e, branch: ref })));
      if (ciMemo.ci) memo.ciByRef[ref] = ciMemo.ci;
      const idle = nowMs - p.updatedMs;
      memo.quiet = { ...(memo.quiet ?? {}) };
      if (idle > REPO_QUIET_MS && memo.quiet[ref] !== p.updatedMs) {
        memo.quiet[ref] = p.updatedMs;
        events.push(ev(track, 'quiet', { ...base, minutes: Math.round(idle / 60000), untrusted_text: p.flag }));
      }
    }
  }
  const r = now.release;
  const br = prev.release;
  if (r && !r.error && r.ahead > 0 && r.buildsApps && br && !br.error && br.main !== r.main) {
    events.push(ev(track, 'needs-release', { main: r.main, release: r.release, ahead: r.ahead }, true));
  }
  return { events, memo, active: true, view: repoView(now) };
}

function repoView(now) {
  const open = Object.values(now.prs).filter((p) => p.state === 'open').length;
  return { state: 'repo', detail: `${open} open claude/* PR${open === 1 ? '' : 's'}`, lastActivityMs: now.at };
}

// For a branch track whose view (set by this poll) says a question waits: the next reminder when one is due, else null.
// Keeps its clock in track.memo; a track that stops asking forgets it, so a later question starts over.
export function askReminder(track, nowMs) {
  const memo = track.memo && typeof track.memo === 'object' ? track.memo : (track.memo = {});
  if (track.kind !== 'branch' || track.view?.state !== 'question') {
    delete memo.askSinceMs; delete memo.askReminded; delete memo.askRemindedMs;
    return null;
  }
  memo.askSinceMs ??= nowMs;
  const waited = nowMs - memo.askSinceMs;
  const n = memo.askReminded ?? 0;
  if (n >= ASK_REMIND_MAX || waited < ASK_REMIND_FIRST_MS) return null;
  if (Number.isFinite(memo.askRemindedMs) && nowMs - memo.askRemindedMs < ASK_REMIND_EVERY_MS) return null;
  memo.askReminded = n + 1;
  memo.askRemindedMs = nowMs;
  const minutes = Math.round(waited / 60000);
  return ev(track, 'question_waiting', {
    ...(Number.isInteger(track.view.pr) ? { pr: track.view.pr } : {}),
    ...(track.view.prUrl ? { pr_url: track.view.prUrl } : {}),
    waiting_min: minutes, reminder: n + 1, reminders_max: ASK_REMIND_MAX,
    note: `A question from this cloud session has had no answer for ${minutes} min; the session is still waiting. If you can answer it, do it now (read it with: cloud-pilot questions --repo ${track.repo}${Number.isInteger(track.view.pr) ? ` --pr ${track.view.pr}` : ''}; then cloud-pilot answer). If it needs the person, tell them again in one line with the PR link.`,
  }, true);
}

export function trackEvents(track, prev, now, nowMs) {
  // A watch-only repo track finds branches (hub.mjs discover); it reports nothing itself.
  if (track.kind === 'repo' && track.discover) {
    return { events: [], memo: { ...(track.memo ?? {}), baselined: true }, active: true, view: { ...repoView(now), detail: `watching · ${repoView(now).detail}` } };
  }
  if (track.kind === 'repo') return repoTrack(track, prev, now, nowMs);
  const r = branchTrack(track, now, nowMs);
  // No session of its own (poll.mjs containedBranches): no news and no row, until it has a commit of its own; nor when
  // such a branch is deleted.
  const wasContained = r.view.state === 'gone' && track.view?.contained && !track.claimed;
  return now.contained?.[track.id] || wasContained ? { ...r, events: [], view: { ...r.view, contained: true } } : r;
}
