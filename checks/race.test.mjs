// Races: a stop message that fails is tried again, and a race cut off while starting is still on record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../start/race.mjs';
import { addTrack, untrack } from '../hub/hub.mjs';
import { paths, readJson, writeJson } from '../hub/lib/store.mjs';
import { tmpDir, capture } from './helpers.mjs';

const url = (n) => `https://claude.ai/code/session_ABCDEFGH000${n}`;
const setup = (over = {}) => {
  const dir = tmpDir();
  const p = paths(dir);
  const env = { CLOUD_PILOT_DIR: dir, ...over };
  const briefs = [];
  let n = 0;
  const startMain = async (argv, { out }) => {
    briefs.push(argv[1]);
    n += 1;
    const t = addTrack(p, { kind: 'branch', repo: 'acme/w', branch: argv[3], url: url(n) }, { sessionId: 's', pid: 1, account: 'default' });
    out(JSON.stringify({ ok: true, session_id: `session_ABCDEFGH000${n}`, url: url(n), hub: { id: t.id } }));
    return 0;
  };
  const run = async (argv, deps = {}) => { const c = capture(); await main(argv, { env, out: c.out, startMain, ...deps }); return c.json().at(-1); };
  return { p, briefs, startMain, run, active: () => readJson(p.tracked, []).filter((t) => t.active).length };
};
const offline = () => ({ sent: false, reason: 'offline' });
const works = () => ({ sent: true });

test('a loser that could not be told stays tracked and is told by the same command again; so with abort', async () => {
  for (const end of [['settle', '--winner', '1'], ['abort']]) {
    const w = setup();
    const { race } = await w.run(['--brief', 'Fix it']);
    const before = w.active();
    const argv = [end[0], '--race', race, ...end.slice(1)];
    const first = await w.run(argv, { send: offline });
    assert.ok(first.still_running.includes('session_ABCDEFGH0002'));
    assert.match(first.next, new RegExp(`race ${end[0]} --race ${race}`));
    assert.equal(w.active(), before);
    const second = await w.run(argv, { send: works });
    assert.ok(second.ended.length > 0 && second.ended.every((e) => e.stopped && e.untracked));
    assert.equal(second.still_running, undefined);
    assert.deepEqual((await w.run(argv, { send: works })).ended, []);
  }
});

test('a loser that no longer exists: untracked, it is out of the race; with no track nothing is asked for', async () => {
  const gone = () => ({ sent: false, reason: 'Session not found' });
  const w = setup();
  const { race, workers } = await w.run(['--brief', 'Fix it']);
  const argv = ['settle', '--race', race, '--winner', '1'];
  const lost = workers[1].track_id;
  assert.match((await w.run(argv, { send: gone })).next, new RegExp(`stay tracked.*untrack --id ${lost}, then`));
  untrack(w.p, lost);
  const again = await w.run(argv, { send: gone });
  assert.deepEqual([again.still_running, again.next, again.ended[0].dropped], [undefined, undefined, true]);
  assert.deepEqual((await w.run(argv, { send: gone })).ended, []);
  assert.equal((await w.run(['status', '--race', race])).workers[1].state, 'dropped');
  const n = setup();
  const noHub = async (argv2, o) => { const c = capture(); await n.startMain(argv2, { out: c.out }); o.out(JSON.stringify({ ...c.json()[0], hub: 'skipped: no hub' })); return 0; };
  const r = await n.run(['--brief', 'Fix it'], { startMain: noHub });
  const { next } = await n.run(['abort', '--race', r.race], { send: gone });
  assert.match(next, /needs nothing more$/);
  assert.doesNotMatch(next, /tracked|untrack/);
});

test('a loser that merged while it was told to stop keeps the news of its merge', async () => {
  const w = setup();
  const { race, workers } = await w.run(['--brief', 'Fix it']);
  const lost = workers[1].track_id;
  const queue = path.join(w.p.queues, 's.json');
  const merges = () => {
    writeJson(w.p.tracked, readJson(w.p.tracked, []).map((t) => (t.id === lost ? { ...t, active: false } : t)));
    writeJson(queue, [{ kind: 'merged', urgent: true, trackId: lost, at: 0 }]);
    return { sent: true };
  };
  await w.run(['settle', '--race', race, '--winner', '1'], { send: merges });
  assert.deepEqual(readJson(queue, []).map((e) => e.kind), ['merged']);
});

test('a predecessor that could not be told stays tracked', async () => {
  const w = setup();
  const t = addTrack(w.p, { kind: 'branch', repo: 'acme/w', branch: 'claude/old', url: url(9) }, { sessionId: 's', pid: 1, account: 'default' });
  const r = await w.run(['--transfer-from', t.id, '--brief', 'Fix it'], { send: offline });
  assert.equal(r.predecessor.stopped, false);
  assert.match(r.predecessor.next, new RegExp(`nudge --id ${t.id}`));
  assert.equal(w.active(), 2);
});

test('a race cut off during its second start can still be aborted', async () => {
  const w = setup();
  let calls = 0;
  await w.run(['--brief', 'Fix it'], { startMain: async (...a) => { calls += 1; if (calls === 2) throw new Error('killed'); return w.startMain(...a); } });
  const [name] = fs.readdirSync(path.join(w.p.dir, 'races'));
  const r = await w.run(['abort', '--race', name.replace('.json', '')], { send: works });
  assert.deepEqual(r.ended.map((e) => [e.index, e.stopped]), [[1, true]]);
});

test('the worker brief names the real no-push time', async () => {
  const a = setup();
  await a.run(['--brief', 'Fix it']);
  assert.match(a.briefs[0], /after 20 minutes/);
  const b = setup({ CLOUD_PILOT_NO_PUSH_MIN: '45' });
  await b.run(['--brief', 'Fix it']);
  assert.match(b.briefs[0], /after 45 minutes/);
});
