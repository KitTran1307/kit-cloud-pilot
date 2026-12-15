// keys.mjs: Ed25519 key generation, where keys live, and the refusal to put a private key in a repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  keygen, fingerprint, privateKeyPath, loadLocalPrivateKey,
  localPublicKeyPem, PRIVATE_KEY_NAME, PUBLIC_KEY_NAME,
} from '../channel/keys.mjs';
import { loadPublicKey } from '../channel/cloud/channel.mjs';
import { tmpDir, fakeRepo, KEYS, publicPem } from './helpers.mjs';

const privatePem = (key = KEYS.privateKey) => key.export({ type: 'pkcs8', format: 'pem' });

test('keygen creates a pair, the public half verifies the private half, and a second run refuses to overwrite', () => {
  const dir = path.join(tmpDir(), 'keys');
  const env = { CLOUD_PILOT_KEY_DIR: dir };
  const r = keygen({ env });
  assert.equal(r.privatePath, path.join(dir, PRIVATE_KEY_NAME));
  assert.equal(r.publicPath, path.join(dir, PUBLIC_KEY_NAME));
  assert.match(r.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(r.fingerprint, fingerprint(fs.readFileSync(r.publicPath)));
  const sig = crypto.sign(null, Buffer.from('x'), loadLocalPrivateKey(env));
  assert.equal(crypto.verify(null, Buffer.from('x'), loadPublicKey(r.publicPath), sig), true);
  const before = fs.readFileSync(r.privatePath, 'utf8');
  assert.throws(() => keygen({ env }), /already exists/);
  assert.equal(fs.readFileSync(r.privatePath, 'utf8'), before, 'a refused run leaves the key untouched');
  fs.rmSync(r.publicPath);
  assert.throws(() => keygen({ env }), /already exists/, 'an existing private key alone is enough to refuse');
  assert.equal(fs.readFileSync(r.privatePath, 'utf8'), before);
  assert.notEqual(keygen({ env, force: true }).fingerprint, r.fingerprint, '--force makes a new pair');
});

test('a public key file beside the private key is used when it matches, and refused when it belongs to another key', () => {
  const where = tmpDir();
  fs.writeFileSync(path.join(where, PRIVATE_KEY_NAME), privatePem());
  fs.writeFileSync(path.join(where, PUBLIC_KEY_NAME), publicPem());
  const env = { CLOUD_PILOT_KEY_DIR: where };
  assert.equal(fingerprint(localPublicKeyPem(env)), fingerprint(KEYS.publicKey));
  fs.writeFileSync(path.join(where, PUBLIC_KEY_NAME), publicPem(crypto.generateKeyPairSync('ed25519').publicKey));
  assert.throws(() => localPublicKeyPem(env), /does not belong to the private key/);
});

test('fingerprint is the sha256 of the SPKI DER of the public key', () => {
  const der = KEYS.publicKey.export({ type: 'spki', format: 'der' });
  const expected = crypto.createHash('sha256').update(der).digest('hex');
  assert.equal(fingerprint(KEYS.publicKey), expected);
  assert.equal(fingerprint(publicPem()), expected);
  assert.equal(fingerprint(Buffer.from(publicPem())), expected);
});

// ---- never inside a git working tree or the repository itself ----

test('keygen refuses a private key path inside a git working tree (a .git folder at any ancestor)', () => {
  const repo = fakeRepo();
  for (const sub of ['keys', path.join('a', 'b', 'c', 'keys')]) {
    const env = { CLOUD_PILOT_KEY_DIR: path.join(repo, sub) };
    assert.throws(() => keygen({ env }), /inside a git working tree/, sub);
    assert.equal(fs.existsSync(path.join(repo, sub)), false, 'nothing is created');
  }
  assert.throws(() => keygen({ env: { CLOUD_PILOT_KEY_DIR: repo } }), /inside a git working tree/);
  assert.throws(() => keygen({ env: { CLOUD_PILOT_KEY_DIR: path.join(repo, 'k') }, force: true }), /inside a git working tree/);
  assert.deepEqual(fs.readdirSync(repo), ['.git']);
});

test('keygen (also with --force) refuses while CLOUD_PILOT_PRIVATE_KEY is set: it points at a key you already have', () => {
  const where = tmpDir();
  const mine = path.join(where, 'my-key.pem');
  fs.writeFileSync(mine, privatePem());
  const before = fs.readFileSync(mine, 'utf8');
  for (const env of [{ CLOUD_PILOT_PRIVATE_KEY: mine }, { KIT_HUB_PRIVATE_KEY: mine }, { CLOUD_PILOT_PRIVATE_KEY: mine, CLOUD_PILOT_KEY_DIR: path.join(where, 'keys') }]) {
    for (const force of [false, true]) {
      assert.throws(() => keygen({ env, force }), /CLOUD_PILOT_PRIVATE_KEY is set: unset it to generate a new key \(it points at a key you already have\)/, `${JSON.stringify(Object.keys(env))} force=${force}`);
    }
  }
  assert.equal(fs.readFileSync(mine, 'utf8'), before, 'the existing key is untouched');
  assert.deepEqual(fs.readdirSync(where), ['my-key.pem'], 'nothing was written beside it');
  assert.equal(keygen({ env: { CLOUD_PILOT_PRIVATE_KEY: '', CLOUD_PILOT_KEY_DIR: path.join(where, 'keys') } }).privatePath, path.join(where, 'keys', PRIVATE_KEY_NAME), 'an empty value means unset');
});

test('loading a private key applies the same safe-path rule as keygen: a key inside a git working tree is refused, never read', () => {
  const repo = fakeRepo();
  const inside = path.join(repo, 'secrets', 'k.pem');
  fs.mkdirSync(path.dirname(inside));
  fs.writeFileSync(inside, privatePem());
  for (const env of [{ CLOUD_PILOT_PRIVATE_KEY: inside }, { CLOUD_PILOT_KEY_DIR: path.dirname(inside) }]) {
    const file = privateKeyPath(env);
    if (file !== inside) fs.copyFileSync(inside, file);
    assert.throws(() => loadLocalPrivateKey(env), (err) => /refusing to use the private key at .*inside a git working tree.*outside any repository/s.test(err.message) && err.message.includes(file), JSON.stringify(Object.keys(env)));
    assert.throws(() => localPublicKeyPem(env), /inside a git working tree/);
  }
  const body = privatePem().split('\n').filter((l) => l && !l.startsWith('-----')).join('');
  try { loadLocalPrivateKey({ CLOUD_PILOT_PRIVATE_KEY: inside }); } catch (err) { assert.equal(err.message.includes(body), false, 'the message never holds key material'); }
  // outside any repository it loads as before
  const fine = path.join(tmpDir(), 'k.pem');
  fs.writeFileSync(fine, privatePem());
  assert.equal(loadLocalPrivateKey({ CLOUD_PILOT_PRIVATE_KEY: fine }).asymmetricKeyType, 'ed25519');
});
