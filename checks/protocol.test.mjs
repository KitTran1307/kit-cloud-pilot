// The wire protocol: ask and answer comments, payload v3, verification, parsing, key pinning, agent-config paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildAskBody, listAsks, buildAnswerPayload, buildAnswerBody, parseAnswerBlocks, verifyBlock,
  hasValidAnswer, pendingQuestions, loadPublicKey, loadTrustedKey, readPin, SKEW_MS, questionSha256, isAgentConfigPath,
  publicKeyFingerprint, forkRefusal,
} from '../channel/cloud/channel.mjs';
import {
  T0, MIN, HOUR, REPO, PR, ID, ASK_ID, HEAD, QUESTION, KEYS, iso, tmpDir, comment, askC, fields, answerC, rawAnswerC, ctx, verified,
  publicPem,
} from './helpers.mjs';

// ---- sign / verify ----

test('sign/verify round trip: a signed answer for this repo, PR, ask comment and question is accepted, with its authority', () => {
  const comments = [askC(), answerC(101, T0 + 2 * MIN)];
  const hit = verified(comments);
  assert.equal(hit.answer, 'yes, deploy');
  assert.equal(hit.authority, 'local-session');
  assert.equal(hit.ownerQuote, undefined);
  assert.equal(hit.commentId, 101);
});

test('the owner-chat authority is gone: no builder and no verifier accepts it', () => {
  assert.throws(() => buildAnswerPayload({ ...fields({ authority: 'owner-chat', ownerQuote: 'ok, deploy it now' }), issuedAt: iso(T0), validHours: 1 }), /authority/);
  const base = buildAnswerPayload({ ...fields(), issuedAt: iso(T0 + MIN), validHours: 24 });
  assert.equal(verified([askC(), rawAnswerC(101, T0 + MIN, { ...base, authority: 'owner-chat', owner_quote: 'ok, deploy it now' })]), null);
  assert.equal(verified([askC(), rawAnswerC(101, T0 + MIN, { ...base, authority: 'owner-chat' })]), null);
});

test('a tampered payload is rejected (signature no longer matches)', () => {
  const [good] = parseAnswerBlocks(answerC(101, T0 + MIN).body);
  const payload = JSON.parse(Buffer.from(good.payloadB64, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...payload, head_sha: 'b2'.repeat(20) })).toString('base64url');
  const body = `<!-- kit-channel:answer ${forged}.${good.sigB64} -->`;
  assert.equal(verified([askC(), comment(101, T0 + MIN, body)]), null);
});

test('an answer signed by another key is rejected', () => {
  const stranger = crypto.generateKeyPairSync('ed25519');
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { key: stranger.privateKey })]), null);
  assert.equal(verified([askC(), answerC(101, T0 + MIN)], T0 + 10 * MIN, stranger.publicKey), null);
});

test('only an Ed25519 public key can verify: an EC or RSA key is refused outright', () => {
  const comments = [askC(), answerC(101, T0 + MIN)];
  for (const type of ['ec', 'rsa']) {
    const other = type === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const [block] = parseAnswerBlocks(comments[1].body);
    const res = verifyBlock(block, listAsks(comments)[0], { ...ctx(), id: ID, publicKey: other.publicKey });
    assert.deepEqual(res, { ok: false, reason: 'key type' }, type);
  }
});

test('an expired answer is rejected', () => {
  const comments = [askC(), answerC(101, T0 + MIN, { validHours: 1 })];
  assert.ok(verified(comments, T0 + 59 * MIN));
  assert.equal(verified(comments, T0 + 61 * MIN), null);
});

