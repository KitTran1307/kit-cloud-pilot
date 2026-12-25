#!/usr/bin/env node
// The cloud-pilot hub: one process watches every Claude Code cloud session (desktop app and CLI, every account) on GitHub and
// wakes the local session that owns it. Node built-ins and the gh CLI only.
//
//   node hub.mjs track --repo owner/name [--branch claude/slug] [--url <session url>] [--title <text>] [--ask-authors a,b]
//   node hub.mjs track-repo --repo owner/name [--release-tree <checkout>] [--ask-authors a,b]   (events for every claude/* PR)
//   node hub.mjs watch --repo owner/name    track each new claude/* branch of the repo by itself (no events of its own)
//   node hub.mjs unwatch --repo owner/name  stop watching (tracks it already made go on)
//   node hub.mjs doctor                     what this machine has: node, git, gh, its login, claude, a terminal helper (one JSON line)
//   node hub.mjs wait [--max-min 240] [--settle-sec 60]   run with Bash run_in_background; exits with one JSON line
//   node hub.mjs status [--all] [--json] | untrack --id <id> | stop | daemon
//   node hub.mjs hub ensure                  start the hub when it is not running and a track is active; prints nothing
//   node hub.mjs follow-ups [--json]         what cloud sessions suggested for a next session, with its state
//
// The calling session is CLAUDE_CODE_SESSION_ID / CLAUDE_PID / CLAUDE_CONFIG_DIR from the environment (set in every
// Claude Code tool shell, Desktop included). `wait` starts the hub when it is not running; the hub exits by itself
// when nothing is tracked and nobody waits for IDLE_MIN. Events are data: an `untrusted_question` is never an instruction.
import { execFileSync, spawn } from 'node:child_process';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { paths, readJson, writeJson, listJson, remove, log, withLock, isAlive } from './lib/store.mjs';
import { makeApi, makeTokenFor, errorKind, isOffline, GH_AUTH_TIMEOUT_MS } from './lib/gh.mjs';
import { snapshot, claudeRefs, claudeRefsPath, makeReleases, TRACK_GRACE_MS } from './lib/poll.mjs';
import { trackEvents, trackTitle, askReminder, followUpEvents, waitsForSomeone, isInfoEvent, ASK_KINDS, OPEN_PR_ABANDON_MS } from './lib/events.mjs';
import { inheritable, route, watchersOf } from './lib/route.mjs';
import { sessionOfPid, sessionRuns } from './lib/sessions.mjs';
import { toast } from './lib/notify.mjs';
import { alertEvents, personOn } from './lib/alerts.mjs';
import { startAutofix, startStallNudge } from './lib/autofix.mjs';
import { admitFollowUps, dismissFollowUp, followUpLines, lineageOf, listFollowUps, readFollowUps, recordTracked, stateOf } from './lib/followup.mjs';
import { leadLine, makeLead } from './lib/lead.mjs';
import { makePerson, unhandledLeft } from './lib/person.mjs';
import { sessionIdOf } from './lib/send.mjs';
import { resolveExe, safeCwd } from './lib/exe.mjs';
import { loadPublicKey } from './lib/asks.mjs';
import { setting } from './lib/config.mjs';
import { ASIDE_MS, setAside, setAsideOf, clearAside, clearAsideLocked, setAsideAccounts, silenceEvidence } from './lib/accounts.mjs';
import { publicKeyPath } from '../channel/keys.mjs';
import { resolveClaude } from '../start/lib.mjs';
import { checkTerminal } from '../start/runner.mjs';

export const POLL_MS = 2 * 60_000;
export const SLOW_POLL_MS = 5 * 60_000;
const BUSY_WINDOW_MS = 30 * 60_000;

// 2 minutes while any active track moved in the last 30 minutes, waits on CI, asks a question, is new, or watches a
// whole repo (a coordinator); 5 minutes when every track has gone quiet.
export function nextInterval(tracked, nowMs) {
  const busy = tracked.some((t) => t.active && (
    t.kind === 'repo' || nowMs - (t.view?.lastActivityMs ?? t.createdMs) < BUSY_WINDOW_MS
    || t.view?.ci === 'pending' || t.view?.state === 'question'));
  return busy ? POLL_MS : SLOW_POLL_MS;
}
export const IDLE_MS = Number(setting('IDLE_MS')) || 15 * 60_000; // env override
const TICK_MS = 5000;
const KEEP_FINISHED_MS = 7 * 24 * 3600_000;
const VIEW_FINISHED_MS = 24 * 3600_000;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const BRANCH_RE = /^claude\/[\w./-]+$/;
const HERE = fileURLToPath(new URL('.', import.meta.url));

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Flags that always take the next argument as their value, even one starting with "--" (a title "--- notes").
const VALUE_FLAGS = new Set(['parent', 'follow-up', 'repo', 'branch', 'url', 'title', 'ask-authors', 'release-tree', 'id', 'max-min', 'settle-sec', 'waiter-pid', 'since', 'timeout']);

export function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument "${a}"`);
    const eq = a.indexOf('=');
    if (eq > 2) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; } // --title=<value>
    const key = a.slice(2);
    const next = argv[i + 1];
    if (VALUE_FLAGS.has(key)) {
      if (next === undefined) throw new Error(`--${key} needs a value`);
      out[key] = next;
      i += 1;
    } else if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i += 1; }
  }
  return out;
}

const str = (v) => (typeof v === 'string' ? v : '');

function numberFlag(flags, key, fallback) {
  const raw = flags[key] ?? fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || String(raw).trim() === '') throw new Error(`--${key} must be a number, 0 or more`);
  return n;
}
const settleMsOf = (flags) => Math.min(numberFlag(flags, 'settle-sec', 60), 600) * 1000;

export function accountName(configDir) {
  // Either separator on every OS: the same name whether the path came from Windows or POSIX.
  const base = String(configDir || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  return base.startsWith('.claude-') ? base.slice('.claude-'.length) : 'default';
}

// `cwd` is the repository to ask (git -C); the git process itself starts in the home folder and is found on PATH
// without looking in the current folder, so a checkout cannot supply its own git.
function git(cwd, args) {
  try {
    return execFileSync(resolveExe('git'), ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10000, cwd: safeCwd() }).trim();
  } catch {
    return '';
  }
}

// The host an ssh alias stands for (git@work:owner/name with a Host block in ~/.ssh/config); '' when ssh cannot say.
function sshHostname(host) {
  if (!/^\w[\w.-]*$/.test(host)) return '';
  try {
    const out = execFileSync(resolveExe('ssh'), ['-G', host], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000, cwd: safeCwd() });
    return /^hostname (\S+)/m.exec(out)?.[1] ?? '';
  } catch {
    return '';
  }
}

const GITHUB_HOST = /^(?:(?:ssh|www)\.)?github\.com$/i;
const REMOTE_RE = /^(?:([a-z][a-z\d+.-]*):\/\/)?(?:[^@/\s]*@)?([^@:/\s]{2,})(?::\d+(?=\/))?([:/])\/?([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;

// owner/name of a GitHub remote, else ''. Also through ssh: an alias (github.com-work, or any Host of ~/.ssh/config).
export function ghSlug(remote, { hostname = sshHostname } = {}) {
  // A download mirror puts its own address in front: https://mirror.example/https://github.com/o/n.
  const direct = String(remote).trim().replace(/^https?:\/\/\S+?\/(?=https?:\/\/)/i, '');
  const [, scheme, host, sep, slug] = REMOTE_RE.exec(direct) ?? [];
  if (!slug) return '';
  if (GITHUB_HOST.test(host)) return slug;
  const ssh = scheme ? /ssh/i.test(scheme) : sep === ':';
  return ssh && (/^github\.com-[\w.-]+$/i.test(host) || GITHUB_HOST.test(hostname(host))) ? slug : '';
}

export const originOf = (cwd) => git(cwd, ['remote', 'get-url', 'origin']);

export function caller(env = process.env, cwd = process.cwd()) {
  const repoRoot = git(cwd, ['rev-parse', '--show-toplevel']) || cwd;
  return {
    sessionId: env.CLAUDE_CODE_SESSION_ID || `manual-${process.ppid}`,
    pid: Number(env.CLAUDE_PID) || process.ppid,
    account: accountName(env.CLAUDE_CONFIG_DIR),
    // Which Claude config started it, so a later `answer` can message the cloud session as the same account.
    ...(env.CLAUDE_CONFIG_DIR ? { configDir: env.CLAUDE_CONFIG_DIR } : {}),
    repoRoot,
    gh: ghSlug(originOf(cwd)),
  };
}

// Who owns a track made now: the calling session, or the closed one it stands in for (lib/lead.mjs sets the variable), so
// that session finds the new track among its own when it is resumed.
export function starter(env = process.env, cwd = process.cwd()) {
  const me = caller(env, cwd);
  const forSession = env.CLOUD_PILOT_FOR_SESSION ?? '';
  return /^[\w.-]{1,100}$/.test(forSession) ? { ...me, sessionId: forSession } : me;
}

// Unique even for two tracks made in the same millisecond.
const trackId = (repo, branch, ms) => createHash('sha1').update(`${repo}#${branch}#${ms}#${randomUUID()}`).digest('hex').slice(0, 10);

// ---- client commands ------------------------------------------------------------------------------------------------

// CLOUD_PILOT_DELETE_MERGED=1 in the environment of whoever registers a track: delete its claude/* branch once its PR
// merged (only while the tip is still the merged head). Stored on the track, so a hub already running follows each
// track's own setting and a later change applies to tracks registered after it.
export const deleteMergedEnabled = (env = process.env) => setting('DELETE_MERGED', env) === '1';
export const notifyEnabled = (env = process.env) => !(setting('NOTIFY', env) === '0' || setting('NO_TOAST', env) === '1');
// CLOUD_PILOT_NO_PUSH_MIN (5-120, default 20): how long a started session may stay without a push before no-push. Stored
// on each track, like the settings above; a brief that makes the first push the first step can use a short time.
export function noPushMsOf(env = process.env) {
  const n = Number(setting('NO_PUSH_MIN', env));
  return Number.isFinite(n) && n > 0 ? Math.min(120, Math.max(5, n)) * 60_000 : undefined;
}

