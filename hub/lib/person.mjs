// CLOUD_PILOT_PERSON_CMD: what no local session and no stand-in handled, told to the person's own command once.
// The queues are the record: an event leaves them only when a session took it, so what still lies there is unhandled unless
// the hub knows better (closed, idle). person.json: told (keys still in a queue that are told or settled) and out (messages
// the command has not taken yet).
import { personOn, runPersonCommand } from './alerts.mjs';
import { setting } from './config.mjs';
import { isInfoEvent } from './events.mjs';
import { readFollowUps, stateOf } from './followup.mjs';
import { isQuestion, keyOf, leadTakes, notLive, LEAD_WAIT_MS, TRIES, wants } from './lead.mjs';
import { listJson, log, readJson, withLock, writeJson } from './store.mjs';

const DAY_MS = 24 * 3600_000;
export const OPEN_MS = 2 * 3600_000; // left unread this long by a session that is open
const GAP_MS = 5 * 60_000; // not looked for this long (a sleep, a new hub): the waits start over
const RECHECK_MS = 10 * 60_000;
const SENDS = 5; // then once a day and at each start of the hub
const SENDS_AT_ONCE = 3; // each is a process of its own
const KEEP_MS = 30 * DAY_MS;

export const unreadEvents = (p) => listJson(p.queues).flatMap((file) => {
  const body = readJson(file, [], { cache: true });
  const held = !Array.isArray(body);
  return (held ? (Array.isArray(body?.events) ? body.events : []) : body).filter((e) => e?.trackId && Number.isFinite(e.at)).map((e) => ({ e, held }));
});
const asksSomeone = (e) => Boolean(e.urgent) && !isInfoEvent(e);
// keyOf names a commit, a question or a follow-up; a kind without one is told apart by when it came.
const idOf = (e) => (e.head || isQuestion(e) || e.kind === 'follow-up' ? keyOf(e) : `${keyOf(e)}|${e.main ?? e.at}`);
const cloudRun = (t) => String(t.title ?? '').startsWith('cloud-run '); // such a job pushes nothing by design

// since: when the command was first set, less a day. What had been lying there longer is not sent all at once.
function personState(p, nowMs) {
  let s;
  try { s = readJson(p.person, {}); } catch (err) { if (!/is damaged/.test(String(err?.message))) throw err; }
  return { since: Math.min(s?.since ?? Infinity, nowMs - DAY_MS), told: s?.told ?? {}, out: s?.out ?? {} };
}
const save = (p, s) => writeJson(p.person, s, { backup: true });

/** For a job at logon: whether an unread event or an undelivered message needs a hub although nothing is followed. */
export function unhandledLeft(p, nowMs = Date.now()) {
  const { since, told, out } = personState(p, nowMs);
  return Object.keys(out).length > 0 || unreadEvents(p).some(({ e }) => asksSomeone(e) && e.at >= since && !told[idOf(e)]);
}

const LASTING = new Set(['merged', 'closed', 'error', 'abandoned', 'needs-release', 'follow-up']);
// Settled for good although nobody took the event.
function closed(e, t, handled) {
  if (cloudRun(t) && (e.kind === 'abandoned' || e.kind === 'no-push')) return true;
  if (e.kind === 'no-push') return Boolean(t.memo?.sawBranch || t.memo?.pr);
  if (isQuestion(e) && (handled[t.id] ?? 0) >= e.at) return true;
  return t.kind === 'branch' && !LASTING.has(e.kind) && ['done', 'closed'].includes(t.view?.state);
}

// Nothing to tell as things are now; the same event may ask again later.
function idle(e, t, { followUps, handled, prOf, nowMs }) {
  if (e.kind === 'follow-up') return !followUps.some((f) => f.id === e.follow_up_id && stateOf(f, nowMs) === 'open');
  if (LASTING.has(e.kind)) return false;
  if (t.kind !== 'branch') {
    const pr = prOf(t.repo, e.pr);
    if (!pr) return false;
    if (pr.state !== 'open') return true;
    if (e.kind === 'ci-failed') return pr.ci !== 'failure';
    if (e.kind === 'status-line') return (pr.flag ?? '') !== e.untrusted_text;
    return isQuestion(e) && !pr.asks?.length && !pr.staleAsks?.length;
  }
  if (!t.active) return false;
  if (isQuestion(e)) return t.view?.state !== 'question';
  if (e.kind === 'ready-to-merge') return t.view?.ready !== true;
  if (e.kind === 'status-line') return (t.memo?.flag ?? '') !== e.untrusted_text;
  return (e.kind === 'ci-failed' || e.kind === 'conflict') && !wants({ ...e, autofix: undefined }, t, followUps, handled, nowMs);
}

