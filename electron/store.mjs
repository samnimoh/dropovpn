import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createIdentity, openIdentity } from './meshcrypto.mjs';

export class Store {
  constructor(directory, encryption) {
    this.directory = directory; this.encryption = encryption;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.file = path.join(directory, 'dropovpn.json');
    this.data = { version: 1, profiles: [], secrets: {}, settings: { autoReconnect: true, launchAtLogin: false, minimizeToTray: true, autoUpdate: true, enginePath: '' }, update: { pending: null }, mesh: { enabled: false, deviceId: '', deviceName: '', lanDiscovery: true, sameAddresses: false, assigned: {}, known: [], relayURL: '', services: [], encryptedSecret: '', encryptedRelayToken: '', encryptedIdentity: '', encryptedApproved: '', encryptedDeclined: '' } };
    if (fs.existsSync(this.file)) {
      let saved;
      try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
      catch { throw new Error(`DropoVPN’s settings file is damaged. Move ${this.file} somewhere else and open DropoVPN again to start fresh.`); }
      if (saved.version !== 1 || !Array.isArray(saved.profiles)) throw new Error('Unrecognized DropoVPN data format.');
      this.data = { ...this.data, ...saved, settings: { ...this.data.settings, ...saved.settings }, update: { ...this.data.update, ...saved.update }, mesh: { ...this.data.mesh, ...saved.mesh } };
    }
  }
  persist() {
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    const file = fs.openSync(temporary, 'w', 0o600);
    try { fs.writeFileSync(file, JSON.stringify(this.data, null, 2)); fs.fsyncSync(file); } finally { fs.closeSync(file); }
    fs.renameSync(temporary, this.file);
  }
  seal(value) {
    if (!this.encryption.isEncryptionAvailable()) throw new Error('The operating system credential store is unavailable. Unlock your keychain and try again.');
    return this.encryption.encryptString(JSON.stringify(value)).toString('base64');
  }
  unseal(value) { return JSON.parse(this.encryption.decryptString(Buffer.from(value, 'base64'))); }
  list() { return this.data.profiles.map(({ encryptedConfig, ...profile }) => ({ ...profile, hasCredentials: !!this.data.secrets[profile.id] })); }
  profile(id) { const p = this.data.profiles.find(p => p.id === id); if (!p) throw new Error('Profile not found.'); return p; }
  config(id) { return this.unseal(this.profile(id).encryptedConfig); }
  add(name, parsed) {
    const { config, ...metadata } = parsed;
    const profile = { id: randomUUID(), name: name.slice(0, 80), ...metadata, createdAt: new Date().toISOString(), encryptedConfig: this.seal(config) };
    this.data.profiles.push(profile); this.persist(); return profile.id;
  }
  remove(id) { this.profile(id); this.data.profiles = this.data.profiles.filter(p => p.id !== id); delete this.data.secrets[id]; this.persist(); }
  credentials(id) { this.profile(id); return this.data.secrets[id] ? this.unseal(this.data.secrets[id]) : null; }
  saveCredentials(id, credentials) { this.profile(id); this.data.secrets[id] = this.seal(credentials); this.persist(); }
  forget(id) { this.profile(id); delete this.data.secrets[id]; this.persist(); }
  // The mesh key, relay token, device key and the choices made here about which
  // addresses open are sealed like VPN passwords; everything else is
  // configuration the renderer may see.
  meshSecrets() {
    const mesh = this.data.mesh;
    if (!mesh.encryptedSecret) return null;
    const secret = Buffer.from(this.unseal(mesh.encryptedSecret), 'base64'), relayToken = mesh.encryptedRelayToken ? this.unseal(mesh.encryptedRelayToken) : '';
    if (!mesh.encryptedIdentity) { this.createIdentity(); this.persist(); }
    return { secret, relayToken, identity: Buffer.from(this.unseal(mesh.encryptedIdentity), 'base64'), approved: mesh.encryptedApproved ? this.unseal(mesh.encryptedApproved) : [], declined: mesh.encryptedDeclined ? this.unseal(mesh.encryptedDeclined) : [] };
  }
  // A device's id comes from its key, so the id from before keys existed goes with it.
  createIdentity() {
    const identity = createIdentity(), mesh = this.data.mesh;
    mesh.encryptedIdentity = this.seal(identity.toString('base64')); mesh.deviceId = openIdentity(identity).deviceId;
  }
  saveMesh({ secret, relayToken, approved, declined, ...fields }) {
    const mesh = this.data.mesh;
    if (secret !== undefined) mesh.encryptedSecret = secret ? this.seal(secret.toString('base64')) : '';
    if (relayToken !== undefined) mesh.encryptedRelayToken = relayToken ? this.seal(relayToken) : '';
    if (approved !== undefined) mesh.encryptedApproved = approved.length ? this.seal(approved) : '';
    if (declined !== undefined) mesh.encryptedDeclined = declined.length ? this.seal(declined) : '';
    Object.assign(mesh, fields);
    this.persist();
  }
  settings(update) {
    for (const key of ['autoReconnect', 'launchAtLogin', 'minimizeToTray', 'autoUpdate']) {
      if (key in update) { if (typeof update[key] !== 'boolean') throw new Error('Invalid setting.'); this.data.settings[key] = update[key]; }
    }
    this.persist();
  }
}
