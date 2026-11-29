// Pure: who gets a track's events. The owner session while it lives; else a live listening session on the same repo
// (a running `cloud-pilot wait`, or a session whose repo watch is live: the kit-cloud band takes its queue), which then
// becomes the owner; else the owner's queue keeps them and the owner (the person) is told.
//
// "Alive" for a session: its CLAUDE_PID runs, or one of its waiters runs with a live session pid. A resumed session
// keeps its session id but gets a new pid; its waiter carries the new one, so it stays the owner. A process that now
// runs another session in the same repository (`/clear`, a resume inside the same process) hands its tracks to that
// session: `sessionOf(pid, configDir)` says which session a pid runs, when Claude Code says so; else the pid counts.

export function sameRepo(waiter, track) {
  if (waiter.gh && track.repo) return waiter.gh.toLowerCase() === track.repo.toLowerCase();
  return false;
}

const liveWaiter = (w, isAlive) => isAlive(w.waiterPid) && isAlive(w.pid);
const noSession = () => null;
const norm = (d) => String(d || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
// cwd is the repository root or a folder inside it
export const inside = (cwd, root) => Boolean(norm(root)) && (norm(cwd) === norm(root) || norm(cwd).startsWith(`${norm(root)}/`));

export function ownerAlive(track, waiters, isAlive, sessionOf = noSession) {
  const owner = track.owner ?? {};
  if (!owner.sessionId) return null;
  const w = waiters.find((x) => x.sessionId === owner.sessionId && liveWaiter(x, isAlive));
  if (w) return { ...owner, pid: w.pid };
  if (!isAlive(owner.pid)) return null;
  // listenerConfigDir: the heir's own config when the track kept another account's (its sessions/<pid>.json is there).
  const now = sessionOf(owner.pid, owner.listenerConfigDir || owner.configDir);
  // The same process now runs another session in this repository: that session reads the news (its band takes its
  // own queue, never the old session's). Anything less certain keeps the owner as it is.
  if (now?.sessionId && now.sessionId !== owner.sessionId && inside(now.cwd, owner.repoRoot)) return { ...owner, sessionId: now.sessionId };
  return owner;
}

// Live waiters first (they asked for the news), then the newest. A branch track prefers a session of its own account;
// with none, a session of another account still hears it (2026-11-29: a PR waited two days because its only session
// had ended and the one open on that repository ran under another account).
export function pickHeir(track, waiters, isAlive) {
  const live = waiters.filter((w) => liveWaiter(w, isAlive) && w.sessionId !== track.owner?.sessionId && sameRepo(w, track));
  const sameAccount = live.filter((w) => !track.owner?.account || w.account === track.owner.account);
  const pool = sameAccount.length ? sameAccount : live;
  return pool.sort((a, b) => Number(Boolean(a.watcher)) - Number(Boolean(b.watcher)) || (b.since ?? 0) - (a.since ?? 0))[0] ?? null;
}

// -> { to: sessionId, newOwner: owner | null, orphaned: boolean }. deaf: the owner runs but leaves its news unread
// (hub.mjs ownerDeaf), so it counts as gone: an heir takes the track, else the person is told.
export function route(track, waiters, isAlive, { deaf = false, sessionOf = noSession } = {}) {
  const owner = track.owner ?? {};
  const alive = ownerAlive(track, waiters, isAlive, sessionOf);
  // A process that now runs another session is followed even when the old session counts as deaf: what it left unread
  // says nothing about the new one (review 2026-11-29).
  if (alive && alive.sessionId !== owner.sessionId) return { to: alive.sessionId, newOwner: alive, orphaned: false };
  if (alive && !deaf) return { to: alive.sessionId, newOwner: alive.pid !== owner.pid || alive.sessionId !== owner.sessionId ? alive : null, orphaned: false };
  const heir = pickHeir(track, waiters, isAlive);
  if (heir) {
    // configDir: which Claude config messages the cloud session (`answer`, nudges). A branch track handed to a session
    // of another account keeps the account and config of the cloud session it follows; only the listener changes.
    const sameAccount = !owner.account || heir.account === owner.account;
    if (track.kind === 'branch' && !sameAccount) {
      return { to: heir.sessionId, newOwner: { sessionId: heir.sessionId, pid: heir.pid, account: owner.account, repoRoot: heir.repoRoot, ...(owner.configDir ? { configDir: owner.configDir } : {}), ...(heir.configDir ? { listenerConfigDir: heir.configDir } : {}) }, orphaned: false };
    }
    // An heir from before 1.6.0 has no configDir, so the old owner's is kept when the account is the same.
    const configDir = heir.configDir || (heir.account === owner.account ? owner.configDir : undefined);
    return { to: heir.sessionId, newOwner: { sessionId: heir.sessionId, pid: heir.pid, account: heir.account, repoRoot: heir.repoRoot, ...(configDir ? { configDir } : {}) }, orphaned: false };
  }
  return { to: owner.sessionId || 'unowned', newOwner: null, orphaned: true };
}

// Sessions whose repo watch is live count as listeners: the kit-cloud band of that session takes its queue. Each is
// shaped like a waiter (waiterPid = its own pid) and marked watcher, so a real waiter is preferred.
export function watchersOf(tracked, isAlive, sessionOf = noSession) {
  const out = [];
  for (const t of tracked) {
    if (!t.active || t.kind !== 'repo' || !t.discover || !t.owner?.sessionId) continue;
    const alive = ownerAlive(t, [], isAlive, sessionOf);
    if (!alive) continue;
    out.push({ sessionId: alive.sessionId, pid: alive.pid, waiterPid: alive.pid, account: alive.account, repoRoot: alive.repoRoot, gh: t.repo,
      ...(alive.configDir ? { configDir: alive.configDir } : {}), since: t.createdMs ?? 0, watcher: true });
  }
  return out;
}
