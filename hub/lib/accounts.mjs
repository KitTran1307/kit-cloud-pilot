// Accounts set aside: a cloud session started from the account pushed nothing to GitHub in its first minutes (no-push)
// and no other session of the account pushed lately either, so it may not reach GitHub at all. `cloud-pilot start` refuses such an
// account, so no new cloud session is sent where it cannot push. It is cleared by evidence (a session of that account
// pushes after all), by the person who found the cause (`cloud-pilot account --ok <name>`), or by itself after
// ASIDE_MS: the silence may have had another cause, and nobody should need a command to go on.
import { readJson, writeJson, withLock } from './store.mjs';

export const RECONNECT_URL = 'https://claude.ai/connect-github';

export const ASIDE_MS = 4 * 3600_000;
export const PUSH_PROOF_MS = 24 * 3600_000; // a push this recent shows that the account reaches GitHub

export function setAsideAccounts(p, nowMs = Date.now()) {
  const all = readJson(p.accounts, {}, { cache: true });
  if (!all || typeof all !== 'object' || Array.isArray(all)) return {};
  return Object.fromEntries(Object.entries(all).filter(([, e]) => nowMs - (e?.sinceMs ?? nowMs) < ASIDE_MS));
}

export function setAsideOf(p, account, nowMs = Date.now()) {
  return (account && setAsideAccounts(p, nowMs)[account]) || null;
}

const agoText = (ms) => (ms < 90 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${Math.round(ms / 3600_000)} h`);

// What the account's other sessions say about a silent one: whether the account reached GitHub lately (`reaches`), and a sentence
// for the person. Branches a watch found by itself say nothing about an account.
export function silenceEvidence(tracks, silent, nowMs = Date.now()) {
  const account = silent.owner?.account;
  const others = tracks.filter((t) => t.id !== silent.id && t.kind === 'branch' && !t.discoveredBy && t.owner?.account === account);
  const lastPush = Math.max(0, ...others.map((t) => (t.memo?.sawBranch ? t.view?.pushedMs ?? 0 : 0)));
  const reaches = lastPush > 0 && nowMs - lastPush < PUSH_PROOF_MS;
  const running = others.filter((t) => t.active).length;
  if (!reaches) return { reaches, text: `No other session of account ${account} pushed in the last 24 hours, so its GitHub connection on claude.ai is one thing to check (reconnect at ${RECONNECT_URL}).` };
  const pushed = `The last commit or new PR of another session of account ${account} was ${agoText(nowMs - lastPush)} ago`;
  if (lastPush >= silent.createdMs) return { reaches, text: `${pushed}, after this one started: look at this session and its repository first.` };
  if (running) return { reaches, text: `${pushed}, and nothing since this one started, although ${running} more ${running === 1 ? 'is' : 'are'} tracked as running: a usage limit of the account would look like this.` };
  return { reaches, text: `${pushed}: its GitHub connection worked then.` };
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
  return `account ${account} is set aside for cloud sessions: its session ${entry?.url || entry?.branch || ''}${entry?.repo ? ` on ${entry.repo}` : ''} pushed nothing to GitHub (${when}). The cause is unknown. Look at that session's page first (a usage limit, a waiting prompt, an error), then at the account's GitHub connection (${RECONNECT_URL}, or /web-setup in that account) and at the Claude GitHub App on the repository. Do the work locally meanwhile. Once the account can push again, run: cloud-pilot account --ok ${account}.${entry?.sinceMs ? ` Without that it may start cloud sessions again at ${new Date(entry.sinceMs + ASIDE_MS).toISOString()}.` : ''}`;
}
