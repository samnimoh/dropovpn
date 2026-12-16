import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { Mux, splice } from './mux.mjs';
import { OUTDATED, SecureChannel, createIdentity, discoveryPacket, isDeviceId, meshKeys, openIdentity, readDiscovery, relayProof } from './meshcrypto.mjs';
import { connectWebSocket } from './websocket.mjs';
import { friendlyError } from './errors.mjs';
import { MAX_ADDRESSES, dotted, inMeshRange, isIPv4, isPrivate, meshAddress, number, sameSubnet } from './addresses.mjs';

export const MESH_PORT = 47820, DISCOVERY_PORT = 47821, MAX_SERVICES = 32, GRACE = 30000, STALE = 20000;
const MAX_FRAME = 256 * 1024, MAX_PEERS = 64, RELAY_PEER = 1, RELAY_TUNNEL = 2, RECHECK = 30000, RELEARN = 300000, OUTDATED_FOR = 600000, REMEMBER = 30 * 24 * 60 * 60 * 1000;
const HOSTNAME = /^[a-z0-9]([a-z0-9_-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9_-]*[a-z0-9])?)*\.?$/i;
const hostPort = (host, port) => `${host.includes(':') ? `[${host}]` : host}:${port}`;
export const isLoopback = host => host === 'localhost' || host === '::1' || host.startsWith('127.');
const text = (value, max) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, max) : '';
const listen = (server, port, host) => new Promise((resolve, reject) => {
  const fail = error => { server.off('listening', done); reject(error); };
  const done = () => { server.off('error', fail); resolve(server.address().port); };
  server.once('error', fail); server.once('listening', done); server.listen(port, host);
});
// Whether something on this device's networks already answers at an address.
const probe = (host, port) => new Promise(resolve => {
  const socket = net.connect({ host, port });
  socket.setTimeout(800, () => { socket.destroy(); resolve('silent'); });
  socket.once('connect', () => { socket.destroy(); resolve('open'); });
  socket.on('error', error => resolve(error.code === 'ECONNREFUSED' ? 'refused' : 'silent'));
});
// The address this device would send from to reach a host. Nothing is sent.
const leavesFrom = host => new Promise((resolve, reject) => {
  const socket = dgram.createSocket('udp4');
  socket.on('error', reject);
  socket.connect(9, host, error => { const address = error ? '' : socket.address().address; socket.close(); resolve(address); });
});
// Something already answering on either loopback address owns that port.
export const inUse = port => Promise.all(['127.0.0.1', '::1'].map(host => new Promise(resolve => {
  const socket = net.connect({ host, port });
  socket.setTimeout(400, () => { socket.destroy(); resolve(false); });
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
}))).then(results => results.some(Boolean));

