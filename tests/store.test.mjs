import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { Store } from '../electron/store.mjs';
import { openIdentity } from '../electron/meshcrypto.mjs';

test('persists encrypted credentials and profile data, lists no secrets, and forgets them', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dropovpn-store-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const encryption = { isEncryptionAvailable: () => true, encryptString(value) { const iv = randomBytes(16), cipher = createCipheriv('aes-256-cbc', key, iv); return Buffer.concat([iv, cipher.update(value), cipher.final()]); }, decryptString(value) { const cipher = createDecipheriv('aes-256-cbc', key, value.subarray(0, 16)); return Buffer.concat([cipher.update(value.subarray(16)), cipher.final()]).toString(); } };
  const store = new Store(directory, encryption);
  const id = store.add('Work', { config: 'PRIVATE CERTIFICATE', server: 'vpn.test', protocol: 'UDP', requiresAuth: true });
  store.saveCredentials(id, { username: 'sam', password: 'SECRET PASSWORD' });
  const disk = fs.readFileSync(store.file, 'utf8'); assert.doesNotMatch(disk, /PRIVATE CERTIFICATE|SECRET PASSWORD/);
  assert.equal(store.list()[0].hasCredentials, true); assert.equal(store.list()[0].encryptedConfig, undefined);
  const reloaded = new Store(directory, encryption);
  assert.equal(reloaded.credentials(id).password, 'SECRET PASSWORD'); assert.equal(reloaded.config(id), 'PRIVATE CERTIFICATE');
  reloaded.forget(id); assert.equal(reloaded.credentials(id), null); assert.equal(reloaded.list()[0].hasCredentials, false);
  reloaded.remove(id); assert.equal(reloaded.list().length, 0);
});
test('a damaged settings file says which file and what to do', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dropovpn-store-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const safe = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };
  const first = new Store(directory, safe), file = first.file;
  fs.writeFileSync(file, '{ not json');
  assert.throws(() => new Store(directory, safe), error => error.message.includes(file) && /damaged/.test(error.message));
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
});

test('refuses plaintext fallback when OS encryption is unavailable', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dropovpn-vault-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new Store(directory, { isEncryptionAvailable: () => false });
  assert.throws(() => store.add('Work', { config: 'private' }), /credential store is unavailable/);
  assert.equal(store.list().length, 0);
});
test('seals the mesh key and relay token and keeps other mesh settings readable', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dropovpn-mesh-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const encryption = { isEncryptionAvailable: () => true, encryptString(value) { const iv = randomBytes(16), cipher = createCipheriv('aes-256-cbc', key, iv); return Buffer.concat([iv, cipher.update(value), cipher.final()]); }, decryptString(value) { const cipher = createDecipheriv('aes-256-cbc', key, value.subarray(0, 16)); return Buffer.concat([cipher.update(value.subarray(16)), cipher.final()]).toString(); } };
  const store = new Store(directory, encryption), secret = randomBytes(32);
  assert.equal(store.meshSecrets(), null);
  store.saveMesh({ secret, relayToken: 'relay-token-that-is-secret', relayURL: 'wss://relay.example.com/', enabled: true });
  const disk = fs.readFileSync(store.file, 'utf8');
  assert.doesNotMatch(disk, new RegExp(secret.toString('base64').slice(0, 20).replace(/[+/]/g, '.'))); assert.doesNotMatch(disk, /relay-token-that-is-secret/);
  const reloaded = new Store(directory, encryption);
  assert.equal(reloaded.meshSecrets().secret.equals(secret), true);
  assert.equal(reloaded.meshSecrets().relayToken, 'relay-token-that-is-secret');
  assert.match(reloaded.data.mesh.deviceId, /^[a-f0-9]{32}$/); assert.equal(reloaded.data.mesh.lanDiscovery, true);
  // What was chosen to open here decides what a device can reach, so it's sealed too.
  reloaded.saveMesh({ approved: ['a1b2/10.1.2.3'], declined: ['c3d4/10.4.5.6'] });
  assert.doesNotMatch(fs.readFileSync(store.file, 'utf8'), /10\.1\.2\.3|10\.4\.5\.6/);
  assert.deepEqual(new Store(directory, encryption).meshSecrets().approved, ['a1b2/10.1.2.3']);
  assert.deepEqual(new Store(directory, encryption).meshSecrets().declined, ['c3d4/10.4.5.6']);
  reloaded.saveMesh({ approved: [], declined: [] });
  assert.deepEqual(new Store(directory, encryption).meshSecrets().approved, []);
  assert.deepEqual(new Store(directory, encryption).meshSecrets().declined, []);
  const { identity } = reloaded.meshSecrets();
  assert.equal(reloaded.data.mesh.deviceId, openIdentity(identity).deviceId);
  assert.equal(disk.includes(identity.toString('base64')), false);
  assert.equal(new Store(directory, encryption).meshSecrets().identity.equals(identity), true);
  // An install from before device keys gets one, and its old id goes.
  reloaded.data.mesh.encryptedIdentity = ''; reloaded.data.mesh.deviceId = 'a'.repeat(32); reloaded.persist();
  const upgraded = new Store(directory, encryption), fresh = upgraded.meshSecrets().identity;
  assert.equal(upgraded.data.mesh.deviceId, openIdentity(fresh).deviceId);
  assert.equal(new Store(directory, encryption).meshSecrets().identity.equals(fresh), true);
  upgraded.saveMesh({ secret: null, relayToken: '' });
  assert.equal(upgraded.meshSecrets(), null);
});