test('N3: hasValidAnswer counts any properly signed answer bound to the ask, expired or issued for another head; not forged or edited ones', () => {
  const asks = (c) => listAsks(c)[0];
  const has = (c, over = {}) => hasValidAnswer(c, asks(c), { repo: REPO, pr: PR, nowMs: T0 + 999 * HOUR, publicKey: KEYS.publicKey, ...over });
  assert.equal(has([askC(), answerC(101, T0 + MIN, { validHours: 1 })]), true, 'expired');
  assert.equal(has([askC(), answerC(101, T0 + MIN, { headSha: 'b2'.repeat(20) })]), true, 'other head');
  assert.equal(has([askC(), answerC(101, T0 + MIN)], { headSha: 'c3'.repeat(20) }), true, 'a head in ctx is ignored');
  assert.equal(has([askC()]), false);
  assert.equal(has([askC(), answerC(101, T0 + MIN, { key: crypto.generateKeyPairSync('ed25519').privateKey })]), false, 'forged');
  assert.equal(has([askC(), answerC(101, T0 + MIN, { askCommentId: 55 })]), false, 'other ask');
  assert.equal(has([askC(), answerC(101, T0 + MIN, { over: { v: 2 } })]), false, 'old version');
  assert.equal(has([askC(), answerC(101, T0 + MIN, { over: { authority: 'owner-chat' } })]), false);
  assert.equal(has([askC(ASK_ID, T0, ID, QUESTION, { updatedMs: T0 + MIN }), answerC(101, T0 + 2 * MIN)]), false, 'edited ask');
  assert.equal(has([answerC(99, T0 - MIN, { issuedMs: T0 + MIN }), askC(100, T0)]), false, 'before the ask');
});

test('wrong repo, PR, id, version, authority or answer are rejected', () => {
  const cases = [
    { repo: 'acme/other' }, { pr: 8 }, { id: 'another-id' }, { v: 1 }, { v: 2 }, { v: 4 }, { answer: '' }, { answer: 7 },
    { authority: 'owner-local-session' }, { authority: 'owner' }, { authority: 'owner-chat' }, { authority: undefined },
  ];
  for (const over of cases) {
    assert.equal(verified([askC(), answerC(101, T0 + MIN, { over })]), null, JSON.stringify(over));
  }
  assert.ok(verified([askC(), answerC(101, T0 + MIN, { over: { repo: 'ACME/APP' } })]), 'repo compares case-insensitively like GitHub');
});

test('a v1 answer signed under the old format (no authority, no binding) is rejected', () => {
  const old = { v: 1, repo: REPO, pr: PR, id: ID, answer: 'yes', decided_by: 'owner-local-session', issued_at: iso(T0 + MIN), expires_at: iso(T0 + 25 * HOUR) };
  assert.equal(verified([askC(), rawAnswerC(101, T0 + MIN, old)]), null);
});

test('a v2 answer (the old format with owner-chat) is rejected even with a good signature', () => {
  const v2 = { v: 2, repo: REPO, pr: PR, id: ID, ask_comment_id: ASK_ID, question_sha256: questionSha256(QUESTION), answer: 'yes', authority: 'local-session', issued_at: iso(T0 + MIN), expires_at: iso(T0 + 25 * HOUR) };
  assert.equal(verified([askC(), rawAnswerC(101, T0 + MIN, v2)]), null);
  assert.equal(verified([askC(), rawAnswerC(101, T0 + MIN, { ...v2, authority: 'owner-chat', owner_quote: 'ok' })]), null);
});

test('N6: an answer is bound to the PR head: another sha, a missing sha or no known head all fail closed', () => {
  const comments = [askC(), answerC(101, T0 + MIN)];
  assert.ok(verified(comments));
  const [block] = parseAnswerBlocks(comments[1].body);
  const check = (headSha) => verifyBlock(block, listAsks(comments)[0], { ...ctx(), id: ID, headSha });
  assert.equal(check(HEAD).ok, true);
  assert.deepEqual(check('b2'.repeat(20)), { ok: false, reason: 'head' });
  assert.deepEqual(check(undefined), { ok: false, reason: 'head' });
  assert.deepEqual(check(''), { ok: false, reason: 'head' });
  assert.equal(check(HEAD.toUpperCase()).ok, true, 'sha compares case-insensitively');
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { over: { head_sha: undefined } })]), null, 'payload without head_sha');
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { over: { head_sha: 'main' } })]), null, 'not a sha');
});