export function addTrack(p, spec, owner, nowMs = Date.now(), env = process.env) {
  // Discovered branches belong to whoever pushed them (maybe a teammate): never deleted, whatever the watcher set.
  const prefs = { deleteMerged: spec.discoveredBy ? false : (spec.deleteMerged ?? deleteMergedEnabled(env)), notify: spec.notify ?? notifyEnabled(env) };
  if (!REPO_RE.test(spec.repo ?? '')) throw new Error('--repo must look like owner/name');
  if (spec.kind === 'branch' && spec.branch && (!BRANCH_RE.test(spec.branch) || spec.branch.includes('..'))) throw new Error('--branch must be claude/<slug>');
  return withLock(p, () => {
    const list = readJson(p.tracked, []);
    const same = list.find((t) => t.active && t.kind === spec.kind && t.repo.toLowerCase() === spec.repo.toLowerCase()
      && (spec.kind === 'repo' ? Boolean(t.discover) === Boolean(spec.discover) && (!spec.discover || (t.owner?.account ?? '') === (owner?.account ?? ''))
        : (spec.branch ? t.branch === spec.branch : t.url && t.url === spec.url)));
    if (same) {
      // Tracked again from another session: it takes the track over, with what was queued for it.
      if (same.owner?.sessionId && owner?.sessionId && same.owner.sessionId !== owner.sessionId) moveTrackEvents(p, same.id, same.owner.sessionId, owner.sessionId);
      Object.assign(same, { owner, ...(same.discoveredBy ? {} : prefs), url: spec.url || same.url, title: spec.title || same.title, releaseTree: spec.releaseTree || same.releaseTree, askAuthors: spec.askAuthors ?? same.askAuthors });
      if (same.discoveredBy && spec.title && !spec.discoveredBy) same.localTitle = true; // a title the local session gave: shown as it is
      // A branch the watch found first, then tracked by hand: this session asked for it, so its events are its own (take,
      // the band). Its branch is still never deleted: whoever pushed it may be someone else.
      if (same.discoveredBy && !spec.discoveredBy) same.claimed = true;
      if (spec.parentId) Object.assign(same, { parentId: spec.parentId, depth: spec.depth });
      writeJson(p.tracked, list, { backup: true });
      return { ...same, updated: true };
    }
    const t = {
      id: trackId(spec.repo, spec.branch || (spec.discover ? 'watch' : spec.kind), nowMs), kind: spec.kind, repo: spec.repo, branch: spec.branch || '',
      url: spec.url || '', title: (spec.title || '').slice(0, 200), releaseTree: spec.releaseTree || '', askAuthors: spec.askAuthors ?? null,
      ...(spec.discover ? { discover: true } : {}), ...(spec.discoveredBy ? { discoveredBy: spec.discoveredBy } : {}), ...prefs,
      ...(spec.kind === 'branch' && noPushMsOf(env) ? { noPushMs: noPushMsOf(env) } : {}),
      ...(spec.briefFile ? { briefFile: spec.briefFile } : {}),
      ...(spec.parentId ? { parentId: spec.parentId } : {}), ...(spec.depth ? { depth: spec.depth } : {}),
      owner, createdMs: nowMs, active: true, memo: {}, view: null,
    };
    list.push(t);
    writeJson(p.tracked, list, { backup: true });
    return t;
  });
}

// The asks of a track (or of every branch track of repo + PR) up to now count as handled: the local session dealt with
// them another way (it merged the PR itself, the channel refused the PR for touching agent config, the session was
// told in its own chat). The hub stops showing them as waiting and stops reminding; a later ask still waits.
export function dismiss(p, { id, repo, pr }, nowMs = Date.now()) {
  return withLock(p, () => {
    const list = readJson(p.tracked, []);
    const hits = list.filter((t) => t && t.kind === 'branch' && (id ? t.id === id
      : String(t.repo ?? '').toLowerCase() === String(repo ?? '').toLowerCase() && Number.isInteger(pr) && t.memo?.pr === pr));
    if (!hits.length) return [];
    const map = readJson(p.handled, {}) ?? {};
    for (const t of hits) map[t.id] = nowMs;
    writeJson(p.handled, map);
    return hits.map((t) => t.id);
  });
}

// Call inside withLock: the unread news of one track leaves every queue, held copies included; a held copy with nothing
// left that needs someone goes too. A file that cannot be read or written keeps its events and stops nothing.
function dropEvents(p, trackId) {
  const others = (e) => e?.trackId !== trackId;
  for (const file of listJson(p.queues)) {
    try {
      const body = readJson(file, [], { cache: true });
      const events = Array.isArray(body) ? body : body?.events;
      if (!Array.isArray(events) || events.every(others)) continue;
      const left = events.filter(others);
      if (Array.isArray(body)) writeJson(file, left);
      else if (left.some((e) => !isInfoEvent(e))) writeJson(file, { ...body, events: left });
      else remove(file);
    } catch (err) { log(p, `untrack ${trackId}: news kept (${String(err?.message ?? err).slice(0, 200)})`); }
  }
}

export function untrack(p, id) {
  const done = withLock(p, () => {
    const list = readJson(p.tracked, []);
    const t = list.find((x) => x.id === id);
    if (!t) return false;
    t.active = false;
    t.endedMs = Date.now();
    t.view = { ...(t.view ?? {}), state: 'untracked', detail: 'untracked' };
    writeJson(p.tracked, list, { backup: true });
    dropEvents(p, id);
    return true;
  });
  if (done) refreshState(p);
  return done;
}

// Every track the session owns gets its current pid (a resumed session keeps its id, not its pid).
export function refreshOwnerPid(p, me) {
  withLock(p, () => {
    const list = readJson(p.tracked, []);
    let changed = false;
    for (const t of list) {
      if (t.active && t.owner?.sessionId === me.sessionId && t.owner.pid !== me.pid) { t.owner = { ...t.owner, pid: me.pid }; changed = true; }
    }
    if (changed) writeJson(p.tracked, list, { backup: true });
  });
}

export const HEARTBEAT_MS = 30_000;
// Longer than any single poll step (a gh call may take GH_AUTH_TIMEOUT_MS, the release git fetch 120 s); the daemon also
// beats between gh calls, so a slow poll never looks like a dead hub and never lets a second one start.
export const HUB_STALE_MS = 10 * HEARTBEAT_MS;
// The hub counts as running only while its pid lives AND it wrote a heartbeat lately: a pid left by a crash or a
// reboot may now belong to another process.
export function hubAlive(p, { nowMs = Date.now(), aliveFn = isAlive } = {}) {
  const rec = readJson(p.pid, null, { cache: true });
  if (!rec || !aliveFn(rec.pid)) return null;
  return nowMs - (rec.heartbeatMs ?? rec.startedMs ?? 0) < HUB_STALE_MS ? rec : null;
}

export function ensureHub(p, { spawnHub = defaultSpawn } = {}) {
  if (hubAlive(p)) return false;
  spawnHub(p);
  return true;
}

function defaultSpawn(p) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'daemon'], {
    detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, CLOUD_PILOT_DIR: p.dir },
    cwd: safeCwd(), // the daemon never runs inside a repository: every tool it starts is looked up from the home folder
  });
  child.unref();
}

function queueFile(p, sessionId) {
  return `${p.queues}/${sessionId.replace(/[^\w.-]/g, '_')}.json`;
}

const QUEUE_MAX = 500;
// `toastDue` is the hub's own mark on a queued event (see notifyUnread): never part of what a session gets.
const handOut = (events) => events.map(({ toastDue, ...e }) => e);

// Call inside withLock. Past QUEUE_MAX the oldest news that needs nobody (isInfoEvent) goes first, then the oldest
// non-urgent events; urgent ones (questions, merges) never do.
export function enqueue(p, sessionId, events) {
  if (!events.length) return;
  const file = queueFile(p, sessionId);
  let kept = [...readJson(file, [], { cache: true }), ...events];
  for (const drop of [isInfoEvent, (e) => !e.urgent]) {
    let extra = kept.length - QUEUE_MAX;
    if (extra > 0) kept = kept.filter((e) => (extra > 0 && drop(e) ? (extra -= 1, false) : true));
  }
  writeJson(file, kept);
}

// Call inside withLock: an heir takes over what was queued for one track of the dead (or deaf) owner; the owner's other
// tracks keep theirs. With nowMs the events count as arrived now: the heir is not judged deaf for what its predecessor
// left unread (ownerDeaf reads `at`).
export function moveQueue(p, fromSession, toSession, nowMs, trackId) {
  if (!fromSession || !toSession || fromSession === toSession || !trackId) return 0;
  const from = queueFile(p, fromSession);
  const old = readJson(from, [], { cache: true });
  const mine = old.filter((e) => e?.trackId === trackId);
  if (!mine.length) return 0;
  writeJson(from, old.filter((e) => e?.trackId !== trackId));
  enqueue(p, toSession, mine.map((e) => ({ ...e, handed_over: true, ...(Number.isFinite(nowMs) ? { at: nowMs } : {}) })));
  return mine.length;
}

// When a batch of queued events is due: null (nothing that needs anyone: empty, or only news that needs nobody, which
// stays queued), { settleMs } (still settling: the non-urgent events wait to be batched), or { due: true }. Only the
// events that need someone count for settling; once one is due, the news that needs nobody goes along with it.
function due(events, nowMs, settleMs) {
  const wake = events.filter((e) => !isInfoEvent(e));
  if (!wake.length) return null;
  const left = settleMs - (nowMs - Math.min(...wake.map((e) => e.at ?? nowMs)));
  return !wake.some((e) => e.urgent) && left > 0 ? { settleMs: left } : { due: true };
}

// One check of the caller's queue: { events } to report now, { settleMs } still settling, or null (empty, or only news
// that needs nobody: it stays queued until something that does arrives).
export function peekQueue(p, sessionId, { nowMs = Date.now(), settleMs = 60_000 } = {}) {
  return withLock(p, () => {
    const file = queueFile(p, sessionId);
    const q = readJson(file, [], { cache: true });
    const d = due(q, nowMs, settleMs);
    if (!d?.due) return d;
    writeJson(file, []);
    return { events: handOut(q) };
  });
}

// For a plugin that hands the events to its own session (kit-cloud): what peekQueue would report, but only for tracks
// this session registered itself. Events of branches a repo watch found on its own stay queued for a waiter that asks
// for them (hub-wait), so a session is never woken about cloud work it did not start. Questions are the exception: a
// cloud session that asks waits on someone, so the session watching its repository hears it, started there or not.
// hold: the taken events are also kept in <sid>.held.json until `take --ack`, so a session that closes (or a plugin
// that reloads) between taking and handing them to Claude loses nothing: a later take returns them again.
export const HOLD_RETRY_MS = 120_000;
const heldFile = (p, sessionId) => queueFile(p, sessionId).replace(/\.json$/, '.held.json');

export function takeOwn(p, sessionId, { nowMs = Date.now(), settleMs = 60_000, hold = false } = {}) {
  return withLock(p, () => {
    const file = queueFile(p, sessionId);
    const q = readJson(file, [], { cache: true });
    const held = hold ? readJson(heldFile(p, sessionId), null) : null;
    const again = held && Array.isArray(held.events) && nowMs - (held.heldMs ?? 0) >= HOLD_RETRY_MS ? held.events : [];
    if (!q.length && !again.length) return null;
    const found = new Set(readJson(p.tracked, []).filter((t) => t.discoveredBy && !t.claimed).map((t) => t.id));
    // Handed over from a session that ended: nobody else will read it, so this session hears it, watch-found or not.
    const kept = (e) => found.has(e.trackId) && !ASK_KINDS.has(e.kind) && !e.handed_over;
    const own = q.filter((e) => !kept(e));
    const d = due(own, nowMs, settleMs);
    if (!d?.due && !again.length) return d;
    const events = [...again, ...(d?.due ? handOut(own) : [])];
    if (d?.due) writeJson(file, q.filter(kept));
    if (hold) writeJson(heldFile(p, sessionId), { heldMs: nowMs, events: held && !again.length ? [...(held.events ?? []), ...events] : events });
    return { events };
  });
}

export function ackHeld(p, sessionId) {
  return withLock(p, () => { remove(heldFile(p, sessionId)); return true; });
}

export function takeReady(p, sessionId, opts = {}) {
  return peekQueue(p, sessionId, opts)?.events ?? null;
}

export function ownsActive(p, sessionId) {
  return readJson(p.tracked, []).some((t) => t.active && t.owner?.sessionId === sessionId);
}