// gone(track): no local session is left for it. fresh(track): GitHub was read since this hub started or the machine woke.
export function makePerson(p, { gone, fresh = () => true, env = process.env, deployed = notLive, send = runPersonCommand, now = Date.now, gapMs = GAP_MS } = {}) {
  let ticking = false;
  let started = false;
  let last = 0;
  let lastTick = -Infinity;
  let sides = new Map(); // track id -> { away, ms }: since when its session is seen closed, or open
  const verdicts = new Map();
  const note = (line) => log(p, line);
  const failed = (err) => note(`person command: ${String(err?.message ?? err).slice(0, 200)}`);

  /** Hands over one message; it stays in person.json until the command took it. */
  function add(m) {
    if (!personOn(env)) return;
    try {
      withLock(p, () => { const s = personState(p, now()); save(p, { ...s, out: { ...s.out, [m.key]: { m, n: 0, next: 0, at: now() } } }); });
      flush(now());
    } catch (err) { failed(err); }
  }

  function flush(nowMs) {
    const due = withLock(p, () => {
      const s = personState(p, nowMs);
      const list = [];
      let changed = false;
      for (const [key, x] of Object.entries(s.out)) {
        if (nowMs - x.at >= KEEP_MS) { note(`person command: gave up on ${key} after 30 days`); delete s.out[key]; changed = true; continue; }
        const isDue = nowMs >= x.next || x.next - nowMs > DAY_MS || (!started && x.n >= SENDS);
        if (!isDue || list.length >= SENDS_AT_ONCE) continue;
        s.out[key] = { ...x, n: x.n + 1, next: nowMs + (x.n + 1 >= SENDS ? DAY_MS : 5 * 60_000 * 2 ** x.n) };
        list.push([key, x.m, x.at]);
        changed = true;
      }
      if (changed) save(p, s);
      return list;
    });
    started = true;
    for (const [key, m, at] of due) {
      send(m, { env, log: note, done: (ok) => {
        if (!ok) return;
        try { withLock(p, () => { const s = personState(p, now()); if (s.out[key]?.at === at) { delete s.out[key]; save(p, s); } }); } catch (err) { failed(err); }
      } });
    }
  }

  // Every unread event that asks for somebody: { e, t, key, why, taken }. why: what to tell, '' while someone may still take it.
  // taken: a stand-in may, so lib/lead.mjs keeps the hub up for it. settled: keys that need no message any more.
  function look(nowMs) {
    const tracks = new Map(readJson(p.tracked, []).map((t) => [t.id, t]));
    const { since, told } = personState(p, nowMs);
    const lead = readJson(p.lead, {}, { cache: true }) ?? {};
    let handled = {};
    try { handled = readJson(p.handled, {}) ?? {}; } catch { /* nothing dismissed */ }
    const followUps = readFollowUps(p);
    const snaps = readJson(p.snapshots, {}, { cache: true }) ?? {};
    const prOf = (repo, number) => Object.values(snaps[repo]?.prs ?? {}).find((x) => x.number === number);
    const before = nowMs - lastTick > gapMs ? new Map() : sides;
    lastTick = nowMs;
    sides = new Map();
    const sideOf = (t) => {
      if (!sides.has(t.id)) { const away = gone(t); const was = before.get(t.id); sides.set(t.id, was?.away === away ? was : { away, ms: nowMs }); }
      return sides.get(t.id);
    };
    const list = new Map();
    const settled = [];
    for (const { e, held } of unreadEvents(p)) {
      const t = tracks.get(e.trackId);
      if (!t || !asksSomeone(e) || e.at < since || t.view?.state === 'untracked') continue;
      // News of a branch a watch found by itself waits on purpose for a waiter.
      if (t.discoveredBy && !t.claimed && !isQuestion(e) && !e.handed_over) continue;
      const key = idOf(e);
      if (told[key] || list.has(key)) continue;
      const known = (start) => Object.keys(told).some((k) => k.startsWith(start)) || [...list.keys()].some((k) => k.startsWith(start));
      if (e.kind === 'question_waiting' && known(`${t.id}|question|${e.pr ?? ''}|`)) continue; // the question itself was told
      if (e.kind === 'abandoned' && !t.memo?.sawBranch && !t.memo?.pr && known(`${t.id}|no-push|`)) continue; // the end of the same silence
      const leadKey = keyOf(e);
      const tried = lead.tried?.[leadKey];
      if (tried?.ok || e.stand_in?.state === 'done' || closed(e, t, handled)) { settled.push(key); continue; }
      const { away, ms } = sideOf(t);
      if ((held && !away) || !fresh(t) || idle(e, t, { followUps, handled, prOf, nowMs })) continue;
      const taken = away && leadTakes(e, t, env) && wants(e, t, followUps, handled, nowMs) && (lead.running?.keys?.includes(leadKey) || (nowMs - e.at < DAY_MS && !(tried?.n >= TRIES)));
      const why = taken || nowMs - Math.max(e.at, ms) < (away ? LEAD_WAIT_MS : OPEN_MS) ? ''
        : tried?.n >= TRIES ? `${TRIES} stand-in sessions failed` : away ? 'its local session is closed and nobody took it' : 'its local session is open but does not read cloud news';
      list.set(key, { e, t, key, why, taken });
    }
    return { list: [...list.values()], settled };
  }

  function messageOf({ e, t, why }) {
    const pr = e.pr ?? t.memo?.pr ?? null;
    const place = `${t.repo}${pr ? `#${pr}` : `@${t.id}`}`;
    const which = e.kind === 'follow-up' ? e.slug : e.kind === 'question' ? e.id : '';
    return { title: 'cloud-pilot', text: `${t.repo}${pr ? ` #${pr}` : ''}: ${e.kind}${which ? ` ${which}` : ''} - ${why}; open Claude to handle it`, repo: t.repo, pr, branch: pr || t.memo?.sawBranch ? t.branch : '',
      ev: { url: t.url, ...e }, kind: e.kind, key: `${place}:${e.kind}${which ? `:${which}` : ''}` };
  }

  return {
    add,
    // Resolves how many events or messages still wait: the hub stays while there are any.
    async tick(nowMs = now()) {
      if (!personOn(env) || ticking) return ticking ? last : 0;
      ticking = true;
      try {
        const { list, settled } = look(nowMs);
        const check = String(setting('DEPLOY_CHECK', env) ?? '').trim();
        const tell = [];
        let waits = 0;
        for (const x of list) {
          if (!x.why) { waits += x.taken ? 0 : 1; continue; }
          if (x.e.kind === 'merged' && check && Number.isInteger(x.e.pr)) {
            const known = verdicts.get(x.key);
            if (!known || nowMs - known.ms >= RECHECK_MS) verdicts.set(x.key, { is: await deployed(check, x.e, x.t), ms: nowMs });
            if (verdicts.get(x.key).is === 'live') { settled.push(x.key); continue; }
          }
          tell.push(x);
        }
        withLock(p, () => {
          // The deploy check took a while: a session may have read an event meanwhile, another hub told it.
          const queued = new Set(unreadEvents(p).map(({ e }) => idOf(e)));
          const s = personState(p, nowMs);
          const told = Object.fromEntries(Object.entries(s.told).filter(([key]) => queued.has(key)));
          const out = { ...s.out };
          for (const x of tell.filter((y) => queued.has(y.key) && !told[y.key])) { const m = messageOf(x); out[m.key] = { m, n: 0, next: 0, at: nowMs }; told[x.key] = nowMs; }
          for (const key of settled) if (queued.has(key)) told[key] ??= nowMs;
          const next = { since: s.since, told, out };
          if (JSON.stringify(next) !== JSON.stringify(readJson(p.person, null, { cache: true }))) save(p, next);
        });
        flush(nowMs);
        last = waits + Object.values(personState(p, nowMs).out).filter((x) => x.n < SENDS).length;
      } catch (err) { failed(err); } finally { ticking = false; }
      return last;
    },
  };
}