test('H2: an answer for another ask comment or another question text is rejected', () => {
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { askCommentId: 99 })]), null, 'other ask comment id');
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { questionSha256: questionSha256('Delete the database?') })]), null, 'other question text');
  const edited = askC(ASK_ID, T0, ID, 'Deploy now? (also wipe prod)');
  assert.equal(verified([edited, answerC(101, T0 + MIN)]), null, 'answer signed for different text than the ask holds');
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { over: { ask_comment_id: String(ASK_ID) } })]), null, 'id must be a number');
});

test('a local-session payload carrying an owner_quote is rejected by the verifier', () => {
  const base = { ...buildAnswerPayload({ ...fields(), issuedAt: iso(T0 + MIN), validHours: 24 }) };
  assert.ok(verified([askC(), rawAnswerC(101, T0 + MIN, base)]));
  assert.equal(verified([askC(), rawAnswerC(101, T0 + MIN, { ...base, owner_quote: 'sneaky' })]), null);
  assert.equal(verified([askC(), rawAnswerC(101, T0 + MIN, { ...base, owner_quote: '' })]), null);
});

test('an answer issued before the ask (beyond 5 min skew) is rejected; within the skew it is accepted', () => {
  assert.equal(SKEW_MS, 5 * MIN);
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { issuedMs: T0 - 6 * MIN })]), null);
  assert.ok(verified([askC(), answerC(101, T0 + MIN, { issuedMs: T0 - SKEW_MS + 1000 })]));
});

test('M1: the ask comment created_at is the time base, not the self-reported asked_at', () => {
  // The ask body claims it was asked 10 hours earlier; GitHub says it was created at T0.
  const backdated = comment(ASK_ID, T0, buildAskBody({ id: ID, text: QUESTION, askedAt: iso(T0 - 10 * HOUR) }));
  assert.equal(verified([backdated, answerC(101, T0 + MIN, { issuedMs: T0 - HOUR })]), null);
  assert.ok(verified([backdated, answerC(101, T0 + MIN, { issuedMs: T0 - MIN })]));
});

test('an answer issued far in the future is rejected', () => {
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { issuedMs: T0 + 60 * MIN })]), null);
});

test('a validity window over 7 days is rejected', () => {
  assert.equal(verified([askC(), answerC(101, T0 + MIN, { validHours: 24 * 8 })]), null);
  assert.ok(verified([askC(), answerC(101, T0 + MIN, { validHours: 24 * 7 })]), 'exactly 7 days is still fine');
});

test('a valid signed comment posted BEFORE the ask comment does not count (replay of an old answer)', () => {
  const comments = [answerC(99, T0 - MIN, { issuedMs: T0 + MIN }), askC(100, T0)];
  assert.equal(verified(comments), null);
});

test('a comment with a lower id but a later timestamp, or the reverse, does not count', () => {
  assert.equal(verified([askC(100, T0), answerC(99, T0 + MIN, { issuedMs: T0 + MIN })]), null);
  assert.equal(verified([askC(100, T0), answerC(101, T0 - MIN, { issuedMs: T0 + MIN })]), null);
});

test('the first valid answer wins, and invalid blocks around it are ignored', () => {
  const stranger = crypto.generateKeyPairSync('ed25519');
  const comments = [
    askC(), answerC(101, T0 + MIN, { key: stranger.privateKey }),
    answerC(102, T0 + 2 * MIN, { answer: 'first' }), answerC(103, T0 + 3 * MIN, { answer: 'second' }),
  ];
  assert.equal(verified(comments).answer, 'first');
});

// ---- parsing ----

