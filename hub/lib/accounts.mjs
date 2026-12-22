// Accounts set aside: a cloud session started from the account pushed nothing to GitHub in its first minutes (no-push),
// which most often means the account's GitHub connection on claude.ai lapsed. `cloud-pilot start` refuses such an
// account, so no new cloud session is sent where it cannot push. It is cleared by evidence (a session of that account
// pushes after all), by the person after reconnecting GitHub (`cloud-pilot account --ok <name>`), or by itself after
// ASIDE_MS: the silence may have had another cause, and nobody should need a command to go on.
import { readJson, writeJson, withLock } from './store.mjs';

export const RECONNECT_URL = 'https://claude.ai/connect-github';

export const ASIDE_MS = 4 * 3600_000;

export function setAsideAccounts(p, nowMs = Date.now()) {
  const all = readJson(p.accounts, {}, { cache: true });
  if (!all || typeof all !== 'object' || Array.isArray(all)) return {};
  return Object.fromEntries(Object.entries(all).filter(([, e]) => nowMs - (e?.sinceMs ?? nowMs) < ASIDE_MS));
}

export function setAsideOf(p, account, nowMs = Date.now()) {
  return (account && setAsideAccounts(p, nowMs)[account]) || null;
}

// Call inside withLock. Keeps the first time and session that showed it.
export function setAside(p, account, info, nowMs = Date.now()) {
  if (!account) return false;
  const all = setAsideAccounts(p, nowMs);
  if (all[account]) return false;
  all[account] = { sinceMs: nowMs, reason: 'no-push', ...info };
  writeJson(p.accounts, all);
  return true;
}

// Call inside withLock.
export function clearAside(p, account, nowMs = Date.now()) {
  const all = setAsideAccounts(p, nowMs);
  if (!account || !all[account]) return false;
  delete all[account];
  writeJson(p.accounts, all);
  return true;
}

// For the person's `account --ok`: also drops the account from state.json at once, so the band stops saying it even
// when no hub is running to rewrite that file.
export function clearAsideLocked(p, account) {
  return withLock(p, () => {
    const cleared = clearAside(p, account);
    const st = readJson(p.state, null, { cache: true });
    if (st && st.accounts && st.accounts[account]) {
      const accounts = { ...st.accounts };
      delete accounts[account];
      writeJson(p.state, { ...st, accounts });
    }
    return cleared;
  });
}

export function asideMessage(account, entry) {
  const when = entry?.sinceMs ? new Date(entry.sinceMs).toISOString() : 'earlier';
  return `account ${account} is set aside for cloud sessions: its session ${entry?.url || entry?.branch || ''}${entry?.repo ? ` on ${entry.repo}` : ''} pushed nothing to GitHub (${when}), so its GitHub connection has probably lapsed (or the Claude GitHub App is missing on that repository). Do the work locally instead. Once GitHub is reconnected for this account (${RECONNECT_URL}, or /web-setup in that account), run: cloud-pilot account --ok ${account}.${entry?.sinceMs ? ` Without that it may start cloud sessions again at ${new Date(entry.sinceMs + ASIDE_MS).toISOString()}.` : ''}`;
}