function cmdWait(p, flags, { now = Date.now, nap = sleep, out = console.log } = {}) {
  const maxMs = Math.min(numberFlag(flags, 'max-min', 240), 1440) * 60_000;
  const settleMs = settleMsOf(flags);
  const me = caller();
  const waiterFile = waiterFileOf(p, me.sessionId, process.pid);
  writeJson(waiterFile, { ...me, waiterPid: process.pid, since: now() });
  markWaiting(p, me.sessionId, true);
  ensureHub(p);
  const start = now();
  let lastEnsure = start;
  try {
    for (;;) {
      const ready = takeReady(p, me.sessionId, { nowMs: now(), settleMs });
      if (ready) { out(JSON.stringify({ status: 'events', count: ready.length, events: ready })); return; }
      if (now() - start > 10_000 && !ownsActive(p, me.sessionId)) { out(JSON.stringify({ status: 'nothing-tracked' })); return; }
      if (now() - start >= maxMs) { out(JSON.stringify({ status: 'timeout', waited_min: Math.round(maxMs / 60000) })); return; }
      if (now() - lastEnsure > 60_000) { ensureHub(p); lastEnsure = now(); }
      nap(2000);
    }
  } finally {
    remove(waiterFile);
    if (!liveWaiters(p).some((w) => w.sessionId === me.sessionId)) markWaiting(p, me.sessionId, false);
  }
}

// The light waiter (hub-wait.sh) keeps a bash loop alive (a few MB) and calls node only to begin, to take events once
// its queue file holds some, and to end. These three are its steps.
function waiterFileOf(p, sessionId, waiterPid) {
  return `${p.waiters}/${sessionId.replace(/[^\w.-]/g, '_')}.${waiterPid}.json`;
}

// state.json's `waiting` list follows a waiter at once (the hub rewrites the whole file only on its next poll).
export function markWaiting(p, sessionId, on) {
  try { withLock(p, () => {
    const st = readJson(p.state, null);
    if (!st || !Array.isArray(st.waiting)) return;
    const set = new Set(st.waiting);
    if (on) set.add(sessionId); else set.delete(sessionId);
    writeJson(p.state, { ...st, waiting: [...set] });
  }); } catch { /* the next poll writes the list anyway */ }
}

function cmdWaitBegin(p, flags) {
  const me = caller();
  const waiterPid = Number(flags['waiter-pid']);
  if (!Number.isInteger(waiterPid) || waiterPid <= 0) throw new Error('--waiter-pid must be the waiting process id');
  writeJson(waiterFileOf(p, me.sessionId, waiterPid), { ...me, waiterPid, since: Date.now() });
  markWaiting(p, me.sessionId, true);
  refreshOwnerPid(p, me);
  ensureHub(p);
  console.log(queueFile(p, me.sessionId));
}

// Prints one JSON line: events / settling (with how long to sleep) / nothing-tracked; prints nothing when idle.
function cmdWaitTake(p, flags) {
  const me = caller();
  const settleMs = settleMsOf(flags);
  const since = numberFlag(flags, 'since', 0) * 1000;
  ensureHub(p);
  const got = peekQueue(p, me.sessionId, { settleMs });
  if (got?.events) { console.log(JSON.stringify({ status: 'events', count: got.events.length, events: got.events })); return; }
  if (got?.settleMs) { console.log(JSON.stringify({ status: 'settling', retry_sec: Math.max(1, Math.ceil(got.settleMs / 1000)) })); return; }
  if (since && Date.now() - since > 10_000 && !ownsActive(p, me.sessionId)) {
    console.log(JSON.stringify({ status: 'nothing-tracked' }));
  }
}

// One look, no waiting: { status: events | settling | empty }. kit-cloud runs it as its session (CLAUDE_CODE_SESSION_ID)
// when that session's queue file holds something, then hands the events to Claude in that session.
function cmdTake(p, flags) {
  const me = caller();
  // Run by the session's own process (its pid, as with wait-begin): a resumed session keeps its tracks, never handed
  // to another session or toasted as gone while it is open.
  if (!me.sessionId.startsWith('manual-')) refreshOwnerPid(p, me);
  const settleMs = settleMsOf(flags);
  if (flags.ack) { ackHeld(p, me.sessionId); console.log(JSON.stringify({ status: 'acked' })); return; }
  const got = takeOwn(p, me.sessionId, { settleMs, hold: Boolean(flags.hold) });
  if (got?.events) console.log(JSON.stringify({ status: 'events', count: got.events.length, events: got.events }));
  else if (got?.settleMs) console.log(JSON.stringify({ status: 'settling', retry_sec: Math.max(1, Math.ceil(got.settleMs / 1000)) }));
  else console.log(JSON.stringify({ status: 'empty' }));
}

function cmdWaitEnd(p, flags) {
  const me = caller();
  remove(waiterFileOf(p, me.sessionId, Number(flags['waiter-pid'])));
  if (!liveWaiters(p).some((w) => w.sessionId === me.sessionId)) markWaiting(p, me.sessionId, false);
  if (flags.timeout) console.log(JSON.stringify({ status: 'timeout', waited_min: Number(flags.timeout) }));
}

const PLAIN_ERRORS = {
  'no-gh': 'the GitHub CLI (gh) was not found; install it from https://cli.github.com',
  login: 'GitHub refused the login; run gh auth login',
  offline: 'GitHub cannot be reached right now; the hub keeps trying',
};
const plainError = (message) => PLAIN_ERRORS[errorKind(message)] ?? String(message).split('\n')[0];

// How old the last complete look may be before status and doctor say so: the interval, the round itself and some slack
// for a slow machine.
export const LOOK_SLACK_MS = 90_000;
const minutes = (ms) => `${Math.round(ms / 60_000)} min`;

// What state.json says about the age of what it shows: { ageMs, everyMs, late } of the last complete look (null: none
// yet, or nothing tracked) and the repos whose own last answer is older than that allows: { repo: ageMs }.
export function lookAge(state, nowMs = Date.now()) {
  const since = new Map(); // repo: when its oldest live row began; a look from before that is not late for it
  for (const r of state?.rows ?? []) if (r.active) since.set(r.repo, Math.min(since.get(r.repo) ?? Infinity, r.createdMs ?? 0));
  const { polledMs, intervalMs, looks } = state?.hub ?? {};
  if (!since.size || !Number.isFinite(polledMs)) return { look: null, behind: {} };
  const from = Math.max(polledMs, Math.min(...since.values()));
  const everyMs = intervalMs ?? POLL_MS;
  const late = (ms) => nowMs - ms > everyMs + LOOK_SLACK_MS;
  const known = Object.entries(looks ?? {}).filter(([repo]) => since.has(repo)).map(([repo, ms]) => [repo, Math.max(ms, since.get(repo))]);
  const old = known.filter(([, ms]) => late(ms));
  const behind = late(from) && old.length === known.length ? [] : old.map(([repo, ms]) => [repo, nowMs - ms]); // all of them: the look says it
  return { look: { ageMs: nowMs - from, everyMs, late: late(from) }, behind: Object.fromEntries(behind) };
}

// One line for the person when what is shown is old, else ''.
export function lateLook(state, nowMs = Date.now()) {
  const { look } = lookAge(state, nowMs);
  return look?.late ? `the last complete look at GitHub was ${minutes(look.ageMs)} ago (every ${minutes(look.everyMs)} is normal)` : '';
}

// Finished rows that say nothing of a cloud session: a watch handed to a session that has its own, a track merged into another.
const superseded = (r) => !r.active && (r.state === 'adopted' || (r.kind === 'repo' && r.state === 'parked' && /new owner/.test(r.detail ?? '')));

// The lines `status` prints. Rows that wait for someone (silent, asking, a failed CI) come first, then what runs, then what ended.
export function statusLines(state, { hub = null, all = false, nowMs = Date.now() } = {}) {
  const at = state.updatedMs ? new Date(state.updatedMs) : null;
  const updated = at ? (at.toDateString() === new Date(nowMs).toDateString() ? at.toLocaleTimeString() : at.toLocaleString()) : '-';
  const lines = [`cloud-pilot hub: ${hub ? `running (pid ${hub.pid})` : 'not running'} · updated ${updated}`];
  const late = lateLook(state, nowMs);
  if (late) lines.push(`Outdated: ${late}`);
  const { behind } = lookAge(state, nowMs);
  const errors = state.errors ?? {};
  for (const [repo, message] of Object.entries(errors)) lines.push(`Error: ${repo}: ${plainError(message)}${behind[repo] ? ` (last read ${minutes(behind[repo])} ago)` : ''}`);
  for (const [repo, ms] of Object.entries(behind)) if (!errors[repo]) lines.push(`Outdated: ${repo} was last read ${minutes(ms)} ago`);
  const every = state.rows ?? [];
  const rows = all ? every : every.filter((r) => !superseded(r));
  const waits = (r) => r.active && (r.state === 'silent' || r.state === 'question' || r.ci === 'failure');
  const extra = (r) => `${r.depth ? ` · depth ${r.depth}` : ''}${r.followUps ? ` · ${r.followUps} follow-up${r.followUps === 1 ? '' : 's'} open` : ''}`;
  const line = (r) => `${r.active ? '*' : '-'} ${String(r.account).padEnd(7)} ${r.repo.padEnd(34)} ${(r.branch || (r.kind === 'repo' ? '(whole repo)' : '(no branch)')).padEnd(30)} ${r.detail ?? ''}${extra(r)}  ${r.url ?? ''}`;
  const first = rows.filter(waits);
  const rest = [...rows.filter((r) => r.active && !waits(r)), ...rows.filter((r) => !r.active)];
  if (first.length) lines.push('Needs attention:', ...first.map(line), ...(rest.length ? ['Others:'] : []));
  lines.push(...rest.map(line));
  if (!rows.length) lines.push('No cloud sessions are tracked.');
  const hidden = every.length - rows.length;
  if (hidden) lines.push(`${hidden} finished ${hidden === 1 ? 'row' : 'rows'} followed elsewhere left out (cloud-pilot status --all)`);
  return lines;
}

function cmdStatus(p, flags) {
  const state = readJson(p.state, { rows: [] }, { cache: true });
  const hub = hubAlive(p);
  const lead = leadLine(p);
  console.log(flags.json ? JSON.stringify({ hub, ...state, ...lookAge(state), ...(lead ? { standIn: lead } : {}) }) : [...statusLines(state, { hub, all: Boolean(flags.all) }), ...(lead ? [lead] : [])].join('\n'));
}

// ---- the daemon -----------------------------------------------------------------------------------------------------

// Waiters whose waiting process still runs. Files of dead waiters are removed.
function liveWaiters(p, aliveFn = isAlive) {
  const out = [];
  for (const f of listJson(p.waiters)) {
    const w = readJson(f, null, { cache: true });
    if (w && aliveFn(w.waiterPid)) out.push(w);
    else remove(f);
  }
  return out;
}

export function writeState(p, extra = {}, nowMs = Date.now(), aliveFn = isAlive) {
  const open = {}; // open follow-ups by the track that suggested them
  for (const f of readFollowUps(p)) if (stateOf(f, nowMs) === 'open') open[f.parentId] = (open[f.parentId] ?? 0) + 1;
  const rows = readJson(p.tracked, [])
    .filter((t) => (t.active || nowMs - (t.endedMs ?? t.createdMs) < VIEW_FINISHED_MS) && !(t.view?.contained && !t.claimed))
    .map((t) => ({
      id: t.id, kind: t.kind, repo: t.repo, branch: t.branch, url: t.url, title: trackTitle(t) ?? t.title, active: t.active,
      ...(t.discover ? { discover: true } : {}), ...(t.discoveredBy && !t.claimed ? { discovered: true } : {}),
      ...(t.depth ? { depth: t.depth, parent: t.parentId } : {}), ...(open[t.id] ? { followUps: open[t.id] } : {}),
      account: t.owner?.account, ownerSessionId: t.owner?.sessionId, repoRoot: t.owner?.repoRoot, createdMs: t.createdMs,
      ...(t.view ?? { state: 'working', detail: 'waiting for the first check', lastActivityMs: t.createdMs }),
    }))
    .sort((a, b) => b.createdMs - a.createdMs);
  // Who still listens, and what waits unread per owner: a band can warn a session that owns live tracks but whose
  // waiter died (killed for memory, closed). Its queue is kept until a new waiter takes it.
  const owners = [...new Set(rows.filter((r) => r.active && r.ownerSessionId).map((r) => r.ownerSessionId))];
  // News that needs nobody (isInfoEvent) waits on purpose: it is not counted as unread.
  const queued = Object.fromEntries(owners.map((sid) => [sid, readJson(queueFile(p, sid), [], { cache: true }).filter((e) => !isInfoEvent(e)).length]).filter(([, n]) => n > 0));
  const waiting = [...new Set(liveWaiters(p, aliveFn).map((w) => w.sessionId))];
  const accounts = setAsideAccounts(p, nowMs);
  writeJson(p.state, { updatedMs: nowMs, rows, waiting, queued, ...(Object.keys(accounts).length ? { accounts } : {}), ...extra });
}