// Accepts "3000", "localhost:3000", "http://192.168.1.20:8080" or "tcp://localhost:5432".
export function parseTarget(value) {
  const invalid = () => new Error('Enter a local address such as 3000, localhost:3000 or http://localhost:3000.');
  if (typeof value !== 'string' || !value.trim() || value.length > 300) throw invalid();
  let address = value.trim();
  if (/^\d+$/.test(address)) address = 'localhost:' + address;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(address);
  if (!scheme) address = 'http://' + address;
  const authority = address.slice(address.indexOf('://') + 3).split(/[/?#]/)[0];
  if (!authority.startsWith('[') && !authority.includes('@') && authority.split(':').length > 2) throw new Error('Put an IPv6 address in brackets, like [::1]:3000.');
  // Read what was typed first: URL parsing would quietly turn "12.34" into
  // 12.0.0.34 and "3000:" into 0.0.11.184.
  const typed = address.match(/^[^:]+:\/\/(\[[^\]]*\]|[^/:?#@]*)(?::(\d*))?(?:[/?#]|$)/);
  if (!typed || typed[2] === '') throw invalid();
  if (!typed[1].startsWith('[') && (!HOSTNAME.test(typed[1]) || (/^[\d.]+$/.test(typed[1]) && !isIPv4(typed[1])))) throw invalid();
  if (!scheme && typed[2] === undefined && !typed[1].includes('.') && typed[1].toLowerCase() !== 'localhost') throw invalid();
  let url; try { url = new URL(address); } catch { throw invalid(); }
  const protocol = url.protocol.slice(0, -1);
  if (!['http', 'https', 'tcp'].includes(protocol) || url.username || url.password) throw invalid();
  const port = Number(url.port || { http: 80, https: 443 }[protocol]);
  let host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw invalid();
  if (host === '0.0.0.0' || host.startsWith('::ffff:7f')) host = '127.0.0.1'; else if (host === '::') host = '::1';
  const path = url.pathname + url.search;
  if (path.length > 256) throw invalid();
  return { host, port, protocol, address: hostPort(host, port), path: path === '/' || protocol === 'tcp' ? '' : path };
}

const validAddress = address => {
  const match = typeof address === 'string' && address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/);
  return !!match && match.slice(1, 5).every(octet => Number(octet) <= 255) && Number(match[5]) >= 1 && Number(match[5]) <= 65535;
};
function cleanCatalog(value) {
  const ids = new Set();
  const services = (Array.isArray(value.services) ? value.services : []).slice(0, MAX_SERVICES).filter(service =>
    service && typeof service.id === 'string' && /^[a-f0-9]{16}$/.test(service.id) && !ids.has(service.id) && ids.add(service.id) && Number.isInteger(service.port) && service.port > 0 && service.port < 65536
  ).map(service => ({ id: service.id, name: text(service.name, 64) || `Port ${service.port}`, port: service.port, protocol: ['http', 'https', 'tcp'].includes(service.protocol) ? service.protocol : 'tcp', ip: isIPv4(service.ip) ? service.ip : null, path: typeof service.path === 'string' && /^\/[\x21-\x7e]{0,255}$/.test(service.path) ? service.path : '' }));
  const addresses = (Array.isArray(value.addresses) ? value.addresses : []).slice(0, 16).filter(validAddress);
  return { name: text(value.name, 64) || 'Unnamed device', platform: text(value.platform, 16), services, addresses };
}

// When a shared address is not running, answer browsers with a readable page
// instead of a bare connection reset.
function connectTarget(stream, { host, port, protocol }, unavailable) {
  const socket = net.connect({ host, port, allowHalfOpen: true });
  let connected = false;
  socket.once('connect', () => { connected = true; socket.setNoDelay(true); splice(stream, socket); });
  socket.on('error', error => {
    if (connected) return;
    if (protocol !== 'http') { stream.destroy(error); return; }
    const body = unavailable + '\n';
    stream.resume(); stream.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  });
  stream.on('error', () => { if (!connected) socket.destroy(); });
}

export class MeshAgent extends EventEmitter {
  constructor({ secret, identity = createIdentity(), deviceName, services = [], relayURL = '', relayToken = '', lanDiscovery = true, direct = true, host = '0.0.0.0', port = MESH_PORT, discoveryPort = DISCOVERY_PORT, advertise = null, discoveryTargets = null, grace = GRACE, version = '', local = null, interfaces = os.networkInterfaces, assigned = {}, approved = [], declined = [], known = [], reserved = () => [], routeTo = leavesFrom, log = () => {} }) {
    super();
    Object.assign(this, { deviceName, services, relayURL, relayToken, lanDiscovery, direct, host, preferredPort: port, discoveryPort, advertise, discoveryTargets, grace, version, local, interfaces, routeTo, log });
    this.identity = openIdentity(identity); this.deviceId = this.identity.deviceId;
    this.keys = meshKeys(secret); this.peers = new Map(); this.candidates = new Map(); this.dialing = new Set(); this.lastDial = new Map(); this.assigned = new Map(Object.entries(assigned || {}).filter(([, port]) => Number.isInteger(port) && port > 0 && port < 65536)); this.serving = new Map();
    this.approved = new Set((Array.isArray(approved) ? approved : []).filter(item => typeof item === 'string')); this.declined = new Set((Array.isArray(declined) ? declined : []).filter(item => typeof item === 'string')); this.reserved = reserved; this.lowPorts = new Map();
    this.relayChannels = new Map(); this.relayPeers = new Set(); this.relayStarted = new Map(); this.relayRetry = new Map(); this.exposed = new Map(); this.relayAttempts = 0; this.pending = 0; this.pendingFrom = new Map();
    this.relay = { status: relayURL ? 'connecting' : 'off', message: relayURL ? 'Connecting to your relay…' : '', publicTunnels: false };
    this.listenPort = null; this.listenError = ''; this.stopped = false;
    for (const item of Array.isArray(known) ? known.slice(0, MAX_PEERS) : []) this.recall(item);
  }
  // Devices seen before stay listed while they're offline, and are tried at the
  // addresses they last gave. What's saved came from them, so it's checked again.
  recall(item) {
    const seen = Date.parse(item?.lastSeen);
    if (!isDeviceId(item?.id) || item.id === this.deviceId || !(Date.now() - seen < REMEMBER)) return;
    const peer = this.peer(item.id);
    Object.assign(peer, cleanCatalog(item), { services: [], known: true, lastSeen: new Date(seen).toISOString() });
    this.candidates.set(peer.id, new Map(peer.addresses.map(address => [address, 0])));
  }
  knownPeers() { return [...this.peers.values()].filter(peer => peer.known).map(({ id, name, platform, lastSeen, addresses }) => ({ id, name, platform, lastSeen, addresses })); }
  async start() {
    if (this.direct) {
      this.server = net.createServer(socket => {
        // Unfinished handshakes are limited overall and per address.
        if (this.stopped || this.pending >= 64 || (this.pendingFrom.get(socket.remoteAddress) || 0) >= 4) socket.destroy(); else this.secure(socket, false);
      });
      for (const port of [this.preferredPort, 0]) {
        try { this.listenPort = await listen(this.server, port, this.host); this.listenError = ''; break; } catch (error) { this.listenError = friendlyError(error); }
      }
      this.server.on('error', () => {});
      if (this.lanDiscovery) this.discover();
    }
    if (this.relayURL) void this.connectRelay();
    this.timer = setInterval(() => this.maintain(), 10000); this.timer.unref?.();
    this.maintain();
  }
  async stop() {
    // Say goodbye first, so other devices know this is not a brief drop.
    if (!this.stopped) { for (const peer of this.peers.values()) for (const session of [peer.direct, peer.relay]) session?.mux.message({ type: 'bye' }); await new Promise(resolve => setTimeout(resolve, 50)); }
    this.stopped = true; clearInterval(this.timer); clearInterval(this.announceTimer); clearTimeout(this.relayTimer);
    for (const timer of this.relayRetry.values()) clearTimeout(timer);
    try { this.udp?.close(); } catch { /* Already closed. */ }
    this.server?.close(); this.relaySocket?.close(1001, 'The mesh stopped on this device.'); this.relayMux?.close();
    for (const channel of this.relayChannels.values()) channel.close('The mesh stopped.');
    for (const peer of this.peers.values()) {
      clearTimeout(peer.graceTimer);
      for (const waiter of peer.waiters) waiter.socket.destroy();
      peer.direct?.mux.close(); peer.relay?.mux.close();
      for (const forward of peer.forwards.values()) this.retire(forward);
      peer.forwards.clear();
    }
    this.local?.want([]);
    for (const tunnel of this.exposed.values()) tunnel.reject?.(new Error('The mesh stopped.'));
    this.exposed.clear();
  }
  update({ deviceName, services }) {
    if (deviceName !== undefined) this.deviceName = deviceName;
    if (services !== undefined) {
      this.services = services;
      for (const [id, streams] of this.serving) if (!services.some(service => service.id === id)) { for (const stream of streams) stream.destroy(new Error('That address is no longer shared.')); this.serving.delete(id); }
    }
    this.broadcast(); this.emit('change');
  }
  catalog() {
    const addresses = this.listenPort ? this.addresses().map(address => `${address}:${this.listenPort}`) : [];
    return { type: 'catalog', name: this.deviceName, platform: process.platform, services: this.services.map(({ id, name, host, port, protocol, path }) => ({ id, name, port, protocol, ...(path ? { path } : {}), ...(isIPv4(host) && !host.startsWith('127.') ? { ip: host } : {}) })), addresses };
  }
  addresses() {
    if (this.advertise) return this.advertise;
    return this.networks().filter(item => !item.address.startsWith('169.254.')).map(item => item.address).slice(0, 12);
  }
  networks() { return Object.values(this.interfaces()).flat().filter(item => item?.family === 'IPv4' && !item.internal); }
  broadcast() { const catalog = this.catalog(); for (const peer of this.peers.values()) for (const session of [peer.direct, peer.relay]) session?.mux.message(catalog); }
  snapshot() {
    return {
      deviceId: this.deviceId, port: this.listenPort, listenError: this.listenError, relay: { ...this.relay }, outdated: !!this.outdated && Date.now() - this.outdated < OUTDATED_FOR,
      approved: [...this.approved].map(key => { const peerId = key.slice(0, key.indexOf('/')); return { peerId, ip: key.slice(peerId.length + 1), name: this.peers.get(peerId)?.name || 'another device' }; }),
      peers: [...this.peers.values()].filter(peer => peer.known).map(peer => ({
        id: peer.id, name: peer.name, platform: peer.platform, online: !!(peer.direct || peer.relay), reconnecting: peer.state === 'reconnecting', path: peer.direct ? 'direct' : peer.relay ? 'relay' : null, lastSeen: peer.lastSeen,
        services: peer.services.map(({ ip, ...service }) => { const forward = peer.forwards.get(service.id); return { ...service, localPort: forward?.port ?? null, error: forward?.error || '', ...this.realLink(forward, service, peer) }; })
      }))
    };
  }
  forwardPorts() { return [...this.peers.values()].flatMap(peer => [...peer.forwards.values()].map(forward => forward.port).filter(Boolean)); }
  realLink(forward, { port }, peer) {
    const plan = forward?.plan;
    if (!plan) return { realAddress: null, realNote: '', realAsk: null, realChosen: null };
    // Whatever opens here at its own IP can go back to localhost.
    const realChosen = plan.how === 'loopback' ? plan.ip : null;
    // A link to a computer that isn't the sharing device goes to its address alone,
    // because a path from a catalog would act there with this person's browser.
    if (plan.how === 'network' && plan.ip !== peer.direct?.address) return { realAddress: hostPort(plan.ip, port), realNote: 'Reached on this device’s own network.', realAsk: null, realChosen, path: '' };
    if (plan.how === 'network') return { realAddress: hostPort(plan.ip, port), realNote: '', realAsk: null, realChosen };
    if (forward.same?.server) return { realAddress: hostPort(plan.ip, port), realNote: inMeshRange(plan.ip) ? '' : 'Reached through the mesh.', realAsk: null, realChosen };
    // Until the address is there, the row says why, so the way back to localhost beside it makes sense.
    if (plan.how === 'loopback' && !forward.same?.error) return { realAddress: null, realNote: this.local?.state.status === 'ready' ? `Opening at ${plan.ip}…` : `Opens at ${plan.ip} once this device allows it.`, realAsk: null, realChosen };
    return { realAddress: null, realNote: plan.note || forward.same?.error || '', realAsk: plan.how === 'ask' && !realChosen ? plan.ip : null, realChosen };
  }
  realAddresses() { return [...this.peers.values()].flatMap(peer => peer.services.map(service => this.realLink(peer.forwards.get(service.id), service, peer).realAddress).filter(Boolean)); }
  // Taking over a shared IP is the choice of whoever uses this device.
  asks(peerId, ip) { return [...(this.peers.get(peerId)?.forwards.values() || [])].some(forward => forward.plan?.how === 'ask' && forward.plan.ip === ip); }
  approve(peerId, ip, allowed) {
    const key = `${peerId}/${ip}`;
    // Undoing a choice has to hold, even for a mesh IP that could open by itself.
    if (allowed) { this.approved.add(key); this.declined.delete(key); } else { this.approved.delete(key); this.declined.add(key); }
    this.emit('approved');
    void this.arrange();
  }

  // Sessions. Each peer has at most one direct and one relayed session; new
  // connections prefer the direct path.
  peer(id) {
    let peer = this.peers.get(id);
    if (peer) return peer;
    // Room is counted among devices that are here, so one that's only remembered
    // doesn't hold a new one back, and can't be pushed out by it. A device that
    // never said who it is gives way, or a member could fill this table unseen.
    const here = [...this.peers.values()].filter(item => !item.known || item.state !== 'offline'), stranger = here.length >= MAX_PEERS && here.find(item => !item.known);
    if (stranger) { this.peers.delete(stranger.id); stranger.direct?.mux.close(); stranger.relay?.mux.close(); }
    if (stranger || here.length < MAX_PEERS) this.peers.set(id, peer = { id, name: '', platform: '', services: [], direct: null, relay: null, forwards: new Map(), waiters: [], known: false, state: 'offline', online: false, lastOnline: 0, graceTimer: null, lastSeen: null });
    return peer;
  }
  attach(kind, channel, initiatorId) {
    const peer = this.peer(channel.peerId);
    if (this.stopped || !peer) { channel.close('This device cannot accept more peers.'); return; }
    const existing = peer[kind];
    // If both devices dial at once, both keep the session the lower id started.
    // A device only dials when it has no session, so a later dial means the
    // existing one is dead on that side, however healthy it looks from here.
    if (existing && existing.initiatorId !== initiatorId && existing.initiatorId < initiatorId && Date.now() - existing.since < 15000) { channel.close('Duplicate session.'); return; }
    const mux = new Mux({ send: frame => channel.write(frame), initiator: initiatorId === this.deviceId });
    const session = { kind, channel, mux, initiatorId, address: channel.address, localAddress: channel.localAddress, since: Date.now() };
    peer.departed = false;
    peer[kind] = session; existing?.mux.close();
    channel.on('record', record => mux.receive(record));
    channel.on('close', () => mux.close());
    mux.on('close', () => { channel.close(); if (peer[kind] === session) { peer[kind] = null; peer.lastOnline = Date.now(); this.sync(peer); } });
    mux.on('message', message => this.catalogReceived(peer, message));
    mux.on('stream', (stream, meta) => {
      const service = this.services.find(item => item.id === meta.service);
      if (!service) { stream.destroy(new Error('That address is no longer shared.')); return; }
      if ((isLoopback(service.host) && this.forwardPorts().includes(service.port)) || this.local?.active(service.host)) { stream.destroy(new Error('That address leads back to another device.')); return; }
      const open = this.serving.get(service.id) || new Set(); open.add(stream); this.serving.set(service.id, open);
      stream.once('close', () => open.delete(stream));
      connectTarget(stream, service, `Nothing answered at ${hostPort(service.host, service.port)} on ${this.deviceName}. Start it there, then reload this page.`);
    });
    mux.message(this.catalog()); this.sync(peer);
  }
  catalogReceived(peer, message) {
    if (message?.type === 'bye') { peer.departed = true; return; }
    if (message?.type !== 'catalog') return;
    Object.assign(peer, cleanCatalog(message), { known: true, lastSeen: new Date().toISOString() });
    for (const address of peer.addresses) this.candidate(peer.id, address);
    this.forget(peer);
    this.emit('known', this.knownPeers());
    this.sync(peer);
  }
  // A choice covers what was shared when it was made, so it ends with that sharing.
  forget(peer) {
    const device = `${peer.id}/`, shared = peer.services.map(service => this.sharedIP(peer, service));
    const ended = [...this.approved, ...this.declined].filter(key => key.startsWith(device) && !shared.includes(key.slice(device.length)));
    if (!ended.length) return;
    for (const key of ended) { this.approved.delete(key); this.declined.delete(key); }
    this.emit('approved');
  }
  sync(peer) {
    const online = !!(peer.direct || peer.relay), path = peer.direct ? 'directly' : 'through your relay';
    if (online) { peer.lastOnline = Date.now(); clearTimeout(peer.graceTimer); peer.graceTimer = null; }
    // A device that drops briefly (a relay reconnect, a computer waking up)
    // keeps its forwarded ports for a grace period, so its addresses keep
    // working and new connections wait for it instead of failing.
    const grace = !online && peer.known && !this.stopped && !peer.departed && Date.now() - peer.lastOnline < this.grace;
    if (grace && !peer.graceTimer) { peer.graceTimer = setTimeout(() => { peer.graceTimer = null; this.sync(peer); }, this.grace - (Date.now() - peer.lastOnline) + 50); peer.graceTimer.unref?.(); }
    const state = online ? 'online' : grace ? 'reconnecting' : 'offline';
    if (peer.known && state !== peer.state && state !== 'reconnecting' && !(state === 'online' && peer.state === 'reconnecting')) this.log(state === 'online' ? `${peer.name} is connected ${path}.` : `${peer.name} went offline.`, state === 'online' ? 'info' : 'warning');
    const left = peer.known && state === 'offline' && peer.state !== 'offline';
    peer.state = state; peer.online = online;
    if (left) {
      peer.lastSeen = new Date().toISOString();
      // The devices known longest stay, so a burst of new ones can't push them out.
      const remembered = [...this.peers.values()].filter(item => item.known && item.state === 'offline');
      if (remembered.length > MAX_PEERS) this.peers.delete(remembered.at(-1).id);
      this.emit('known', this.knownPeers());
    }
    if (online) this.release(peer);
    else if (!grace) for (const waiter of peer.waiters.splice(0)) waiter.socket.destroy();
    const wanted = (online || grace) && peer.known && !this.stopped ? peer.services : [];
    for (const [id, forward] of peer.forwards) if (!wanted.some(service => service.id === id)) { this.retire(forward); peer.forwards.delete(id); }
    for (const service of wanted) if (!peer.forwards.has(service.id)) void this.forward(peer, service);
    this.emit('change'); void this.arrange();
  }
  retire(forward) { forward.server.close(); forward.same?.server?.close(); forward.same = null; }
  // Make a peer's shared address reachable on this device's loopback,
  // preferring the same port it uses on the device that shares it.
  async forward(peer, service) {
    const key = `${peer.id}/${service.id}`, forward = { server: null, port: null, error: '', plan: null, planKey: '', planned: 0, same: null };
    // Half-open, so a client that finishes sending can still read the whole reply.
    forward.server = net.createServer({ allowHalfOpen: true }, socket => this.admit(peer, service, socket));
    forward.server.on('error', () => {});
    peer.forwards.set(service.id, forward);
    // The port this link used before comes first, so links never swap devices.
    // A port this device shares itself is never taken, or two devices that share
    // the same port with nothing running would forward into each other forever.
    const own = this.services.filter(item => isLoopback(item.host)).map(item => item.port);
    // Nor is a port the links to another device remember, even while it's away.
    const held = [...this.assigned].filter(([item]) => !item.startsWith(`${peer.id}/`) && this.peers.get(item.slice(0, item.indexOf('/')))?.known).map(([, port]) => port);
    for (const port of [...new Set([this.assigned.get(key), service.port, 0])].filter(port => port !== undefined && !own.includes(port) && !held.includes(port))) {
      if (port && await inUse(port)) continue;
      if (peer.forwards.get(service.id) !== forward) break;
      try { forward.port = await listen(forward.server, port, '127.0.0.1'); break; } catch { /* Try the next port. */ }
    }
    if (peer.forwards.get(service.id) !== forward || this.stopped) { forward.server.close(); return; }
    if (forward.port) this.remember(key, forward.port); else forward.error = 'No local port is available.';
    this.emit('change'); void this.arrange();
  }
  remember(key, port) {
    if (this.assigned.get(key) === port) return;
    this.assigned.delete(key); this.assigned.set(key, port);
    // One device's addresses can't push out what another device's links remember.
    const device = key.slice(0, key.indexOf('/') + 1);
    for (const item of [...this.assigned.keys()].filter(item => item.startsWith(device)).slice(0, -MAX_SERVICES)) this.assigned.delete(item);
    // Past that, what goes is what this device has known for the shortest time.
    const order = [...this.peers.keys()], rank = item => { const place = order.indexOf(item.slice(0, item.indexOf('/'))); return place < 0 ? Infinity : place; };
    while (this.assigned.size > 256) this.assigned.delete([...this.assigned.keys()].reduce((last, item) => rank(item) > rank(last) ? item : last));
    this.emit('assigned', Object.fromEntries(this.assigned));
  }
  admit(peer, service, socket) {
    // Once spliced, errors are handled there. A client that resets while it is
    // held for a reconnecting device must not become an uncaught error.
    socket.on('error', () => {});
    if (peer.direct || peer.relay) { this.connect(peer, service, socket); return; }
    if (peer.state !== 'reconnecting') { socket.destroy(); return; }
    // Hold the connection until the device is back; data it sends waits in the socket.
    const waiter = { socket, service, timer: setTimeout(() => socket.destroy(), 15000) };
    peer.waiters.push(waiter);
    socket.once('close', () => { clearTimeout(waiter.timer); peer.waiters = peer.waiters.filter(item => item !== waiter); });
  }

  // With same addresses on, a shared address also opens at its own IP: the one
  // it was shared with, or the sharing device's mesh IP for a port on that
  // device. Each pass decides where every address belongs, asks for the IPs that
  // need adding to loopback, then listens on the ones that have arrived.
  // Addresses in the mesh range only ever mean the sharing device's own.
  sharedIP(peer, service) { return service.ip && !inMeshRange(service.ip) ? service.ip : meshAddress(peer.id); }
  async arrange() {
    if (this.arranging) { this.rearrange = true; return; }
    this.arranging = true;
    const before = JSON.stringify(this.snapshot().peers);
    try {
      do {
        this.rearrange = false;
        const entries = [...this.peers.values()].flatMap(peer => [...peer.forwards].map(([id, forward]) => ({ peer, id, forward, service: peer.services.find(item => item.id === id) }))).filter(entry => entry.service);
        await this.lookAgain(entries);
        // Together, so a slow answer from one device never holds up another.
        await Promise.all(entries.map(entry => this.plan(entry)));
        if (this.stopped) return;
        const wanted = [...new Set(entries.filter(entry => entry.forward.plan?.how === 'loopback').map(entry => entry.forward.plan.ip))].sort((a, b) => inMeshRange(b) - inMeshRange(a));
        for (const { forward } of entries) if (forward.plan?.how === 'loopback' && wanted.indexOf(forward.plan.ip) >= MAX_ADDRESSES) forward.plan = { ip: forward.plan.ip, note: `Only ${MAX_ADDRESSES} addresses can open at their own IP at once, so this one stays on localhost.` };
        this.local?.want(wanted.slice(0, MAX_ADDRESSES));
        for (const entry of entries) await this.settle(entry);
      } while (this.rearrange && !this.stopped);
    } finally { this.arranging = false; }
    if (JSON.stringify(this.snapshot().peers) !== before) this.emit('change');
  }
  // Nothing can see past an address added here, so after a move to another
  // network each shared IP goes for a moment, to find out what it is on this one.
  async lookAgain(entries) {
    const here = this.networks().map(item => item.address).join(), moved = this.network !== undefined && this.network !== here;
    this.network = here;
    if (!moved || !this.local?.state.enabled) return;
    const shared = entries.map(entry => entry.forward.plan).filter(plan => plan?.how === 'loopback' && this.local.active(plan.ip)).map(plan => plan.ip);
    if (!shared.length) return;
    this.local.want(this.local.wanted.filter(ip => !shared.includes(ip)));
    for (let waited = 0; waited < 3000 && !this.stopped && shared.some(ip => this.local.present(ip)); waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
  }
  async plan({ peer, forward, service }) {
    if (!this.local?.state.enabled) { forward.plan = null; forward.planKey = ''; return; }
    const ip = this.sharedIP(peer, service), key = [ip, service.port, peer.direct?.address, this.local.active(ip), this.approved.has(`${peer.id}/${ip}`), this.declined.has(`${peer.id}/${ip}`), this.needed(peer, ip), this.addresses()].join();
    // Answers from the network go stale, so those are checked again now and then.
    if (forward.planKey === key && (forward.plan.how === 'loopback' || Date.now() - forward.planned < RECHECK)) return;
    const place = await this.place(peer, ip, service.port);
    Object.assign(forward, { plan: { ip, ...place }, planKey: key, planned: Date.now() });
  }
  // 'network' means the address already works from here, 'loopback' that it
  // needs adding to this device, 'ask' that it can be added if the person using
  // this device chooses to. Otherwise its IP means something else here, and only
  // localhost is safe.
  async place(peer, ip, port) {
    if (!isPrivate(ip)) return { note: 'Only private addresses can open at their own IP, so this one stays on localhost.' };
    const networks = this.networks(), path = peer.direct?.address;
    if (networks.some(item => item.address === ip)) return { note: `${ip} is this device’s own address, so this one stays on localhost.` };
    const home = networks.find(item => sameSubnet(ip, item.address, item.netmask));
    // This device's own network comes first: an address on it is used there when
    // it answers, and never taken over when it doesn't. A mesh IP is never real.
    if (home) return ip !== meshAddress(peer.id) && await probe(ip, port) === 'open' ? { how: 'network' } : { note: `${ip} is on this device’s network but doesn’t answer there, so this one stays on localhost.` };
    // Pointing the sharing device's own address at loopback would cut the direct
    // connection to it, including one it has yet to make from the relay. An
    // address of its own that can't be reached from here is free to choose. Only
    // the connection shows it's really there, because a catalog can say anything.
    if (ip === path) return await probe(ip, port) === 'open' ? { how: 'network' } : { note: `Nothing answers at ${ip}:${port} from here, so this one stays on localhost.` };
    const own = (peer.addresses || []).find(address => address.slice(0, address.lastIndexOf(':')) === ip);
    if (own && !this.local.active(ip) && await probe(ip, Number(own.slice(own.lastIndexOf(':') + 1))) === 'open') return { note: `${ip} may lead straight to the device sharing it, so this one stays on localhost for now.` };
    if (this.needed(peer, ip)) return { note: `${ip} carries another connection on this device, so this one stays on localhost.` };
    const key = `${peer.id}/${ip}`, chosen = this.approved.has(key), declined = this.declined.has(key), atMeshIP = ip === meshAddress(peer.id);
    // A shared IP opens on every device in the mesh, unless someone chose localhost for it here.
    const shared = !atMeshIP && !declined;
    // A mesh IP exists only for this, unless this device's own networks use that range.
    const meshOnly = atMeshIP && !declined && !networks.some(item => inMeshRange(item.address));
    if (this.local.active(ip)) return { how: chosen || shared || meshOnly ? 'loopback' : 'ask' };
    // This device's own network comes first: a shared IP that answers from here is
    // used as it is, and the mesh is the way there only when it doesn't. Adding an
    // address takes it over on every port, and neither silence nor a refusal, which
    // many gateways send for addresses that don't exist, can tell a free address
    // from a computer that isn't listening on this port. So whoever uses this
    // device can always send it back to localhost.
    const answer = await probe(ip, port);
    if (answer === 'open') return atMeshIP ? { note: `${ip} already answers from here and may be a different computer, so this one stays on localhost.` } : { how: 'network' };
    // A member can make a key for any mesh IP, so it opens by itself only where
    // nothing suggests that address leads anywhere from this device.
    return { how: chosen || shared || (meshOnly && answer === 'silent' && !await this.routed(ip)) ? 'loopback' : 'ask' };
  }
  // Whether something here, like a VPN, has its own way to reach an address.
  async routed(ip) {
    try {
      const [there, elsewhere] = await Promise.all([this.routeTo(ip), this.routeTo('192.0.2.1')]);
      return !!there && there !== elsewhere;
    } catch { return true; } // Not knowing isn't a reason to open by itself.
  }
  // Addresses this device depends on stay real, whoever shares them.
  needed(peer, ip) {
    const all = [...this.peers.values()], others = all.filter(item => item !== peer);
    // What a device says is its own doesn't outrank a choice made on this device.
    const listed = this.approved.has(`${peer.id}/${ip}`) ? [] : others.flatMap(item => (item.addresses || []).map(address => address.slice(0, address.lastIndexOf(':'))));
    // The first device seen at a mesh IP keeps it, so a key made to match can't take it.
    const first = all.slice(0, all.indexOf(peer)).filter(item => item.known).map(item => meshAddress(item.id));
    let relay = ''; try { relay = new URL(this.relayURL).hostname; } catch { /* No relay is set. */ }
    // A new resolver, because dns.getServers() keeps the servers from when the app started.
    return [...others.map(item => item.direct?.address), ...listed, ...first, relay, String(this.relaySocket?.socket.remoteAddress).replace(/^::ffff:/, ''), ...new dns.Resolver().getServers(), ...this.reserved()].includes(ip);
  }
  async settle({ peer, id, forward, service }) {
    const plan = forward.plan, ip = plan?.how === 'loopback' && this.local.active(plan.ip) ? plan.ip : null;
    if (forward.same?.server && (forward.same.ip !== ip || forward.same.port !== service.port)) { forward.same.server.close(); forward.same = null; }
    if (!ip || forward.same?.server || this.stopped) { if (!ip) forward.same = null; return; }
    const accept = socket => this.admit(peer, service, socket), busy = { ip, server: null, error: `Port ${service.port} is already in use at ${ip} here, so this one stays on localhost.` };
    let server = net.createServer({ allowHalfOpen: true }, socket => {
      // Loopback addresses can't be reached from other computers, but one added
      // here can: on a Mac, anything on the network could send to it directly.
      if (!this.ownClient(socket, ip)) { socket.on('error', () => {}); socket.destroy(); return; }
      accept(socket);
    });
    server.on('error', () => {});
    try { await listen(server, service.port, ip); }
    catch (error) {
      if (error.code !== 'EACCES' || process.platform !== 'darwin') { forward.same = busy; return; }
      let shared;
      try { shared = await this.lowPort(service.port); }
      catch { forward.same = { ip, server: null, error: `Port ${service.port} can’t be opened at ${ip} here, so this one stays on localhost.` }; return; }
      if (shared.routes.has(ip)) { forward.same = busy; return; }
      shared.routes.set(ip, accept);
      server = { close: () => { shared.routes.delete(ip); if (shared.routes.size) return; shared.server.close(); this.lowPorts.delete(service.port); } };
    }
    if (peer.forwards.get(id) !== forward || this.stopped) { server.close(); return; }
    forward.same = { ip, port: service.port, server, error: '' };
  }
  // A Mac lets ordinary apps take a low port on every address, but not on just
  // one. So one listener serves each such port, and the address decides where
  // a connection goes.
  async lowPort(port) {
    let shared = this.lowPorts.get(port);
    if (!shared) {
      const routes = new Map(), server = net.createServer({ allowHalfOpen: true }, socket => {
        const to = String(socket.localAddress).replace(/^::ffff:/, ''), accept = routes.get(to);
        if (!accept || !this.ownClient(socket, to)) { socket.on('error', () => {}); socket.destroy(); return; }
        accept(socket);
      });
      server.on('error', () => {});
      shared = { routes, server, ready: listen(server, port, '0.0.0.0') };
      this.lowPorts.set(port, shared);
      shared.ready.catch(() => this.lowPorts.delete(port));
    }
    await shared.ready;
    return shared;
  }
  ownClient(socket, ip) {
    const from = String(socket.remoteAddress).replace(/^::ffff:/, ''), to = String(socket.localAddress).replace(/^::ffff:/, '');
    return to === ip && (from.startsWith('127.') || Object.values(this.interfaces()).flat().some(item => item?.address === from));
  }

  connect(peer, service, socket) {
    // After a network change a direct path can look connected for a while, so a
    // quiet one gives way to the relay.
    const session = peer.direct && peer.relay && Date.now() - peer.direct.mux.lastSeen > STALE ? peer.relay : peer.direct || peer.relay;
    let stream; try { stream = session.mux.open({ service: service.id }); } catch { socket.destroy(); return; }
    socket.setNoDelay(true); splice(socket, stream);
  }
  release(peer) {
    for (const waiter of peer.waiters.splice(0)) { clearTimeout(waiter.timer); if (!waiter.socket.destroyed && peer.forwards.has(waiter.service.id)) this.connect(peer, waiter.service, waiter.socket); else waiter.socket.destroy(); }
  }
  // After sleep or a network change, connections that have gone quiet are
  // usually dead. Replace them now instead of waiting for keepalives to notice.
  refresh() {
    if (this.stopped) return;
    const now = Date.now();
    this.lastDial.clear();
    for (const peer of this.peers.values()) for (const session of [peer.direct, peer.relay]) if (session && now - session.mux.lastSeen > STALE) session.mux.close(new Error('The connection went quiet.'));
    // A failed discovery socket gets a fresh start on the new network.
    if (this.lanDiscovery && this.direct && !this.udp) this.discover();
    if (this.relaySocket && now - this.relaySocket.lastReceived > STALE) this.relaySocket.close(4001, 'Reconnecting after sleep or a network change.');
    else if (!this.relaySocket && this.relayURL) { clearTimeout(this.relayTimer); this.relayAttempts = 0; void this.connectRelay(); }
    this.maintain();
  }

  // Direct connections: TCP with length-prefixed handshake and record messages.
  secure(socket, initiator, opened = () => {}) {
    socket.setNoDelay(true); socket.setKeepAlive(true, 15000); socket.on('error', () => {});
    const address = socket.remoteAddress || '';
    const channel = new SecureChannel({ keys: this.keys, identity: this.identity, initiator, timeout: initiator ? 10000 : 5000, send: message => {
      // A peer that stops reading is disconnected rather than buffered without limit.
      if (socket.writableLength > 16 * 1024 * 1024) { socket.destroy(); return; }
      const header = Buffer.allocUnsafe(4); header.writeUInt32BE(message.length); socket.write(Buffer.concat([header, message]));
    } });
    let parts = [], size = 0, need = 4, waiting = true;
    channel.address = address.replace(/^::ffff:/, ''); channel.localAddress = String(socket.localAddress || '').replace(/^::ffff:/, '');
    const settle = () => {
      if (!waiting) return;
      waiting = false; this.pending--;
      const left = (this.pendingFrom.get(address) || 1) - 1;
      if (left) this.pendingFrom.set(address, left); else this.pendingFrom.delete(address);
    };
    this.pending++; this.pendingFrom.set(address, (this.pendingFrom.get(address) || 0) + 1);
    socket.on('data', chunk => {
      // Chunks are joined only once a whole frame has arrived.
      parts.push(chunk); size += chunk.length;
      if (size < need) return;
      let buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
      need = 4;
      while (buffer.length >= 4 && !channel.closed) {
        const length = buffer.readUInt32BE(0);
        // Until the peer proves it holds the mesh key, frames stay small.
        if (length > (channel.open ? MAX_FRAME : 32 * 1024)) { socket.destroy(); return; }
        if (buffer.length < 4 + length) { need = 4 + length; break; }
        const message = buffer.subarray(4, 4 + length); buffer = buffer.subarray(4 + length);
        channel.receive(message);
      }
      parts = buffer.length ? [buffer] : []; size = buffer.length;
    });
    channel.on('open', peerId => { settle(); opened(peerId); this.attach('direct', channel, initiator ? this.deviceId : peerId); });
    channel.on('close', reason => { settle(); socket.destroy(); this.turnedAway(reason); });
    socket.on('close', () => { settle(); channel.close('The connection closed.'); });
    channel.start();
  }
  // A device on an older version can't finish a handshake, so say why it vanished.
  turnedAway(reason) {
    if (reason !== OUTDATED) return;
    if (!this.outdated) this.log(OUTDATED, 'warning');
    this.outdated = Date.now(); this.emit('change');
  }
  candidate(peerId, address) {
    if (peerId === this.deviceId || !validAddress(address)) return;
    // The freshest addresses stay; the stalest makes room when the list is full.
    const known = this.candidates.get(peerId) || new Map(), failures = known.get(address) || 0;
    known.delete(address); known.set(address, failures);
    while (known.size > 16) known.delete(known.keys().next().value);
    this.candidates.delete(peerId); this.candidates.set(peerId, known);
    while (this.candidates.size > MAX_PEERS * 2) this.candidates.delete(this.candidates.keys().next().value);
    if (!this.peers.get(peerId)?.direct) this.dial(peerId, address);
  }
  dial(peerId, address) {
    // One attempt per device at a time, so two paths to it never race.
    if (this.stopped || !this.direct || this.dialing.has(peerId) || Date.now() - (this.lastDial.get(address) || 0) < 20000) return;
    const split = address.lastIndexOf(':');
    // An address added to this device leads back to this device.
    if (this.local?.active(address.slice(0, split))) return;
    let socket, connected = false;
    try { socket = net.connect({ host: address.slice(0, split), port: Number(address.slice(split + 1)), timeout: 4000 }); } catch { this.failed(peerId, address); return; }
    this.dialing.add(peerId); this.lastDial.set(address, Date.now());
    const done = () => this.dialing.delete(peerId);
    socket.once('timeout', () => socket.destroy());
    socket.once('error', () => {});
    socket.once('close', () => { done(); if (!connected) this.failed(peerId, address); });
    socket.once('connect', () => { socket.setTimeout(0); this.secure(socket, true, () => { connected = true; done(); this.candidates.get(peerId)?.set(address, 0); }); });
  }
  failed(peerId, address) {
    const known = this.candidates.get(peerId);
    if (!known?.has(address)) return;
    // Addresses that keep failing, such as replayed announcements, are dropped.
    const failures = known.get(address) + 1;
    if (failures >= 3) known.delete(address); else known.set(address, failures);
  }
  discover() {
    const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true }); this.udp = udp;
    udp.on('error', error => {
      this.log(`Local network discovery is unavailable: ${error.message}`, 'warning');
      try { udp.close(); } catch { /* Already closed. */ }
      if (this.udp === udp) { this.udp = null; clearInterval(this.announceTimer); }
    });
    udp.on('message', (packet, info) => {
      const found = readDiscovery(this.keys, packet);
      if (found && found.deviceId !== this.deviceId) this.candidate(found.deviceId, `${info.address}:${found.port}`);
    });
    udp.bind(this.discoveryPort, () => {
      if (this.udp !== udp) return;
      udp.setBroadcast(true);
      const announce = () => {
        if (!this.listenPort || this.stopped) return;
        const packet = discoveryPacket(this.keys, this.deviceId, this.listenPort);
        for (const { address, port } of this.discoveryTargets || this.broadcastTargets()) udp.send(packet, port, address, () => {});
      };
      clearInterval(this.announceTimer);
      announce(); this.announceTimer = setInterval(announce, 5000); this.announceTimer.unref?.();
    });
  }
  broadcastTargets() {
    const targets = new Set();
    for (const item of this.networks()) {
      if (item.netmask === '255.255.255.255') continue;
      targets.add(dotted((number(item.address) | ~number(item.netmask)) >>> 0));
    }
    return [...targets].map(address => ({ address, port: this.discoveryPort }));
  }
  maintain() {
    if (this.stopped) return;
    const addresses = JSON.stringify(this.catalog().addresses);
    const changed = this.lastAddresses !== undefined && addresses !== this.lastAddresses;
    this.lastAddresses = addresses;
    // A new network: tell peers where to find this device and start fresh connections.
    if (changed) {
      // A session on an address this device no longer has can't come back.
      const current = this.networks().map(item => item.address);
      for (const peer of this.peers.values()) if (isIPv4(peer.direct?.localAddress) && !isLoopback(peer.direct.localAddress) && !current.includes(peer.direct.localAddress)) peer.direct.mux.close(new Error('This device moved to another network.'));
      this.broadcast(); this.refresh(); return;
    }
    for (const [peerId, known] of [...this.candidates]) if (!this.peers.get(peerId)?.direct) for (const address of [...known.keys()]) this.dial(peerId, address);
    for (const [address, time] of this.lastDial) if (Date.now() - time > 60000) this.lastDial.delete(address);
    for (const peerId of this.relayPeers) this.ensureRelay(peerId);
    // Addresses that stopped working may work again, so devices that are still
    // on the relay get another try now and then.
    if (Date.now() - (this.relearned || 0) > RELEARN) {
      this.relearned = Date.now();
      for (const peer of this.peers.values()) if (peer.relay && !peer.direct) for (const address of peer.addresses || []) this.candidate(peer.id, address);
    }
    void this.arrange();
  }

  // Relay: a WebSocket that carries end-to-end encrypted peer messages and,
  // separately, plaintext public-URL streams that the relay itself serves.
  setRelay(patch) { Object.assign(this.relay, patch); this.emit('change'); }
  async connectRelay() {
    if (this.stopped || this.relaySocket) return;
    const attempt = this.relayAttempt = {};
    this.setRelay({ status: 'connecting', message: 'Connecting to your relay…' });
    let socket;
    try {
      const base = this.relayURL.endsWith('/') ? this.relayURL : this.relayURL + '/';
      socket = await connectWebSocket(new URL('_dropovpn/v1/agent', base).href, { maxMessage: 512 * 1024, headers: { Authorization: `Bearer ${this.relayToken}`, 'X-DropoVPN-Mesh': this.keys.id, 'X-DropoVPN-Device': this.deviceId, 'X-DropoVPN-Proof': relayProof(this.identity, this.keys.id), 'X-DropoVPN-Client': `${process.platform} ${this.version || ''}`.trim() } });
    } catch (error) {
      if (this.stopped || attempt !== this.relayAttempt) return;
      this.setRelay({ status: 'error', publicTunnels: false, message: error.status === 401 ? 'The relay did not accept this mesh’s access token.' : error.status === 429 ? 'The relay is full right now.' : error.status ? 'That address did not answer like a DropoVPN relay.' : `The relay is unreachable: ${friendlyError(error)}` });
      this.retryRelay(); return;
    }
    if (this.stopped || attempt !== this.relayAttempt) { socket.close(); return; }
    this.relaySocket = socket; this.relayAttempts = 0;
    const mux = this.relayMux = new Mux({ send: frame => socket.send(Buffer.concat([Buffer.from([RELAY_TUNNEL]), frame])), initiator: false });
    mux.on('stream', (stream, meta) => {
      const tunnel = this.exposed.get(meta.tunnel);
      // Public visitors see a generic page: no device name or internal address.
      if (tunnel) connectTarget(stream, { ...tunnel, protocol: 'http' }, 'The app behind this URL is not running right now. Try again in a moment.'); else stream.destroy(new Error('That public URL has stopped.'));
    });
    mux.on('close', error => socket.close(4000, String(error?.message || 'Closed.').slice(0, 100)));
    // The relay is not trusted with more than dropping traffic, so nothing it
    // sends may throw out of the socket handler.
    socket.on('message', (data, binary) => { try { if (binary) this.relayBinary(data); else this.relayText(data); } catch { /* Ignore malformed relay messages. */ } });
    socket.on('close', (code, reason) => {
      if (this.relaySocket !== socket) return;
      if (!this.stopped) this.log(`Lost the connection to the relay${reason ? ` (${reason})` : ''}. Reconnecting…`, 'warning');
      this.relaySocket = null; this.relayReady = false; mux.close(); this.relayPeers.clear(); this.relayStarted.clear();
      for (const timer of this.relayRetry.values()) clearTimeout(timer);
      this.relayRetry.clear();
      for (const channel of this.relayChannels.values()) channel.close('The relay connection closed.');
      this.relayChannels.clear();
      for (const tunnel of this.exposed.values()) tunnel.online = false;
      if (this.stopped) return;
      this.setRelay({ status: 'connecting', publicTunnels: false, message: code === 4409 ? 'Another copy of this device connected to the relay.' : 'Reconnecting to your relay…' });
      this.retryRelay();
    });
  }
  retryRelay() {
    const delay = Math.min(30000, 1000 * 2 ** this.relayAttempts++);
    this.relayTimer = setTimeout(() => void this.connectRelay(), delay); this.relayTimer.unref?.();
  }
  relayText(data) {
    let message; try { message = JSON.parse(data); } catch { return; }
    if (!message || typeof message !== 'object') return;
    const peer = isDeviceId(message.peer) && message.peer !== this.deviceId ? message.peer : null;
    if (message.type === 'welcome') {
      this.relayReady = true;
      for (const id of Array.isArray(message.peers) ? message.peers.slice(0, MAX_PEERS) : []) if (isDeviceId(id) && id !== this.deviceId) this.relayPeers.add(id);
      this.setRelay({ status: 'connected', message: 'Connected to your relay.', publicTunnels: message.publicTunnels === true });
      for (const id of this.relayPeers) this.ensureRelay(id);
      for (const tunnel of this.exposed.values()) this.requestTunnel(tunnel);
    } else if (message.type === 'joined' && peer && (this.relayPeers.has(peer) || this.relayPeers.size < MAX_PEERS)) {
      this.relayPeers.add(peer);
      // The lower id always starts relayed sessions; a rejoin means the old one is stale.
      if (this.deviceId < peer) { this.relayChannels.get(peer)?.close('The device reconnected.'); this.ensureRelay(peer); }
    } else if (message.type === 'left' && peer) {
      this.relayPeers.delete(peer); this.relayChannels.get(peer)?.close('The device left the relay.');
    } else if ((message.type === 'tunnel' || message.type === 'tunnel-error') && this.exposed.has(message.id)) {
      const tunnel = this.exposed.get(message.id);
      if (message.type === 'tunnel' && typeof message.url === 'string' && /^https?:\/\/[a-z0-9.-]+(:\d+)?$/.test(message.url)) {
        Object.assign(tunnel, { url: message.url, name: text(message.name, 63), online: true, error: '' }); tunnel.resolve?.(message.url);
      } else {
        tunnel.error = text(message.error, 200) || 'The relay refused this public URL.'; tunnel.online = false; tunnel.reject?.(new Error(tunnel.error));
        if (!tunnel.url) this.exposed.delete(message.id);
      }
      tunnel.resolve = tunnel.reject = null; this.emit('change');
    }
  }
  relayBinary(data) {
    if (data[0] === RELAY_TUNNEL) { this.relayMux?.receive(data.subarray(1)); return; }
    if (data[0] !== RELAY_PEER || data.length < 18) return;
    const from = data.subarray(1, 17).toString('hex'), payload = data.subarray(17);
    if (from === this.deviceId) return;
    if (payload[0] === 1) {
      if (from > this.deviceId || !this.relayPeers.has(from)) return;
      this.relayChannels.get(from)?.close('The device started a new session.');
      this.relayChannel(from, false).receive(payload);
    } else this.relayChannels.get(from)?.receive(payload);
  }
  relayChannel(peerId, initiator) {
    const channel = new SecureChannel({ keys: this.keys, identity: this.identity, initiator, send: message => this.relaySocket?.send(Buffer.concat([Buffer.from([RELAY_PEER]), Buffer.from(peerId, 'hex'), message])) });
    this.relayChannels.set(peerId, channel);
    channel.on('open', id => { if (id !== peerId) channel.close('Unexpected device.'); else this.attach('relay', channel, initiator ? this.deviceId : peerId); });
    channel.on('close', reason => { if (this.relayChannels.get(peerId) === channel) this.relayChannels.delete(peerId); this.turnedAway(reason); });
    return channel;
  }
  ensureRelay(peerId) {
    if (!this.relayReady || !(this.deviceId < peerId) || this.relayChannels.has(peerId) || this.relayChannels.size >= MAX_PEERS) return;
    // At most one handshake per device each second, however often the relay asks.
    const wait = 1000 - (Date.now() - (this.relayStarted.get(peerId) || 0));
    if (wait > 0) {
      if (!this.relayRetry.has(peerId)) this.relayRetry.set(peerId, setTimeout(() => { this.relayRetry.delete(peerId); this.ensureRelay(peerId); }, wait).unref());
      return;
    }
    this.relayStarted.set(peerId, Date.now()); this.relayChannel(peerId, true).start();
  }

  // Public URLs served by the relay's own domain.
  expose({ id, name = '', host, port }) {
    if (!this.relayReady) return Promise.reject(new Error('Connect this device to your relay in Device mesh first.'));
    if (!this.relay.publicTunnels) return Promise.reject(new Error('Your relay has no public domain. Set DROPO_PUBLIC_DOMAIN on the relay to enable public URLs.'));
    return new Promise((resolve, reject) => {
      const tunnel = { id, name, host, port, url: null, online: false, error: '', resolve, reject };
      this.exposed.set(id, tunnel); this.requestTunnel(tunnel);
      setTimeout(() => { if (tunnel.reject) { tunnel.reject(new Error('The relay did not answer.')); tunnel.resolve = tunnel.reject = null; this.unexpose(id); } }, 15000).unref?.();
    });
  }
  requestTunnel(tunnel) { this.relaySocket?.send(JSON.stringify({ type: 'expose', id: tunnel.id, name: tunnel.name || undefined, hostHeader: hostPort(tunnel.host, tunnel.port) })); }
  unexpose(id) {
    if (!this.exposed.delete(id)) return;
    this.relaySocket?.send(JSON.stringify({ type: 'unexpose', id }));
    for (const stream of [...(this.relayMux?.streams.values() || [])]) if (stream.meta?.tunnel === id) stream.destroy(new Error('That public URL has stopped.'));
  }
}