test('an ask comment whose updated_at is missing or differs from created_at counts as edited (fail closed)', () => {
  const noUpdated = { ...askC(), updated_at: undefined };
  assert.equal(listAsks([noUpdated])[0].edited, true);
  assert.equal(listAsks([askC(ASK_ID, T0, ID, QUESTION, { updatedMs: T0 + 1000 })])[0].edited, true);
});

test('N3: pendingQuestions skips asks with any valid answer (even expired) and asks in ignoreIds', () => {
  const comments = [askC(100, T0, 'answered-q'), answerC(101, T0 + MIN, { id: 'answered-q', askCommentId: 100, validHours: 1 }), askC(102, T0 + 2 * MIN, 'open-one'), askC(103, T0 + 3 * MIN, 'ignored-one')];
  const late = { ...ctx(T0 + 100 * HOUR) };
  assert.deepEqual(pendingQuestions(comments, late).map((a) => a.id), ['open-one', 'ignored-one']);
  assert.deepEqual(pendingQuestions(comments, { ...late, ignoreIds: new Set([103]) }).map((a) => a.id), ['open-one']);
  assert.deepEqual(pendingQuestions(comments, { ...late, ignoreIds: [102, 103] }).map((a) => a.id), []);
});

// A folder with channel-public.pem for `key` and, unless `pin` is null, channel.json holding `pin` (default: the key's own fingerprint).
function trustDir(t, { key = KEYS.publicKey, pin = publicKeyFingerprint(key), json } = {}) {
  const dir = tmpDir('cloudpilot-trust-');
  fs.writeFileSync(path.join(dir, 'channel-public.pem'), publicPem(key));
  if (json !== undefined) fs.writeFileSync(path.join(dir, 'channel.json'), json);
  else if (pin !== null) fs.writeFileSync(path.join(dir, 'channel.json'), JSON.stringify({ fingerprint: pin }));
  return dir;
}

test('L2: a pinned key loads; a different pin, a different key or another key type fails closed', (t) => {
  const dir = tmpDir();
  const file = path.join(dir, 'k.pem');
  fs.writeFileSync(file, publicPem());
  const fp = publicKeyFingerprint(KEYS.publicKey);
  assert.match(fp, /^[0-9a-f]{64}$/);
  assert.equal(loadPublicKey(file).asymmetricKeyType, 'ed25519', 'unpinned unless a pin is given');
  assert.equal(loadPublicKey(file, { fingerprint: fp }).asymmetricKeyType, 'ed25519');
  assert.equal(loadPublicKey(file, { fingerprint: fp.toUpperCase() }).asymmetricKeyType, 'ed25519', 'the pin compares case-insensitively');
  assert.throws(() => loadPublicKey(file, { fingerprint: '0'.repeat(64) }), /fingerprint/);
  const ec = path.join(dir, 'ec.pem');
  fs.writeFileSync(ec, crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }));
  assert.throws(() => loadPublicKey(ec), /ed25519/);
});

test('the trusted key is channel-public.pem with the pin from channel.json beside it', (t) => {
  const dir = trustDir(t);
  const key = loadTrustedKey(dir);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.equal(publicKeyFingerprint(key), publicKeyFingerprint(KEYS.publicKey));
  assert.equal(readPin(path.join(dir, 'channel.json')), publicKeyFingerprint(KEYS.publicKey));
});

test('a missing pin fails closed: no channel.json, an unreadable one, or one without a fingerprint', (t) => {
  assert.throws(() => loadTrustedKey(trustDir(t, { pin: null })), /pin.*not found|not found.*pin/i);
  assert.throws(() => loadTrustedKey(trustDir(t, { json: '{not json' })), /not valid JSON/);
  assert.throws(() => loadTrustedKey(trustDir(t, { json: '{}' })), /fingerprint/);
  assert.throws(() => loadTrustedKey(trustDir(t, { json: JSON.stringify({ fingerprint: 'abc' }) })), /fingerprint/);
  assert.throws(() => loadTrustedKey(trustDir(t, { json: JSON.stringify({ fingerprint: 42 }) })), /fingerprint/);
  assert.throws(() => loadTrustedKey(trustDir(t, { json: 'null' })), /fingerprint/);
});