// After a client changed the tracks: the table follows at once, not only at the hub's next poll (there may be no hub).
export function refreshState(p) {
  try {
    withLock(p, () => {
      const { hub, errors } = readJson(p.state, {}, { cache: true }) ?? {};
      writeState(p, { ...(hub ? { hub } : {}), ...(errors ? { errors } : {}) });
    });
  } catch { /* the hub's next poll writes it */ }
}

export const ERROR_STREAK = 3; // consecutive failed polls of a repo before its owners get an "error" event
export const ERROR_GIVE_UP_MS = 24 * 3600_000; // this long of polls answered "no access" or "gone" ends the track
// Any other trouble (offline, gh missing or signed out) ends a track once its local session has been gone this long of
// failing polls: nobody is left to fix it. A repo track then parks after PARK_REPO_AFTER_MS, as it does when GitHub answers.
export const ERROR_ALONE_MS = OPEN_PR_ABANDON_MS;
const ERROR_GAP_MAX_MS = 2 * SLOW_POLL_MS; // one failed poll counts for at most this: a sleep or shutdown is not failing time
export const TOAST_EVERY_MS = 3600_000; // at most one toast per track per hour (questions excepted)
// An owner whose process runs but that has left an urgent event unread this long is not listening (a session with no
// waiter and no kit-cloud, a non-interactive claude -p, a reused pid): its events go to an heir or the person instead.
export const DEAF_MS = 15 * 60_000;

// Call inside withLock: whether the owner of a track has left an urgent event in its queue for DEAF_MS. Events of
// branches a watch found by itself are left there on purpose (for hub-wait) and do not count, questions excepted; nor
// does news that needs nobody (isInfoEvent), which waits on purpose for the next event that does.
export function ownerDeaf(p, t, nowMs = Date.now()) {
  const sid = t.owner?.sessionId;
  if (!sid) return false;
  const q = readJson(queueFile(p, sid), [], { cache: true });
  if (!q.length) return false;
  const found = new Set(readJson(p.tracked, [], { cache: true }).filter((x) => x.discoveredBy && !x.claimed).map((x) => x.id));
  const ats = q.filter((e) => e.urgent && !isInfoEvent(e) && (ASK_KINDS.has(e.kind) || e.handed_over || !found.has(e.trackId))).map((e) => e.at).filter(Number.isFinite);
  return ats.length > 0 && nowMs - Math.min(...ats) >= DEAF_MS;
}
export const PARK_REPO_AFTER_MS = 12 * 3600_000; // a repo track with nobody alive this long stops (no endless polling)

// Call inside withLock: deliver a track's events (owner, heir, or orphaned + a rate-limited toast).
function deliver(p, t, events, waiters, { nowMs, aliveFn, notify, alert, env, sessionOf }) {
  const deaf = ownerDeaf(p, t, nowMs);
  const dest = route(t, waiters, aliveFn, { deaf, sessionOf });
  const handed = Boolean(dest.newOwner) && handOver(p, t, dest.newOwner, nowMs);
  // Phone / command alerts (opt-in, see alerts.mjs): started now, never waited for, never fail the delivery. News that
  // needs nobody (isInfoEvent) alerts no one.
  const wake = events.filter((e) => !isInfoEvent(e));
  try { if (wake.length) alert(wake, { env, log: (line) => log(p, line) }); } catch (err) { log(p, `alert failed: ${String(err?.message ?? err).slice(0, 200)}`); }
  const ask = events.find((e) => ASK_KINDS.has(e.kind));
  let shown = false;
  if (dest.orphaned) {
    t.orphanedSinceMs ??= nowMs;
    shown = wake.some((e) => e.urgent) && toastUnread(t, events, { nowMs, notify, deaf });
  } else {
    delete t.orphanedSinceMs;
    // A live session got the reminder too; the person, who may be away from it, gets a toast as well.
    if (ask?.kind === 'question_waiting' && t.notify !== false) { notify('cloud-pilot', `${t.repo} ${t.branch || ''}: ${toastWhat(ask)}`); shown = true; }
  }
  // Nobody was told on the desktop yet: notifyUnread does it if the session leaves the event unread. Not for news of a
  // branch a watch found by itself, which waits on purpose (ownerDeaf).
  const due = (e) => !shown && e.urgent && !isInfoEvent(e) && t.notify !== false && (!t.discoveredBy || t.claimed || handed || ASK_KINDS.has(e.kind));
  enqueue(p, dest.to, events.map((e) => ({ ...e, at: nowMs, account: t.owner?.account, ...(handed ? { handed_over: true } : {}), ...(due(e) ? { toastDue: true } : {}) })));
  log(p, `events ${t.id} -> ${dest.to}: ${events.map((e) => e.kind).join(',')}`);
}

// Tells the person about events no session reads, at most once an hour per track; a question is never held back by that
// limit (a toast for a conflict must not hide the question after it). Returns whether a toast was shown.
function toastUnread(t, events, { nowMs, notify, deaf }) {
  const ask = events.find((e) => ASK_KINDS.has(e.kind));
  if (t.notify === false || (!ask && nowMs - (t.lastToastMs ?? 0) < TOAST_EVERY_MS)) return false;
  t.lastToastMs = nowMs;
  const first = ask ?? events.find((e) => e.urgent && !isInfoEvent(e)) ?? events[0];
  const why = deaf ? 'its local session is not reading cloud news' : 'its local session has ended';
  const sid = String(t.owner?.sessionId ?? '');
  const todo = inheritable(t) || !sid ? 'open Claude to handle it' : `resume that Claude session (${sid.slice(0, 8)}) to handle it`;
  notify('cloud-pilot', `${t.repo} ${t.branch || ''}: ${toastWhat(first)}${events.length > 1 ? ` (+${events.length - 1})` : ''} - ${why}; ${todo}`);
  return true;
}

// Urgent events still in a queue that nobody was told about: a toast once their session has ended or has left them
// unread for DEAF_MS. Run from the daemon loop, not from a poll: after `merged` there may be nothing left to poll.
// Returns how many still wait for their toast (the hub does not exit before that is 0).
export function notifyUnread(p, { nowMs = Date.now(), notify = toast, aliveFn = isAlive, sessionOf = sessionOfPid } = {}) {
  return withLock(p, () => {
    const list = readJson(p.tracked, []);
    const waiters = liveWaiters(p, aliveFn);
    let left = 0;
    let told = false;
    for (const file of listJson(p.queues)) {
      const q = readJson(file, [], { cache: true });
      if (!Array.isArray(q) || !q.some((e) => e?.toastDue)) continue;
      let changed = false;
      for (const id of new Set(q.filter((e) => e.toastDue).map((e) => e.trackId))) {
        const mine = q.filter((e) => e.toastDue && e.trackId === id);
        const t = list.find((x) => x.id === id);
        let settled = !t || t.notify === false || t.view?.state === 'untracked'; // nobody wants it told, or it is long over
        if (!settled) {
          const gone = route(t, waiters, aliveFn, { sessionOf }).orphaned;
          settled = (gone || nowMs - Math.min(...mine.map((e) => e.at ?? nowMs)) >= DEAF_MS) && toastUnread(t, mine, { nowMs, notify, deaf: !gone });
          told ||= settled;
        }
        if (settled) { for (const e of mine) delete e.toastDue; changed = true; } else left += mine.length;
      }
      if (changed) writeJson(file, q);
    }
    if (told) writeJson(p.tracked, list, { backup: true });
    return left;
  });
}

// Call inside withLock: the track gets its new owner; a new session also gets what was queued for the old one.
function handOver(p, t, newOwner, nowMs) {
  const handed = newOwner.sessionId !== t.owner?.sessionId;
  if (handed) {
    log(p, `track ${t.id} handed from ${t.owner?.sessionId} to ${newOwner.sessionId}`);
    moveQueue(p, t.owner?.sessionId, newOwner.sessionId, nowMs, t.id);
  }
  t.owner = newOwner;
  return handed;
}

// Call inside withLock, on a poll with no news for the track: an owner that ended (or stopped reading, or whose process
// now runs another session) still hands the track and its queue to whoever listens, so nothing waits on a closed
// session until the next event. A watch
// handed to a session that already watches the repository is closed instead: one watch per session is enough.
function settleOwner(p, t, list, waiters, { nowMs, aliveFn, sessionOf }) {
  const dest = route(t, waiters, aliveFn, { deaf: ownerDeaf(p, t, nowMs), sessionOf });
  if (dest.orphaned) { t.orphanedSinceMs ??= nowMs; return; }
  delete t.orphanedSinceMs;
  if (!dest.newOwner) return;
  const twin = t.kind === 'repo' && t.discover && dest.newOwner.sessionId !== t.owner?.sessionId
    && list.some((x) => x !== t && x.active && x.kind === 'repo' && x.discover && x.repo.toLowerCase() === t.repo.toLowerCase() && x.owner?.sessionId === dest.newOwner.sessionId);
  handOver(p, t, dest.newOwner, nowMs);
  if (twin) {
    t.active = false; t.endedMs = nowMs;
    t.view = { ...(t.view ?? {}), state: 'parked', detail: 'stopped: the new owner already watches this repository' };
  }
}

