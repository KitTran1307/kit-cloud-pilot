// answer.mjs, the local side: it re-reads the ask, refuses agent-config PRs, signs and posts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { questionSha256 } from '../channel/cloud/channel.mjs';
import { answer, parseArgs as parseAnswerArgs } from '../channel/answer.mjs';
import {
  T0, MIN, HOUR, REPO, PR, ID, HEAD, QUESTION, KEYS, iso, askC, fakeGithub, verified,
} from './helpers.mjs';

const SHA = questionSha256(QUESTION);
const answerArgs = (...extra) => ['--repo', REPO, '--pr', '7', '--id', ID, '--answer', 'yes, deploy', '--question-sha256', SHA, ...extra];
const answerOpts = (over = {}) => ({
  repo: REPO, pr: 7, id: ID, answer: 'yes, deploy', questionSha256: SHA, validHours: 24, dryRun: false, askAuthors: null, ...over,
});

test('answer.mjs signs for the ask id, posts one comment, and its output verifies with the public key', async () => {
  const gh = fakeGithub([askC(100, T0, ID, QUESTION)]);
  const opts = parseAnswerArgs(answerArgs('--valid-hours', '2'), {});
  const r = await answer(opts, { api: gh.api, privateKey: KEYS.privateKey, now: () => T0 + MIN });
  assert.equal(r.status, 'posted');
  assert.equal(r.untrusted_question, QUESTION);
  assert.equal(r.authority, 'local-session');
  assert.equal(r.head_sha, HEAD);
  assert.equal(r.ask_comment_id, 100);
  assert.equal(r.question_sha256, SHA);
  assert.equal(gh.posts.length, 1);
  const hit = verified(gh.comments.map((c) => (c.id === 100 ? c : { ...c, created_at: iso(T0 + MIN) })), T0 + 5 * MIN);
  assert.equal(hit.answer, 'yes, deploy');
  assert.ok(gh.state.calls.includes(`repos/${REPO}/pulls/${PR}`), 'the PR head is read through gh');
  assert.equal(hit.authority, 'local-session');
  assert.equal(hit.expiresAt, iso(T0 + MIN + 2 * HOUR));
});

test('N6: answer.mjs refuses when the PR head cannot be read or is not a sha; a dry run shows the head', async () => {
  const noHead = fakeGithub([askC(100, T0)], { headSha: null });
  await assert.rejects(answer(answerOpts(), { api: noHead.api, privateKey: KEYS.privateKey }), /head/);
  assert.equal(noHead.posts.length, 0);
  const odd = fakeGithub([askC(100, T0)], { headSha: 'main' });
  await assert.rejects(answer(answerOpts(), { api: odd.api, privateKey: KEYS.privateKey }), /head/);
  const dry = await answer(answerOpts({ dryRun: true }), { api: fakeGithub([askC(100, T0)]).api, privateKey: KEYS.privateKey });
  assert.equal(dry.head_sha, HEAD);
});

test('H2/M1: answer.mjs refuses an edited ask and a question hash that does not match the current text', async () => {
  const edited = fakeGithub([askC(100, T0, ID, QUESTION, { updatedMs: T0 + MIN })]);
  await assert.rejects(answer(answerOpts(), { api: edited.api, privateKey: KEYS.privateKey }), /edited/);
  assert.equal(edited.posts.length, 0);
  const changed = fakeGithub([askC(100, T0, ID, 'Deploy now and wipe prod?')]);
  await assert.rejects(answer(answerOpts(), { api: changed.api, privateKey: KEYS.privateKey }), /question/);
  assert.equal(changed.posts.length, 0);
});

test('M2: answer.mjs ignores asks from anyone but the PR author or --ask-authors', async () => {
  const stranger = fakeGithub([askC(100, T0, ID, QUESTION, { author: 'stranger' })]);
  await assert.rejects(answer(answerOpts(), { api: stranger.api, privateKey: KEYS.privateKey }), /no channel ask/);
  const allowed = await answer(answerOpts({ askAuthors: ['stranger'] }), { api: stranger.api, privateKey: KEYS.privateKey, now: () => T0 + MIN });
  assert.equal(allowed.status, 'posted');
  const noAuthor = fakeGithub([askC(100, T0)], { prAuthor: null });
  await assert.rejects(answer(answerOpts(), { api: noAuthor.api, privateKey: KEYS.privateKey }), /no channel ask|author/);
});

test('M3: answer.mjs refuses a PR that touches agent config, or whose file list cannot be read', async () => {
  for (const files of [['src/a.ts', '.claude/settings.json'], ['website/CLAUDE.md'], ['.github/workflows/x.yml'], ['.githooks/pre-commit'], ['.agents/x'], ['.codex/x'],
    ['.mcp.json'], ['a/.mcp.json'], ['.husky/pre-commit'], ['.vscode/tasks.json'], ['.devcontainer/devcontainer.json'], ['.cursor/rules/x.mdc'], ['GEMINI.md'], ['pkg/GEMINI.md']]) {
    const gh = fakeGithub([askC(100, T0)], { files });
    await assert.rejects(answer(answerOpts(), { api: gh.api, privateKey: KEYS.privateKey }), /agent|automation/, files.join());
    assert.equal(gh.posts.length, 0);
  }
  const broken = fakeGithub([askC(100, T0)], { filesError: true });
  await assert.rejects(answer(answerOpts(), { api: broken.api, privateKey: KEYS.privateKey }), /files/);
  const fine = fakeGithub([askC(100, T0)], { files: ['src/a.ts', 'docs/CLAUDE-notes.md'] });
  assert.equal((await answer(answerOpts(), { api: fine.api, privateKey: KEYS.privateKey, now: () => T0 + MIN })).status, 'posted');
});

test('answer.mjs refuses a PR with more files than GitHub will list (the list may hide agent config)', async () => {
  const gh = fakeGithub([askC(100, T0)], { files: Array.from({ length: 3001 }, (_, i) => `src/f${i}.ts`) });
  await assert.rejects(answer(answerOpts(), { api: gh.api, privateKey: KEYS.privateKey }), /too many files/);
  assert.equal(gh.posts.length, 0);
});

test('answer.mjs refuses fork PRs: a head repository that is null or differs (ignoring case) from the base repository', async () => {
  for (const headRepo of ['mallory/app', 'acme/app-fork', null]) {
    const gh = fakeGithub([askC(100, T0)], { headRepo });
    await assert.rejects(answer(answerOpts(), { api: gh.api, privateKey: KEYS.privateKey }), /fork/, String(headRepo));
    await assert.rejects(answer(answerOpts({ dryRun: true }), { api: gh.api }), /fork/, `dry run ${headRepo}`);
    assert.equal(gh.posts.length, 0);
  }
  const same = fakeGithub([askC(100, T0)], { headRepo: 'ACME/App' });
  assert.equal((await answer(answerOpts(), { api: same.api, privateKey: KEYS.privateKey, now: () => T0 + MIN })).status, 'posted');
});

test('answer without a key never posts an unsigned comment', async () => {
  const gh = fakeGithub([askC(100, T0)]);
  await assert.rejects(answer(answerOpts(), { api: gh.api }), /no private key/);
  assert.equal(gh.posts.length, 0);
});