test('a pin that does not match the key fails closed', (t) => {
  const other = crypto.generateKeyPairSync('ed25519');
  assert.throws(() => loadTrustedKey(trustDir(t, { pin: publicKeyFingerprint(other.publicKey) })), /does not match the pinned/);
});

test('a missing channel-public.pem fails closed, even with a pin', (t) => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'channel.json'), JSON.stringify({ fingerprint: publicKeyFingerprint(KEYS.publicKey) }));
  assert.throws(() => loadTrustedKey(dir), /channel-public\.pem not found/);
});

test('the pin must be of an Ed25519 key: an EC key with its own correct pin is still refused', () => {
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'channel-public.pem'), ec.publicKey.export({ type: 'spki', format: 'pem' }));
  fs.writeFileSync(path.join(dir, 'channel.json'), JSON.stringify({ fingerprint: publicKeyFingerprint(ec.publicKey) }));
  assert.throws(() => loadTrustedKey(dir), /ed25519/);
});

test('M3: isAgentConfigPath covers agent and automation config at any depth', () => {
  for (const p of ['.claude/settings.json', '.claude/hooks/x.mjs', '.agents/a.md', '.codex/config.toml', '.githooks/pre-commit', '.github/workflows/ci.yml',
    'CLAUDE.md', 'AGENTS.md', 'CLAUDE.local.md', 'website/CLAUDE.md', 'a/b/AGENTS.md', 'website/.claude/skills/x/SKILL.md', 'pkg/.github/dependabot.yml', 'claude.md',
    // N4
    '.mcp.json', 'apps/web/.mcp.json', '.MCP.json', '.husky/pre-commit', 'pkg/.husky/_/husky.sh', '.vscode/tasks.json', 'a/.vscode/settings.json',
    '.devcontainer/devcontainer.json', 'x/.devcontainer/Dockerfile', '.cursor/rules/a.mdc', 'web/.cursor/mcp.json', 'GEMINI.md', 'gemini.md', 'a/b/GEMINI.md', '.vscode\\tasks.json']) {
    assert.equal(isAgentConfigPath(p), true, p);
  }
  for (const p of ['src/claude.ts', 'docs/CLAUDE-notes.md', 'README.md', 'src/.claudex/a', 'github/workflows/x.yml', 'agents/a.md', 'a/CLAUDE.md.bak', '',
    'src/mcp.json', '.mcp.json.bak', 'a/.mcp.jsonc', 'husky/pre-commit', 'src/.huskyrc', 'vscode/a.json', '.vscodex/a', 'devcontainer/a', '.cursorrules', 'cursor/a.md', 'GEMINI-notes.md', 'GEMINI.md.bak', 'docs/gemini.txt']) {
    assert.equal(isAgentConfigPath(p), false, p);
  }
  assert.equal(isAgentConfigPath(undefined), false);
});

test('forkRefusal accepts only a head repository equal (ignoring case) to the base repository', () => {
  assert.equal(forkRefusal({ headRepo: 'acme/app', baseRepo: 'acme/app' }, REPO), null);
  assert.equal(forkRefusal({ headRepo: 'ACME/App', baseRepo: 'acme/app' }, REPO), null);
  assert.equal(forkRefusal({ headRepo: 'ACME/App', baseRepo: null }, REPO), null, 'without a base name the requested repository is the base');
  assert.match(forkRefusal({ headRepo: 'mallory/app', baseRepo: 'acme/app' }, REPO), /fork/);
  assert.match(forkRefusal({ headRepo: null, baseRepo: 'acme/app' }, REPO), /fork/);
  assert.match(forkRefusal({ baseRepo: 'acme/app' }, REPO), /fork/);
  assert.match(forkRefusal({ headRepo: 'acme/app-fork', baseRepo: 'acme/app' }, REPO), /fork/, 'a longer name is not the same repository');
});