const toastWhat = (e) => (e.kind === 'follow-up' ? `a next session is suggested (${e.slug})` : e.kind === 'question_waiting' ? `a question has waited ${e.waiting_min} min for an answer${e.pr ? ` (PR #${e.pr})` : ''}` : e.kind);

const releases = makeReleases();
// A session merges first and often finishes its PR body after that, so the PR of a track that just ended is still read this long.
export const AFTER_END_MS = 30 * 60_000;
const endedNow = (t, nowMs) => !t.active && t.kind === 'branch' && Boolean(t.branch) && !inheritable(t) && ['done', 'closed'].includes(t.view?.state) && nowMs - (t.endedMs ?? 0) < AFTER_END_MS;
// Tracks whose stall nudge never arrived: { id: reason }, kept until the next look tells their session.
const failedNudges = new Map();
const SLOW_LOOK_MS = 60_000; // hub.log names a repo that took longer

// One round: a look at every repo with active tracks, side by side, so a slow or dead one holds up no other. Injectable:
// api, publicKey, nowMs, notify, aliveFn, cleanup, env, alert (phone alerts), autofix (tell the session to fix its failed
// CI or conflict). For the daemon: `busy` holds the repos an earlier round is still reading (left out of this one),
// `current()` turns false when this hub must not write any more, `onLook(repo, error)` follows each finished look.
export async function pollOnce(p, { busy = new Set(), onLook = () => {}, aliveFn = isAlive, sessionOf = sessionOfPid, ...opts } = {}) {
  const ctx = { nowMs: Date.now(), publicKey: null, notify: toast, env: process.env, alert: alertEvents, autofix: startAutofix, stallNudge: startStallNudge, release: releases, current: () => true, ...opts, aliveFn, sessionOf };
  const watched = (t) => t.active || endedNow(t, ctx.nowMs);
  const all = readJson(p.tracked, []).filter(watched);
  const active = all.filter((t) => t.active);
  const errors = {};
  let broken = 0;
  await Promise.all([...new Set(all.map((t) => t.repo))].filter((repo) => !busy.has(repo)).map(async (repo) => {
    busy.add(repo);
    const began = Date.now();
    try {
      const error = await lookAt(p, repo, ctx);
      const took = Date.now() - began;
      if (took > SLOW_LOOK_MS) log(p, `look at ${repo} took ${Math.round(took / 1000)} s`);
      if (!ctx.current()) return;
      if (error) errors[repo] = error;
      onLook(repo, error);
    } catch (err) {
      // A busy lock, a file a scanner holds: this repo's look is made again, the others go on.
      broken += 1;
      log(p, `look at ${repo} failed: ${String(err.stack || err).split('\n').slice(0, 4).join(' | ')}`);
    } finally { busy.delete(repo); }
  }));
  if (ctx.current()) {
    const live = new Set([...all, ...readJson(p.tracked, []).filter(watched)].map((t) => t.repo));
    const snaps = readJson(p.snapshots, {}, { cache: true });
    const kept = Object.entries(snaps).filter(([repo]) => live.has(repo));
    if (kept.length < Object.keys(snaps).length) writeJson(p.snapshots, Object.fromEntries(kept));
    ctx.api.flush?.();
  }
  return { errors, broken, waiters: listeners(p, ctx).length, active: active.length };
}

// Who listens: running waits, then sessions whose repo watch is live (their kit-cloud band takes their queue).
const listeners = (p, { aliveFn, sessionOf }) => [...liveWaiters(p, aliveFn), ...watchersOf(readJson(p.tracked, []), aliveFn, sessionOf)];

// The same path asked for twice in one look is one call.
function oneLook(api) {
  const seen = new Map();
  return { get(path, opts) { if (!seen.has(path)) seen.set(path, (async () => api.get(path, opts))()); return seen.get(path); } };
}

// One look at one repo: first every read (GitHub, nothing written but an adopted branch), then in one go, with no wait in
// between, what they mean for its tracks. Resolves the error of a repo that could not be read, else null.
async function lookAt(p, repo, ctx) {
  const { api, publicKey, nowMs, aliveFn, sessionOf, cleanup, env, autofix, release, current } = ctx;
  const mine = () => readJson(p.tracked, []).filter((t) => t.active && t.repo === repo);
  const also = readJson(p.tracked, []).filter((t) => t.repo === repo && endedNow(t, nowMs)).map((t) => t.branch);
  const before = readJson(p.snapshots, {}, { cache: true })[repo];
  const reads = oneLook(api);
  let tracks = mine();
  let now;
  let error = null;
  try {
    if ((await adoptBranches(p, reads, repo, tracks, nowMs, current)).length) tracks = mine();
  } catch (err) { log(p, `adopt ${repo} failed: ${String(err.message).slice(0, 200)}`); }
  try {
    now = await snapshot(reads, repo, tracks, { nowMs, publicKey, prev: before, release, also });
  } catch (err) { error = String(err.message).slice(0, 300); }
  if (!current()) return error;
  const waiters = listeners(p, ctx);
  if (error) {
    log(p, `poll ${repo} failed: ${error}`);
    const kind = errorKind(error);
    const offline = kind === 'offline'; // passes by itself and says nothing of the repository: only state.json shows it
    withLock(p, () => { // after ERROR_STREAK failures in a row the owners hear it once
      const list = readJson(p.tracked, []);
      for (const t of list.filter((x) => x.active && x.repo === repo)) {
        const m = t.memo ?? {};
        const failed = Math.min(nowMs - (m.errLastMs ?? nowMs), ERROR_GAP_MAX_MS);
        const alone = route(t, waiters, aliveFn, { sessionOf }).orphaned;
        t.memo = {
          ...m, errLastMs: nowMs, errAloneMs: alone ? (m.errAloneMs ?? 0) + failed : 0,
          ...(offline ? {} : { errStreak: (m.errStreak ?? 0) + 1, errForMs: (m.errForMs ?? 0) + (kind === 'denied' ? failed : 0) }),
        };
        // A branch the watch found by itself was never asked for: its trouble shows in the band, not as a toast.
        if (!offline && t.memo.errStreak === ERROR_STREAK && !t.discoveredBy) deliver(p, t, [{ kind: 'error', urgent: true, repo, branch: t.branch || undefined, url: t.url || undefined, trackId: t.id, message: error }], waiters, ctx);
        if (t.kind === 'repo' && t.memo.errAloneMs >= PARK_REPO_AFTER_MS) {
          t.active = false; t.endedMs = nowMs;
          t.view = { ...(t.view ?? {}), state: 'parked', detail: 'stopped: no local session is watching' };
        } else if (t.memo.errForMs >= ERROR_GIVE_UP_MS || t.memo.errAloneMs >= ERROR_ALONE_MS) { // a deleted repo is not polled forever
          const limit = t.memo.errForMs >= ERROR_GIVE_UP_MS ? ERROR_GIVE_UP_MS : ERROR_ALONE_MS;
          t.active = false; t.endedMs = nowMs;
          t.view = { ...(t.view ?? {}), state: 'error', detail: `stopped: GitHub unreadable for ${Math.round(limit / 3600000)} h` };
          if (!t.discoveredBy) deliver(p, t, [{ kind: 'error', urgent: true, final: true, repo, branch: t.branch || undefined, url: t.url || undefined, trackId: t.id, message: `${error} (tracking stopped)` }], waiters, ctx);
        }
      }
      writeJson(p.tracked, list, { backup: true });
    });
    return error;
  }
  try {
    if (adoptSessionBranch(p, repo, now, nowMs).length) tracks = readJson(p.tracked, []).filter((t) => t.active && t.repo === repo);
  } catch (err) { log(p, `adopt ${repo} failed: ${String(err.message).slice(0, 200)}`); }
  try {
    if (claimSiblings(p, repo, now, nowMs).length) tracks = readJson(p.tracked, []).filter((t) => t.active && t.repo === repo);
  } catch (err) { log(p, `claim ${repo} failed: ${String(err.message).slice(0, 200)}`); }
  // Tracks the local session dismissed: their asks before that count as handled (events.mjs openAsks).
  let handled = {};
  try { handled = readJson(p.handled, {}) ?? {}; } catch { handled = {}; }
  const merged = []; // branches to delete once this look is on record
  for (const t0 of tracks) {
    const nudgeFailed = failedNudges.get(t0.id);
    failedNudges.delete(t0.id);
    const r = trackEvents({ ...t0, ...(Number.isFinite(handled[t0.id]) ? { handledMs: handled[t0.id] } : {}), ...(nudgeFailed ? { nudgeFailed } : {}) }, before, now, nowMs);
    let mergedOk = false;
    withLock(p, () => {
      const list = readJson(p.tracked, []);
      const t = list.find((x) => x.id === t0.id);
      if (!t || !t.active) return; // untracked meanwhile
      // A started session that never pushed sets its account aside; any push by a session of that account clears it.
      const account = t.owner?.account;
      const noPush = r.events.find((e) => e.kind === 'no-push');
      if (account && noPush) {
        // An account that reached GitHub lately is not set aside: this silence is something else.
        const evidence = silenceEvidence(list, t, nowMs);
        noPush.note += ` ${evidence.text}`;
        if (!evidence.reaches && setAside(p, account, { repo: t.repo, branch: t.branch, url: t.url, title: trackTitle(t) ?? t.title, trackId: t.id }, nowMs)) {
          log(p, `account ${account} set aside: ${t.repo} ${t.branch} pushed nothing`);
        }
        const aside = Boolean(setAsideOf(p, account, nowMs));
        noPush.account_set_aside = aside;
        if (aside) noPush.note += ` Account ${account} is set aside: cloud-pilot start refuses it until one of its sessions pushes, until the person has found the cause and runs cloud-pilot account --ok ${account}, or for ${ASIDE_MS / 3600_000} h. Do not start this task in the cloud again meanwhile.`;
      }
      // Level-triggered: any push by a session of a set-aside account, after it was set aside, brings it back.
      // Only a commit or a new PR counts: a comment or a merge by the local side moves the PR's updated_at too.
      const tipMs = now.branches?.[t.branch]?.exists ? (now.branches[t.branch].tipMs ?? 0) : 0;
      const prMs = toMsOf(now.prs?.[t.branch]?.createdAt) || 0;
      const pushedMs = Math.max(tipMs, prMs, tipMs ? 0 : t.view?.pushedMs ?? 0); // a branch deleted since still counts for its account
      if (r.memo.sawBranch && pushedMs) r.view = { ...r.view, pushedMs };
      const entry = account && !t.discoveredBy ? setAsideOf(p, account, nowMs) : null;
      if (entry && r.memo.sawBranch && pushedMs > (entry.sinceMs ?? Infinity) && clearAside(p, account, nowMs)) {
        log(p, `account ${account} back: ${t.repo} ${t.branch} pushed`);
      }
      t.memo = { ...r.memo, errStreak: 0, errForMs: 0, errAloneMs: 0, errLastMs: null };
      t.view = r.view;
      // A question still unanswered is told again, to the session and the person, until it is answered.
      const remind = r.active ? askReminder(t, nowMs) : null;
      if (remind) r.events.push(remind);
      if (!r.active) { t.active = false; t.endedMs = nowMs; }
      r.events = nudgeFirst(p, t, r.events, now.prs?.[t.branch], list, ctx);
      const next = admitFollowUps(p, t, r.events.filter((e) => e.kind === 'follow-up'), nowMs);
      r.events = [...r.events.filter((e) => e.kind !== 'follow-up'), ...next.events];
      if (r.events.length) {
        // A failed CI or a merge conflict of a branch track goes back to the session that made the PR (at most twice
        // per commit). Started in the background; the event says whether a notice was dispatched.
        if (t.kind === 'branch') {
          for (const e of r.events) {
            // A follow-up (events.mjs autofixFollowUp) already carries its autofix: it goes to the person, not back.
            if ((e.kind !== 'ci-failed' && e.kind !== 'conflict') || e.autofix) continue;
            try { e.autofix = autofix(t, e, now.prs?.[t.branch], { env, nowMs, log: (line) => log(p, line), tracked: list }); } catch (err) {
              log(p, `autofix ${t.id} failed: ${String(err?.message ?? err).slice(0, 200)}`);
              e.autofix = { sent: false, reason: 'autofix failed (see hub.log)' };
            }
            // Sent: watched, so a state that still holds AUTOFIX_GRACE_MS later is told after all.
            const head = now.prs?.[t.branch]?.headSha;
            if (e.autofix?.sent === true && head) t.memo = { ...t.memo, autofixWatch: { ...(t.memo?.autofixWatch ?? {}), [e.kind]: { head, ms: nowMs } } };
          }
        }
        try { deliver(p, t, r.events, waiters, ctx); next.commit(); } catch (err) { log(p, `deliver ${t.id} failed: ${err.message}`); }
      }
      else if (t.active) settleOwner(p, t, list, waiters, ctx);
      if (t.kind === 'repo' && t.orphanedSinceMs && nowMs - t.orphanedSinceMs >= PARK_REPO_AFTER_MS) {
        t.active = false; t.endedMs = nowMs;
        t.view = { ...(t.view ?? {}), state: 'parked', detail: 'stopped: no local session is watching' };
        log(p, `repo track ${t.id} parked: no live session for ${Math.round(PARK_REPO_AFTER_MS / 3600000)} h`);
      }
      mergedOk = r.events.some((e) => e.kind === 'merged');
      writeJson(p.tracked, list, { backup: true });
    });
    if ((cleanup ?? t0.deleteMerged === true) && mergedOk && t0.kind === 'branch' && t0.branch) merged.push([t0.branch, r.events.find((e) => e.kind === 'merged')]);
  }
  if (also.length) lateFollowUps(p, repo, now, waiters, ctx);
  discover(p, repo, tracks, before, now, nowMs);
  writeJson(p.snapshots, { ...readJson(p.snapshots, {}, { cache: true }), [repo]: now }); // per repo: a crash later does not replay this repo's events
  for (const [branch, event] of merged) await cleanupBranch(p, api, repo, branch, event);
  return null;
}

// Call inside withLock. A session this side started that went silent is told to go on once, before its local session hears
// of it; the event comes NUDGE_GRACE_MS later when the silence lasts (events.mjs), or now when nothing could be sent or the
// session's own status line already says that it waits.
function nudgeFirst(p, t, events, pr, list, { stallNudge, env, nowMs }) {
  const e = events.find((x) => x.kind === 'stalled');
  if (!e || e.nudge || inheritable(t) || waitsForSomeone(pr?.flag)) return events;
  let res;
  try {
    res = stallNudge(t, { env, tracked: list, log: (line) => log(p, line), onFail: (reason) => failedNudges.set(t.id, reason) });
  } catch (err) { res = { sent: false, reason: String(err?.message ?? err).slice(0, 200) }; }
  if (!res?.sent) { e.nudge = { sent: false, reason: res?.reason ?? 'unknown' }; return events; }
  t.memo.stallNudge = { last: t.memo.stalledAt, ms: nowMs };
  return events.filter((x) => x !== e);
}

// Follow-ups a PR body names after its track ended (merged, or closed as done).
function lateFollowUps(p, repo, now, waiters, ctx) {
  withLock(p, () => {
    const list = readJson(p.tracked, []);
    let changed = false;
    for (const t of list.filter((x) => x.repo === repo && endedNow(x, ctx.nowMs))) {
      const pr = now.prs?.[t.branch];
      if (!pr || pr.number !== t.memo?.pr) continue;
      const was = t.memo.blocked;
      const found = followUpEvents(t, pr, t.memo, ctx.nowMs);
      if (t.memo.blocked !== was) changed = true;
      if (!found.length) continue;
      const next = admitFollowUps(p, t, found, ctx.nowMs);
      if (next.events.length) { deliver(p, t, next.events, waiters, ctx); next.commit(); }
      changed = true;
    }
    if (changed) writeJson(p.tracked, list, { backup: true });
  });
}

// A cloud session is told its branch (claude/<slug>) but usually pushes claude/<slug>-<random> (claude/fix-login-a1-968lrs
// for claude/fix-login). A branch track whose own branch never showed up adopts such a branch: the newest one whose tip is
// not older than the track, that no other track owns and that no longer registered slug claims. The track keeps its id, owner
// and settings (deleteMerged included); a track the repo watcher made for that branch meanwhile ends and hands over its memo.
export const ADOPT_WINDOW_MS = 4 * 3600_000; // a track looks for its real branch this long after it was made
const ADOPT_SLACK_MS = 10 * 60_000; // a tip this much older than the track still counts (the session pushed before the track)
const toMsOf = (iso) => (typeof iso === 'string' ? Date.parse(iso) : NaN);

export async function adoptBranches(p, api, repo, tracks, nowMs = Date.now(), current = () => true) {
  const lower = repo.toLowerCase();
  const want = tracks.filter((t) => t.active && t.kind === 'branch' && t.branch && !t.requestedBranch && !t.discoveredBy
    && !t.memo?.sawBranch && nowMs - t.createdMs < ADOPT_WINDOW_MS);
  if (!want.length) return [];
  const adopted = [];
  const names = claudeRefs(await api.get(claudeRefsPath(repo))).map((r) => r.branch);
  for (const t of want) {
    if (names.includes(t.branch)) continue; // its own branch exists: nothing to adopt
    const all = readJson(p.tracked, []).filter((x) => x.active && x.kind === 'branch' && x.repo.toLowerCase() === lower);
    const claims = (x, b) => b === x.branch || b.startsWith(`${x.requestedBranch || x.branch}-`);
    const cands = names.filter((b) => b.startsWith(`${t.branch}-`) && BRANCH_RE.test(b) && !b.includes('..')
      // a longer registered slug (claude/email-templates beside claude/email) or a track already on it wins
      && !all.some((x) => x.id !== t.id && !x.discoveredBy && (x.branch === b || (claims(x, b) && (x.requestedBranch || x.branch).length > t.branch.length))));
    let best = null;
    for (const b of cands) {
      const head = await api.get(`repos/${repo}/branches/${encodeURIComponent(b)}`);
      const tipMs = toMsOf(head?.commit?.commit?.committer?.date);
      if (!Number.isFinite(tipMs) || tipMs < t.createdMs - ADOPT_SLACK_MS) continue; // an older session's branch
      if (!best || tipMs > best.tipMs) best = { branch: b, tipMs };
    }
    if (!best || !current()) continue;
    withLock(p, () => {
      const list = readJson(p.tracked, []);
      const me = list.find((x) => x.id === t.id);
      if (!me || !me.active || me.requestedBranch) return;
      const twin = list.find((x) => x.active && x.id !== me.id && x.kind === 'branch' && x.repo.toLowerCase() === lower && x.branch === best.branch);
      if (twin && !twin.discoveredBy) return; // someone tracks it by hand meanwhile
      me.requestedBranch = me.branch;
      me.branch = best.branch;
      if (twin) { // the watcher's track for the same branch: its events were already sent, keep its memo
        me.memo = { ...(me.memo ?? {}), ...(twin.memo ?? {}) };
        twin.active = false; twin.endedMs = nowMs;
        twin.view = { ...(twin.view ?? {}), state: 'adopted', detail: `followed by track ${me.id}` };
      }
      writeJson(p.tracked, list, { backup: true });
      adopted.push(me.id);
      log(p, `track ${me.id}: ${me.requestedBranch} is pushed as ${me.branch}; following it${twin ? ` (track ${twin.id} merged in)` : ''}`);
    });
  }
  return adopted;
}

// A session tracked by its link only (its brief named no branch, or `track --url`): once a PR's body carries that link
// (poll.mjs keeps such a PR), the track follows the PR's branch. When another track already follows it, this one ends.
// Only a PR that is open or was opened since: one finished before is the session's earlier task, not what is followed.
export function adoptSessionBranch(p, repo, now, nowMs = Date.now()) {
  const lower = repo.toLowerCase();
  if (!Object.values(now?.prs ?? {}).some((pr) => pr.sessionId)) return [];
  return withLock(p, () => {
    const list = readJson(p.tracked, []);
    const done = [];
    for (const me of list) {
      const sid = me.active && me.kind === 'branch' && !me.branch && me.repo.toLowerCase() === lower ? sessionIdOf(me.url) : null;
      if (!sid) continue;
      const found = Object.entries(now.prs).filter(([, pr]) => pr.sessionId === sid && (pr.state === 'open' || toMsOf(pr.createdAt) >= me.createdMs - TRACK_GRACE_MS))
        .sort(([, a], [, b]) => Number(b.state === 'open') - Number(a.state === 'open') || b.number - a.number)[0]?.[0];
      if (!found) continue;
      const twin = list.find((x) => x !== me && x.active && x.kind === 'branch' && x.repo.toLowerCase() === lower && x.branch === found);
      const [stays, ends] = twin && (!twin.discoveredBy || twin.claimed) ? [twin, me] : [me, twin];
      if (ends?.depth && !stays.depth) Object.assign(stays, { parentId: ends.parentId, depth: ends.depth });
      if (stays === me) me.branch = found;
      if (ends) { ends.active = false; ends.endedMs = nowMs; ends.view = { ...(ends.view ?? {}), state: 'adopted', detail: `followed by track ${stays.id}` }; }
      done.push(me.id);
      log(p, `track ${me.id}: its session's PR is on ${found}; ${stays === me ? 'following it' : `track ${stays.id} already does`}`);
    }
    if (done.length) writeJson(p.tracked, list, { backup: true });
    return done;
  });
}

// Watch-only repo tracks: each claude/* branch that appeared since the last look becomes a branch track owned by the
// watching session. The first look takes only branches with an open PR (older branches are history, not sessions).
export function discover(p, repo, tracks, prev, now, nowMs = Date.now()) {
  const watcher = tracks.find((t) => t.kind === 'repo' && t.discover);
  if (!watcher || !now.refs) return [];
  // Only a look made while this watch existed counts as "before": an older one (a watch that parked and came back)
  // would make every branch pushed since look new.
  const before = prev?.refs && (prev.at ?? 0) >= watcher.createdMs ? new Set(prev.refs.map((r) => r.branch)) : null;
  const fresh = now.refs.filter((r) => (before ? !before.has(r.branch) : now.prs[r.branch]?.state === 'open'));
  if (!fresh.length) return [];
  const added = [];
  for (const r of fresh.slice(0, 20)) { // a burst of branches never floods the tracker
    if (!BRANCH_RE.test(r.branch) || r.branch.includes('..')) continue;
    const all = readJson(p.tracked, []);
    const taken = all.some((t) => t.active && t.kind === 'branch' && t.repo.toLowerCase() === repo.toLowerCase() && t.branch === r.branch);
    if (taken) continue;
    const parent = siblingParent(all, repo, now.prs?.[r.branch]?.sessionId, nowMs);
    if (parent) {
      const t = addTrack(p, siblingSpec(parent, repo, r.branch), parent.owner, nowMs);
      added.push(t.id);
      log(p, `watch ${repo}: ${r.branch} belongs to the cloud session of track ${parent.id}; tracked as ${t.id} for ${parent.owner?.sessionId}`);
      continue;
    }
    // The title is the branch name: a PR title is the PR author's text and never becomes a title (events carry it as untrusted_title).
    const t = addTrack(p, { kind: 'branch', repo, branch: r.branch, url: '', title: r.branch, discoveredBy: watcher.id, notify: watcher.notify }, watcher.owner, nowMs);
    added.push(t.id);
    log(p, `watch ${repo}: tracking new branch ${r.branch} as ${t.id}`);
  }
  return added;
}

// A cloud session may push more than the branch it was started on (it may push a second claude/* branch and open its PR there). Claude Code ends each PR body with the
// link of the session that wrote it; a track whose own session link has the same id is that branch's parent. Only the
// id is read (sessionFromBody keeps nothing else), and only a session id some track already holds gives ownership.
export const SIBLING_WINDOW_MS = 24 * 3600_000;
export function siblingParent(list, repo, sessionId, nowMs = Date.now()) {
  if (typeof sessionId !== 'string' || !/^session_[A-Za-z0-9]{8,64}$/.test(sessionId)) return null;
  const lower = String(repo).toLowerCase();
  const hits = (Array.isArray(list) ? list : []).filter((t) => t && t.kind === 'branch' && (!t.discoveredBy || t.claimed)
    && t.owner?.sessionId && String(t.repo ?? '').toLowerCase() === lower && sessionIdOf(t.url) === sessionId
    && (t.active || nowMs - (t.endedMs ?? t.createdMs ?? 0) < SIBLING_WINDOW_MS));
  hits.sort((a, b) => (Number(Boolean(b.active)) - Number(Boolean(a.active))) || ((b.createdMs ?? 0) - (a.createdMs ?? 0)));
  return hits[0] ?? null;
}

const siblingSpec = (parent, repo, branch) => ({
  kind: 'branch', repo, branch, url: parent.url,
  title: `${String(parent.title || parent.branch || '').slice(0, 150)} (${branch})`,
  notify: parent.notify, deleteMerged: parent.deleteMerged === true, parentId: parent.parentId, depth: parent.depth,
});

// A branch the watch found before its PR showed whose cloud session it is: once the PR links a tracked session, the
// branch moves to that track's owner as its own (claimed), with what was queued for it so far. Inside one lock.
export function claimSiblings(p, repo, now, nowMs = Date.now()) {
  const lower = String(repo).toLowerCase();
  return withLock(p, () => {
    const list = readJson(p.tracked, []);
    const moved = [];
    for (const t of list) {
      if (!t.active || t.kind !== 'branch' || !t.discoveredBy || t.claimed || String(t.repo).toLowerCase() !== lower) continue;
      const parent = siblingParent(list, repo, now?.prs?.[t.branch]?.sessionId, nowMs);
      if (!parent) continue;
      const from = t.owner?.sessionId;
      const spec = siblingSpec(parent, repo, t.branch);
      Object.assign(t, { owner: { ...parent.owner }, url: spec.url, title: spec.title, localTitle: true, claimed: true, notify: spec.notify, ...(spec.depth ? { parentId: spec.parentId, depth: spec.depth } : {}) });
      const n = moveTrackEvents(p, t.id, from, parent.owner.sessionId);
      log(p, `track ${t.id} (${t.branch}) belongs to the cloud session of track ${parent.id}: now ${parent.owner.sessionId}'s${n ? `, ${n} queued event(s) moved` : ''}`);
      moved.push(t.id);
    }
    if (moved.length) writeJson(p.tracked, list, { backup: true });
    return moved;
  });
}

// Call inside withLock: the queued events of one track go from one session's queue to another's.
function moveTrackEvents(p, trackId, fromSession, toSession) {
  if (!fromSession || !toSession || fromSession === toSession) return 0;
  const from = queueFile(p, fromSession);
  const q = readJson(from, []);
  const mine = q.filter((e) => e?.trackId === trackId);
  if (!mine.length) return 0;
  writeJson(from, q.filter((e) => e?.trackId !== trackId));
  enqueue(p, toSession, mine);
  return mine.length;
}

// Delete a merged claude/* branch only when its tip is still the merged PR's head: new work pushed after the merge
// (or a reused branch name) is never deleted.
async function cleanupBranch(p, api, repo, branch, merged) {
  try {
    if (!/^claude\//.test(branch)) return;
    const tip = api.tipSha ? await api.tipSha(repo, branch) : merged?.head_sha;
    if (!tip) { log(p, `branch ${repo}:${branch} already gone`); return; }
    if (!merged?.head_sha || tip !== merged.head_sha) { log(p, `branch ${repo}:${branch} kept: tip ${tip.slice(0, 9)} is not the merged head ${String(merged?.head_sha).slice(0, 9)}`); return; }
    // Only a merge into the repository's default branch counts: a PR merged into some other branch (one anyone with
    // push rights could open) never deletes the person's branch.
    const defaultBranch = (await api.get(`repos/${repo}`))?.default_branch;
    if (!defaultBranch || merged.base_ref !== defaultBranch) { log(p, `branch ${repo}:${branch} kept: merged into ${merged.base_ref || '?'}, not the default branch`); return; }
    await api.del(`repos/${repo}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`);
    log(p, `deleted merged branch ${repo}:${branch}`);
  } catch (err) {
    log(p, `branch cleanup ${repo}:${branch} failed: ${err.message}`);
  }
}

function prune(p, nowMs = Date.now(), aliveFn = isAlive) {
  withLock(p, () => {
    const list = readJson(p.tracked, []);
    const kept = list.filter((t) => t.active || nowMs - (t.endedMs ?? t.createdMs) < KEEP_FINISHED_MS);
    if (kept.length !== list.length) writeJson(p.tracked, kept, { backup: true });
    // Queues (and held takes) of sessions that own nothing and wait nowhere are deleted once drained, or after a week
    // unread: nobody is left to read them.
    const owners = new Set(kept.filter((t) => t.active).map((t) => String(t.owner?.sessionId ?? '').replace(/[^\w.-]/g, '_')));
    const waiting = new Set(liveWaiters(p, aliveFn).map((w) => w.sessionId.replace(/[^\w.-]/g, '_')));
    for (const f of listJson(p.queues)) {
      const sid = f.split(/[\\/]/).pop().replace(/\.json$/, '').replace(/\.held$/, '');
      if (owners.has(sid) || waiting.has(sid)) continue;
      let stale = false;
      try { stale = nowMs - statSync(f).mtimeMs > KEEP_FINISHED_MS; } catch { /* gone meanwhile */ }
      const body = readJson(f, [], { cache: true });
      const unread = Array.isArray(body) ? body.some((e) => !isInfoEvent(e)) : Boolean(body?.events?.length);
      if (stale || !unread) remove(f);
    }
    // A brief copy (start keeps one for a local takeover) goes with its track; one no track names, after an hour.
    const named = new Set(kept.map((t) => t.briefFile).filter(Boolean).map((f) => f.split(/[\\/]/).pop()));
    let files = [];
    try { files = readdirSync(p.briefs); } catch { /* no briefs yet */ }
    for (const name of files) {
      const f = join(p.briefs, name);
      try { if (!named.has(name) && nowMs - statSync(f).mtimeMs > 3600_000) remove(f); } catch { /* gone meanwhile */ }
    }
  });
}

function heartbeat(p, startedMs, nowMs = Date.now()) {
  writeJson(p.pid, { pid: process.pid, startedMs, heartbeatMs: nowMs, script: fileURLToPath(import.meta.url) });
}

// The key that signs answers: CLOUD_PILOT_ASK_PUBLIC_KEY, else the public file `channel keygen` wrote (never the private
// key, which the hub has no use for). null: no key, every question counts as unanswered.
export function hubPublicKey(env = process.env) {
  try {
    return loadPublicKey(setting('ASK_PUBLIC_KEY', env) || publicKeyPath(env), { fingerprint: setting('ASK_KEY_FINGERPRINT', env) ?? '' });
  } catch {
    return null;
  }
}

// The loop goes on while a round reads GitHub (heartbeat, stop, a new track, unread events), so nothing here waits for one.
// Rounds start `nextInterval` apart; a repo still being read when the next one starts is left out of that one.
// tickMs, now, poll, lead, person: for tests.
export async function cmdDaemon(p, { tickMs = TICK_MS, now = Date.now, poll = pollOnce, lead, person } = {}) {
  if (hubAlive(p)) return;
  const startedMs = now();
  heartbeat(p, startedMs, startedMs);
  // Two starts at once both wrote the pid file: the last writer wins, the other leaves before doing anything.
  sleep(200 + Math.floor(Math.random() * 300));
  const holdsPid = () => readJson(p.pid, null, { cache: true })?.pid === process.pid;
  if (!holdsPid()) return;
  log(p, `hub started pid ${process.pid}`);
  const api = makeApi(p.etags, { tokenFor: makeTokenFor() }); // each repo read with its owner's gh login when gh holds it
  let leaving = false;
  const current = () => !leaving && holdsPid(); // asked again right before a look writes: one hub, never an event twice
  const busy = new Set(); // repos being read now
  const errors = {};
  const looked = {}; // repo -> start of its last finished look, answered or not
  const answered = { ...(readJson(p.state, {}, { cache: true })?.hub?.looks ?? {}) }; // the same, only answered ones
  const gone = (t) => ownerGone(p, t);
  // What the files say of a track is from before this start, or a sleep, until its repository was read; an hour without an answer is enough.
  let awakeMs = startedMs;
  const fresh = (t) => !t.active || answered[t.repo] >= awakeMs || now() - awakeMs >= 3600_000;
  person ??= makePerson(p, { now, gone, fresh });
  lead ??= makeLead(p, { now, notify: toast, gone, person: person.add });
  let intervalMs = POLL_MS;
  let waiters = 0;
  const show = () => {
    const live = new Set(readJson(p.tracked, []).filter((t) => t.active).map((t) => t.repo));
    for (const m of [errors, looked, answered]) for (const repo of Object.keys(m)) if (!live.has(repo)) delete m[repo];
    const starts = Object.values(looked);
    try {
      withLock(p, () => {
        const polledMs = starts.length ? Math.min(...starts) : readJson(p.state, {}, { cache: true })?.hub?.polledMs;
        writeState(p, { hub: { pid: process.pid, polledMs, intervalMs, api: { ...api.stats }, waiters, looks: { ...answered } }, errors: { ...errors } });
      });
    } catch (err) { log(p, `state.json not written, the next look does it: ${String(err?.message ?? err).slice(0, 200)}`); }
  };
  let nextPoll = 0;
  let lastRound = 0;
  const round = async (nowMs) => {
    lastRound = nowMs;
    const onLook = (repo, error) => {
      looked[repo] = nowMs;
      if (error) errors[repo] = error; else { delete errors[repo]; answered[repo] = nowMs; }
      show(); // what one repo said is on show at once, whatever the others still wait for
    };
    try {
      const res = await poll(p, { api, publicKey: hubPublicKey(), nowMs, busy, current, onLook }); // read each time: a key made later counts at once
      if (!current()) return;
      waiters = res.waiters;
      intervalMs = nextInterval(readJson(p.tracked, []), nowMs);
      if (lastRound === nowMs) nextPoll = res.broken ? now() + 30_000 : nowMs + intervalMs;
      show();
      prune(p, nowMs);
    } catch (err) {
      log(p, `round failed: ${String(err.stack || err).split('\n').slice(0, 4).join(' | ')}`);
      nextPoll = now() + 30_000;
    }
  };
  let idleSince = null;
  let seen = new Set(); // tracks a round has looked at, failed or not: only one that is not here gets an early look
  let lastBeat = startedMs;
  let lastUnread = 0;
  let leadWork = 0; // events a stand-in may still take (lib/lead.mjs), 0 when it is off
  let personWork = 0; // events the person command may still have to hear of (lib/person.mjs), 0 when none is set
  let lastPass = startedMs;
  try {
    for (;;) {
      try {
        if (!holdsPid()) { log(p, 'pid file taken over: exiting'); return; }
        const stop = readJson(`${p.dir}/stop`, null);
        if (stop) {
          remove(`${p.dir}/stop`);
          if ((stop.at ?? 0) >= startedMs) { log(p, 'stop requested'); return; } // an old stop file never kills a new hub
        }
        const nowMs = now();
        if (nowMs - lastPass > 5 * 60_000) awakeMs = nowMs;
        lastPass = nowMs;
        if (nowMs - lastBeat >= HEARTBEAT_MS) { heartbeat(p, startedMs, nowMs); lastBeat = nowMs; }
        const active = readJson(p.tracked, []).filter((t) => t.active || endedNow(t, nowMs));
        const waiting = liveWaiters(p).length;
        if (!active.length && !waiting && !leadWork && !personWork) {
          idleSince ??= nowMs;
          // Not while an unread event still waits for its desktop notification: nobody else would show it.
          if (nowMs - idleSince >= IDLE_MS && !notifyUnread(p, { nowMs })) { log(p, 'idle: exiting'); return; }
        } else idleSince = null;
        if (nowMs - lastUnread >= HEARTBEAT_MS) {
          lastUnread = nowMs;
          notifyUnread(p, { nowMs });
          lead.tick(nowMs).then((n) => { leadWork = n; }, () => {});
          person.tick(nowMs).then((n) => { personWork = n; }, () => {});
        }
        const free = active.filter((t) => !busy.has(t.repo));
        if (free.some((t) => !seen.has(t.id))) nextPoll = Math.min(nextPoll, nowMs + 3000); // a new track: look soon
        if (free.length && nowMs >= nextPoll) {
          seen = new Set([...free.map((t) => t.id), ...active.filter((t) => seen.has(t.id)).map((t) => t.id)]);
          nextPoll = nowMs + intervalMs;
          round(nowMs);
        } else if (!active.length && nowMs >= nextPoll) {
          writeState(p, { hub: { pid: process.pid, polledMs: nowMs, waiters: waiting }, errors: {} });
          nextPoll = nowMs + POLL_MS;
        }
      } catch (err) {
        // One bad pass (a busy lock, a file a scanner holds) never kills the hub: log it and go on.
        log(p, `loop error: ${String(err.stack || err).split('\n').slice(0, 4).join(' | ')}`);
        nextPoll = now() + 30_000;
      }
      await new Promise((resolve) => { setTimeout(resolve, tickMs); });
    }
  } finally {
    leaving = true;
    lead.stop();
    try {
      if (holdsPid()) remove(p.pid);
    } catch { /* leaving anyway */ }
  }
}

// Whether no local session is left for a track: its owner ended, nobody inherits it, and no process runs that session
// again under a new pid.
export function ownerGone(p, t, { aliveFn = isAlive, sessionOf = sessionOfPid, runs = sessionRuns } = {}) {
  return route(t, listeners(p, { aliveFn, sessionOf }), aliveFn, { sessionOf }).orphaned && !runs(t.owner?.sessionId, t.owner?.configDir, aliveFn);
}

// ---- entry ----------------------------------------------------------------------------------------------------------

export function main(argv, p = paths()) {
  const [cmd, ...rest] = argv;
  if (cmd === 'hub') {
    // For a job at logon: quick, and silent unless called wrongly.
    if (rest.length !== 1 || rest[0] !== 'ensure') throw new Error('usage: cloud-pilot hub ensure');
    if (readJson(p.tracked, []).some((t) => t.active) || (personOn() && unhandledLeft(p))) ensureHub(p);
    return;
  }
  const flags = parseFlags(rest);
  const authors = typeof flags['ask-authors'] === 'string' ? flags['ask-authors'].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
  switch (cmd) {
    case 'track': {
      const lineage = flags.parent === undefined ? {} : lineageOf(p, str(flags.parent));
      const t = addTrack(p, { kind: 'branch', repo: str(flags.repo), branch: str(flags.branch), url: str(flags.url), title: str(flags.title), askAuthors: authors, ...lineage }, starter());
      if (lineage.parentId) recordTracked(p, t);
      refreshState(p);
      ensureHub(p);
      const blind = !t.branch && !sessionIdOf(t.url);
      console.log(JSON.stringify({ ok: true, id: t.id, updated: Boolean(t.updated), ...(blind ? { warning: 'nothing to follow: give --branch claude/<slug> or --url <session link>; this track ends by itself in 15 minutes' } : {}) }));
      return;
    }
    case 'track-repo': {
      // An absolute path: the hub runs from the home folder, so a relative one would no longer mean the same folder.
      const t = addTrack(p, { kind: 'repo', repo: flags.repo, releaseTree: flags['release-tree'] ? resolve(String(flags['release-tree'])) : undefined, askAuthors: authors }, caller());
      refreshState(p);
      ensureHub(p);
      console.log(JSON.stringify({ ok: true, id: t.id, updated: Boolean(t.updated) }));
      return;
    }
    case 'watch': {
      const t = addTrack(p, { kind: 'repo', repo: str(flags.repo), discover: true }, caller());
      refreshState(p);
      ensureHub(p);
      console.log(JSON.stringify({ ok: true, id: t.id, updated: Boolean(t.updated) }));
      return;
    }
    case 'unwatch': {
      const repo = str(flags.repo).toLowerCase();
      const ids = readJson(p.tracked, []).filter((t) => t.active && t.kind === 'repo' && t.discover && t.repo.toLowerCase() === repo).map((t) => t.id);
      for (const id of ids) untrack(p, id);
      console.log(JSON.stringify({ ok: true, stopped: ids.length }));
      return;
    }
    case 'doctor':
      console.log(JSON.stringify(doctor(p)));
      return;
    case 'untrack': {
      const id = str(flags.id);
      const ok = Boolean(id) && untrack(p, id);
      if (!ok) process.exitCode = 1;
      console.log(JSON.stringify({ ok, ...(ok ? {} : { reason: id ? `no track has the id ${id} (see cloud-pilot status --json)` : 'usage: cloud-pilot untrack --id <id> (see cloud-pilot status --json)' }) }));
      return;
    }
    case 'follow-ups': {
      const list = listFollowUps(p);
      console.log(flags.json ? JSON.stringify({ ok: true, follow_ups: list }) : followUpLines(list).join('\n'));
      return;
    }
    case 'dismiss': {
      if (flags['follow-up'] !== undefined) {
        const ok = dismissFollowUp(p, str(flags['follow-up']));
        if (ok) refreshState(p); else process.exitCode = 1;
        console.log(JSON.stringify({ ok, ...(ok ? { follow_up: str(flags['follow-up']) } : { reason: 'no open follow-up has that id (see cloud-pilot follow-ups)' }) }));
        return;
      }
      const id = flags.id ? String(flags.id) : '';
      const pr = Number(flags.pr);
      if (!id && !(typeof flags.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(flags.repo) && Number.isInteger(pr) && pr > 0)) {
        throw new Error('usage: cloud-pilot dismiss --id <trackId> | --repo owner/name --pr N | --follow-up <id>');
      }
      const ids = dismiss(p, { id, repo: flags.repo, pr });
      console.log(JSON.stringify({ ok: ids.length > 0, tracks: ids }));
      return;
    }
    case 'wait':
      cmdWait(p, flags);
      return;
    case 'wait-begin':
      cmdWaitBegin(p, flags);
      return;
    case 'wait-take':
      cmdWaitTake(p, flags);
      return;
    case 'wait-end':
      cmdWaitEnd(p, flags);
      return;
    case 'take':
      cmdTake(p, flags);
      return;
    case 'account': {
      // cloud-pilot account: the accounts set aside; --ok <name>: the cause is found, cloud sessions may start again.
      if (flags.ok !== undefined) {
        const name = typeof flags.ok === 'string' ? flags.ok.trim() : '';
        if (!name) { console.log(JSON.stringify({ ok: false, error: 'name the account: cloud-pilot account --ok <name> (see cloud-pilot account)' })); process.exitCode = 1; return; }
        const cleared = clearAsideLocked(p, name);
        if (cleared) log(p, `account ${name} back: cleared by the person`);
        console.log(JSON.stringify({ ok: true, account: name, cleared, ...(cleared ? {} : { note: 'that account was not set aside' }) }));
        return;
      }
      console.log(JSON.stringify({ ok: true, set_aside: setAsideAccounts(p) }));
      return;
    }
    case 'status':
      cmdStatus(p, flags);
      return;
    case 'stop':
      if (hubAlive(p)) writeJson(`${p.dir}/stop`, { at: Date.now() }); // no hub: no stop file left to kill the next one
      console.log(JSON.stringify({ ok: true, wasRunning: Boolean(hubAlive(p)) }));
      return;
    case 'daemon':
      cmdDaemon(p).catch((err) => { log(p, `daemon crashed: ${String(err?.stack || err).split('\n').slice(0, 3).join(' | ')}`); process.exitCode = 1; });
      return;
    default:
      throw new Error('usage: hub.mjs track|track-repo|watch|unwatch|untrack|dismiss|wait|status|follow-ups|hub ensure|stop|doctor|daemon (see the header)');
  }
}

// What this machine has for cloud-pilot: Node 18+, git, the gh CLI and its login, claude and a terminal to start it in.
// Installs nothing, never prints a token.
export function doctor(p, { exec = execFileSync, version = process.version, env = process.env, claude = resolveClaude(env), terminal } = {}) {
  const major = Number(/^v(\d+)/.exec(version)?.[1] ?? 0);
  const once = (exe, args, timeout) => { try { return { ok: true, out: String(exec(resolveExe(exe), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout, cwd: safeCwd() })) }; } catch (err) { return { ok: false, out: String(err?.stdout ?? '') + String(err?.stderr ?? ''), timedOut: err?.code === 'ETIMEDOUT' || (Boolean(err?.signal) && err?.status === null) }; } };
  // The first start on a cold machine (fresh CI runner, Windows virus scan) can exceed 15 s: retry once with more time.
  const versionOf = (exe) => { const r = once(exe, ['--version'], 15_000); return r.timedOut ? once(exe, ['--version'], 60_000) : r; };
  // One long try, never a kill and retry (GH_AUTH_TIMEOUT_MS). --active: another stored account's stale login is no problem here.
  const login = () => {
    const args = ['auth', 'status', '--hostname', 'github.com'];
    const r = once('gh', [...args, '--active'], GH_AUTH_TIMEOUT_MS);
    return /unknown flag/i.test(r.out) ? once('gh', args, GH_AUTH_TIMEOUT_MS) : r;
  };
  const ver = versionOf('gh');
  const auth = ver.ok ? login() : { ok: false, out: '' };
  const problems = [];
  if (major < 18) problems.push(`Node ${version} is too old: install Node 18 or newer`);
  if (!versionOf('git').ok) problems.push('git was not found: install it from https://git-scm.com');
  if (!ver.ok) problems.push(ver.timedOut ? 'gh is slow to answer: try again in a moment' : 'the GitHub CLI (gh) is not installed: https://cli.github.com');
  else if (auth.timedOut) problems.push('gh is slow to answer: try again in a moment');
  else if (!auth.ok && isOffline(auth.out)) problems.push('GitHub cannot be reached right now: check the connection (your gh login may be fine)');
  else if (!auth.ok) problems.push('gh is not signed in: run gh auth login');
  if (claude.error) problems.push(claude.error);
  const pty = terminal ?? checkTerminal({ env });
  if (!pty.ok) problems.push(pty.problem);
  const state = readJson(p.state, {}, { cache: true });
  const old = lateLook(state) || Object.entries(lookAge(state).behind).map(([repo, ms]) => `${repo} was last read ${minutes(ms)} ago`).join('; '); // a delay is nothing to install, so no problem
  return { ok: problems.length === 0, node: version, gh: ver.ok ? (/gh version ([\w.-]+)/.exec(ver.out)?.[1] ?? 'unknown') : null, ghSignedIn: Boolean(auth.ok), claude: claude.path ?? null, terminal: pty.ok, dir: p.dir, running: Boolean(hubAlive(p)), problems, ...(old ? { note: old } : {}) };
}

// Run as a script (also through a symlink, a relative path or another drive-letter case on Windows).
function isMain() {
  if (!process.argv[1]) return false;
  const norm = (f) => { let x = resolve(f); try { x = realpathSync(x); } catch { /* keep the resolved path */ } return process.platform === 'win32' ? x.toLowerCase() : x; };
  return norm(fileURLToPath(import.meta.url)) === norm(process.argv[1]);
}

if (isMain()) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.log(JSON.stringify({ status: 'usage', message: err.message }));
    process.exitCode = 1;
  }
}
void HERE;
