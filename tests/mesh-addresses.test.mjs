import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { MeshAgent } from '../electron/mesh.mjs';
import { MAX_ADDRESSES, meshAddress } from '../electron/addresses.mjs';

const deviceId = () => randomBytes(16).toString('hex');
async function until(predicate, ms = 5000) { const start = Date.now(); while (!predicate()) { if (Date.now() - start > ms) throw new Error('Timed out waiting for condition'); await new Promise(resolve => setTimeout(resolve, 10)); } }
const listening = (server, host = '127.0.0.1') => new Promise(resolve => server.listen(0, host, () => resolve(server.address().port)));
function get(host, port) {
  return new Promise((resolve, reject) => {
    http.get({ host, port, agent: false }, response => {
      const parts = []; response.on('data', part => parts.push(part));
      response.on('end', () => resolve(Buffer.concat(parts).toString()));
    }).on('error', reject);
  });
}
async function app(t, host) {
  const server = http.createServer((_request, response) => response.end('the shared app'));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return listening(server, host);
}
async function agent(t, options) {
  const mesh = new MeshAgent({ deviceName: 'Device', port: 0, lanDiscovery: false, advertise: ['127.0.0.1'], ...options });
  await mesh.start(); t.after(() => mesh.stop());
  return mesh;
}
const service = (port, host = '127.0.0.1') => ({ id: 'a1b2c3d4e5f60718', name: 'Web app', host, port, protocol: 'http' });
const shown = mesh => mesh.snapshot().peers[0]?.services[0];
// A link's address or note can arrive just before its localhost port does.
const ready = (mesh, field) => shown(mesh)?.[field] && shown(mesh).localPort;

// Stands in for LocalAddresses: whatever it is asked for arrives at once.
const stand = ({ enabled = true } = {}) => ({ state: { enabled }, wanted: [], want(list) { this.wanted = list; }, active(ip) { return this.wanted.includes(ip); }, present(ip) { return this.wanted.includes(ip); } });
const onlyLoopback = () => ({ lo0: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }] });
const connected = (viewer, sharer) => viewer.candidate(sharer.deviceId, `127.0.0.1:${sharer.listenPort}`);

// Adding a loopback address needs administrator permission, so tests listen on
// this machine's real network address in its place.
const realIP = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal)?.address;
const needsNetwork = { skip: realIP ? false : 'This machine has no network address to listen on.' };
function listenInstead(t, ip) {
  const listen = net.Server.prototype.listen;
  t.mock.method(net.Server.prototype, 'listen', function (port, host, ...rest) { return listen.call(this, port, host === ip ? realIP : host, ...rest); });
}
async function samePair(t, { local = stand(), port } = {}) {
  port ??= await app(t);
  const secret = randomBytes(32), sharer = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] }), ip = meshAddress(sharer.deviceId);
  listenInstead(t, ip);
  const viewer = await agent(t, { secret, local, interfaces: onlyLoopback });
  // The stand-in address isn't the one clients connect to, which this check relies on.
  t.mock.method(viewer, 'ownClient', () => true);
  connected(viewer, sharer);
  return { port, sharer, viewer, ip, local };
}

// A shared IP that's free to use here. This machine's real address stands in for
// it, listed the way an address added to loopback looks to the system.
async function literal(t, { port, advertised, chosen = false } = {}) {
  port ??= await app(t);
  const secret = randomBytes(32), sharer = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] });
  // The catalog is what names the address, so the app can stay on localhost.
  const catalog = sharer.catalog.bind(sharer), listing = { port: advertised ?? port, ip: realIP };
  sharer.catalog = () => { const answer = catalog(); answer.services[0] = { ...answer.services[0], port: listing.port, ip: listing.ip }; return answer; };
  const local = { ...stand(), active: ip => ip === realIP }, added = () => ({ ...onlyLoopback(), lo1: [{ family: 'IPv4', address: realIP, netmask: '255.255.255.255', internal: true }] });
  const viewer = await agent(t, { secret, local, interfaces: added, approved: chosen ? [`${sharer.deviceId}/${realIP}`] : [] });
  connected(viewer, sharer);
  return { port, sharer, viewer, local, listing };
}

test('shared addresses stay on localhost unless the setting is on', async t => {
  const port = await app(t), secret = randomBytes(32);
  const sharer = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] });
  for (const local of [null, stand({ enabled: false })]) {
    const viewer = await agent(t, { secret, local, interfaces: onlyLoopback });
    connected(viewer, sharer);
    await until(() => shown(viewer)?.localPort);
    await viewer.arrange();
    assert.equal(shown(viewer).realAddress, null);
    assert.equal(shown(viewer).realNote, '');
    assert.deepEqual(local?.wanted ?? [], []);
    await viewer.stop();
  }
});

test('a shared port opens at the sharing device’s mesh IP, and localhost keeps working', needsNetwork, async t => {
  const { port, viewer, ip, local } = await samePair(t);
  await until(() => ready(viewer, 'realAddress'));
  assert.equal(shown(viewer).realAddress, `${ip}:${port}`);
  assert.deepEqual(local.wanted, [ip]);
  assert.deepEqual(viewer.realAddresses(), [`${ip}:${port}`]);
  assert.equal(await get(realIP, port), 'the shared app');
  assert.equal(await get('127.0.0.1', shown(viewer).localPort), 'the shared app');
});

test('turning the setting off closes the address again', needsNetwork, async t => {
  const { port, viewer, local } = await samePair(t);
  await until(() => ready(viewer, 'realAddress'));
  local.state.enabled = false;
  await viewer.arrange();
  assert.equal(shown(viewer).realAddress, null);
  assert.deepEqual(local.wanted, []);
  await assert.rejects(get(realIP, port), /ECONNREFUSED/);
  assert.equal(await get('127.0.0.1', shown(viewer).localPort), 'the shared app');
});

test('a device that leaves takes its address with it', needsNetwork, async t => {
  const { port, sharer, viewer, local } = await samePair(t);
  await until(() => shown(viewer)?.realAddress);
  await sharer.stop();
  await until(() => !viewer.snapshot().peers[0]?.online);
  await viewer.arrange();
  await assert.rejects(get(realIP, port), /ECONNREFUSED/);
  assert.deepEqual(local.wanted, []);
});

test('stopping the mesh releases every address', needsNetwork, async t => {
  const { viewer, local } = await samePair(t);
  await until(() => shown(viewer)?.realAddress);
  await viewer.stop();
  assert.deepEqual(local.wanted, []);
});

test('an address that hasn’t arrived yet says so, then opens', needsNetwork, async t => {
  const local = stand(); let arrived = false;
  local.active = ip => arrived && local.wanted.includes(ip);
  const { port, viewer, ip } = await samePair(t, { local });
  await until(() => shown(viewer)?.localPort && local.wanted.length);
  assert.equal(shown(viewer).realAddress, null);
  assert.equal(shown(viewer).realNote, `Opens at ${ip} once this device allows it.`);
  local.state.status = 'ready';
  assert.equal(shown(viewer).realNote, `Opening at ${ip}…`);
  arrived = true;
  await viewer.arrange();
  assert.equal(shown(viewer).realAddress, `${ip}:${port}`);
});

test('a busy port at the shared address explains itself and localhost still works', needsNetwork, async t => {
  const port = await app(t), holder = net.createServer();
  await new Promise(resolve => holder.listen(port, realIP, resolve));
  t.after(() => holder.close());
  const { viewer } = await samePair(t, { port });
  await until(() => ready(viewer, 'realNote'));
  assert.match(shown(viewer).realNote, /already in use/);
  assert.equal(shown(viewer).realAddress, null);
  assert.equal(await get('127.0.0.1', shown(viewer).localPort), 'the shared app');
});

test('a shared IP that answers on this device’s own network is used there, and nothing is added', needsNetwork, async t => {
  const port = await app(t, realIP), secret = randomBytes(32), local = stand();
  const sharer = await agent(t, { secret, deviceName: 'Laptop', services: [service(port, realIP)] });
  const viewer = await agent(t, { secret, local, interfaces: onlyLoopback });
  connected(viewer, sharer);
  await until(() => shown(viewer)?.realAddress);
  assert.equal(shown(viewer).realAddress, `${realIP}:${port}`);
  assert.equal(shown(viewer).realNote, 'Reached on this device’s own network.');
  assert.equal(shown(viewer).realAsk, null);
  assert.equal(shown(viewer).realChosen, null);
  assert.deepEqual(local.wanted, []);
  assert.equal(await get(realIP, port), 'the shared app');
});

test('a shared IP this device’s network doesn’t reach opens through the mesh by itself, and can go back to localhost', needsNetwork, async t => {
  const { port, sharer, viewer, local } = await literal(t);
  await until(() => ready(viewer, 'realAddress'));
  assert.equal(shown(viewer).realAddress, `${realIP}:${port}`);
  assert.equal(shown(viewer).realNote, 'Reached through the mesh.');
  assert.equal(shown(viewer).realChosen, realIP);
  assert.equal(shown(viewer).realAsk, null);
  assert.deepEqual(local.wanted, [realIP]);
  assert.equal(await get(realIP, port), 'the shared app');
  assert.equal(viewer.asks(sharer.deviceId, realIP), false);

  // Whoever uses this device can send it back to localhost, and that's kept.
  const saved = []; viewer.on('approved', () => saved.push([...viewer.declined]));
  viewer.approve(sharer.deviceId, realIP, false);
  await until(() => !shown(viewer).realAddress);
  assert.deepEqual(saved, [[`${sharer.deviceId}/${realIP}`]]);
  assert.equal(shown(viewer).realAsk, realIP);
  assert.equal(shown(viewer).realChosen, null);
  assert.deepEqual(local.wanted, []);
  await assert.rejects(get(realIP, port), /ECONNREFUSED/);
  assert.equal(await get('127.0.0.1', shown(viewer).localPort), 'the shared app');
  assert.equal(viewer.asks(sharer.deviceId, realIP), true);
  assert.equal(viewer.asks(sharer.deviceId, '10.0.0.9'), false);
  assert.equal(viewer.asks(deviceId(), realIP), false);

  // And open it again from here.
  viewer.approve(sharer.deviceId, realIP, true);
  await until(() => shown(viewer).realAddress);
  assert.deepEqual(saved.at(-1), []);
  assert.equal(await get(realIP, port), 'the shared app');
});

test('localhost chosen for one device doesn’t hold back another sharing the same IP', needsNetwork, async t => {
  const { viewer, local } = await literal(t);
  viewer.declined.add(`${deviceId()}/${realIP}`);
  await until(() => shown(viewer)?.realAddress);
  assert.deepEqual(local.wanted, [realIP]);
});

test('a shared IP moves with its port', needsNetwork, async t => {
  const { port, sharer, viewer, listing } = await literal(t, { chosen: true });
  await until(() => shown(viewer)?.realAddress);
  const closed = net.createServer(), moved = await listening(closed, realIP);
  await new Promise(resolve => closed.close(resolve));
  listing.port = moved; sharer.broadcast();
  await until(() => shown(viewer).realAddress === `${realIP}:${moved}`);
  await assert.rejects(get(realIP, port), /ECONNREFUSED/);
  assert.equal(await get(realIP, moved), 'the shared app');
});

const onMac = { skip: process.platform === 'darwin' && realIP ? false : 'Only Macs have this rule.' };
const portFree = port => new Promise(resolve => { const holder = net.createServer(); holder.once('error', () => resolve(false)); holder.listen(port, '0.0.0.0', () => holder.close(() => resolve(true))); });
function read(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port }); let text = '';
    socket.on('data', part => { text += part; }); socket.on('end', () => resolve(text)); socket.on('close', () => resolve(text)); socket.on('error', reject);
  });
}

test('a shared IP on port 80 opens on a Mac, where one address alone can’t take that port', onMac, async t => {
  if (!await portFree(80)) { t.skip('Something on this machine already uses port 80.'); return; }
  const holder = net.createServer();
  await assert.rejects(new Promise((resolve, reject) => { holder.once('error', reject); holder.listen(80, realIP, () => holder.close(resolve)); }), { code: 'EACCES' });
  const { viewer } = await literal(t, { advertised: 80, chosen: true });
  await until(() => shown(viewer)?.realAddress);
  assert.equal(shown(viewer).realAddress, `${realIP}:80`);
  assert.equal(await get(realIP, 80), 'the shared app');
  // That listener covers every address, and only the chosen one may use it.
  await assert.rejects(get('127.0.0.1', 80), /socket hang up|ECONNRESET/);
  await viewer.stop();
  assert.equal(await portFree(80), true);
});

test('two addresses can each have port 80 on a Mac', onMac, async t => {
  if (!await portFree(80)) { t.skip('Something on this machine already uses port 80.'); return; }
  const mesh = idle({ ...stand(), active: () => true }, { interfaces: os.networkInterfaces }), peer = { id: deviceId(), forwards: new Map() };
  t.mock.method(mesh, 'admit', (_peer, service, socket) => socket.end(service.name));
  const open = async (ip, name) => { const forward = { plan: { how: 'loopback', ip } }; peer.forwards.set(name, forward); await mesh.settle({ peer, id: name, forward, service: { port: 80, name } }); return forward; };
  const first = await open(realIP, 'first'), second = await open('127.0.0.1', 'second'), repeat = await open(realIP, 'repeat');
  assert.equal(await read(realIP, 80), 'first');
  assert.equal(await read('127.0.0.1', 80), 'second');
  // Being opened here doesn't open it to other computers.
  const other = t.mock.method(mesh, 'ownClient', () => false);
  assert.equal(await read(realIP, 80).catch(() => ''), '');
  other.mock.restore();
  // Two links can't both be the same address and port.
  assert.equal(repeat.same.server, null);
  assert.match(repeat.same.error, /already in use/);
  first.same.server.close();
  assert.equal(await read(realIP, 80).catch(() => ''), '');
  assert.equal(await read('127.0.0.1', 80), 'second');
  second.same.server.close();
  await assert.rejects(read('127.0.0.1', 80), /ECONNREFUSED/);
  assert.equal(mesh.lowPorts.size, 0);
});

for (const [name, needing] of [['its VPN', (t, viewer) => { viewer.reserved = () => [realIP]; }], ['its DNS', t => t.mock.method(dns.Resolver.prototype, 'getServers', () => [realIP])]]) {
  test(`an open address gives way when it turns out to be ${name} server`, needsNetwork, async t => {
    const { viewer, local } = await literal(t, { chosen: true });
    await until(() => shown(viewer)?.realAddress);
    needing(t, viewer);
    await viewer.arrange();
    assert.equal(shown(viewer).realAddress, null);
    assert.match(shown(viewer).realNote, /carries another connection/);
    assert.deepEqual(local.wanted, []);
  });
}

test('a choice ends when the device stops sharing that IP', needsNetwork, async t => {
  const { port, sharer, viewer, listing } = await literal(t, { chosen: true });
  await until(() => shown(viewer)?.realAddress);
  const saved = [], another = `${deviceId()}/10.0.0.9`; viewer.on('approved', () => saved.push([[...viewer.approved], [...viewer.declined]]));
  viewer.declined.add(`${sharer.deviceId}/10.0.0.8`); viewer.declined.add(another);
  listing.ip = undefined; sharer.broadcast();
  await until(() => saved.length);
  assert.deepEqual(saved, [[[], [another]]]);
  // Shared again, it opens again by itself.
  listing.ip = realIP; sharer.broadcast();
  await until(() => shown(viewer)?.realAddress === `${realIP}:${port}`);
});

test('a choice stays while its device is away, and can be undone from here', needsNetwork, async t => {
  const { sharer, viewer } = await literal(t, { chosen: true });
  await until(() => shown(viewer)?.realAddress);
  await sharer.stop();
  await until(() => !viewer.snapshot().peers[0]?.online);
  assert.deepEqual(viewer.snapshot().approved, [{ peerId: sharer.deviceId, ip: realIP, name: 'Laptop' }]);
  viewer.approve(sharer.deviceId, realIP, false);
  assert.deepEqual(viewer.snapshot().approved, []);
});

test('a device won’t forward to an address that leads back through the mesh', needsNetwork, async t => {
  const port = await app(t, realIP), secret = randomBytes(32);
  const sharer = await agent(t, { secret, deviceName: 'Laptop', local: { ...stand(), active: ip => ip === realIP }, services: [service(port, realIP)] });
  const viewer = await agent(t, { secret });
  connected(viewer, sharer);
  await until(() => shown(viewer)?.localPort);
  await assert.rejects(get('127.0.0.1', shown(viewer).localPort));
});

test('a refusal can come from a gateway, so a refused shared IP still opens through the mesh', needsNetwork, async t => {
  const closed = net.createServer(), port = await listening(closed, realIP);
  await new Promise(resolve => closed.close(resolve));
  const secret = randomBytes(32), local = stand();
  const sharer = await agent(t, { secret, deviceName: 'Laptop', services: [service(port, realIP)] });
  const viewer = await agent(t, { secret, local, interfaces: onlyLoopback });
  connected(viewer, sharer);
  await until(() => shown(viewer)?.realAddress);
  assert.equal(shown(viewer).realNote, 'Reached through the mesh.');
  assert.deepEqual(local.wanted, [realIP]);
});

// What a connection attempt finds, without touching the network.
function answering(t) {
  const state = { answer: 'open' };
  t.mock.method(net, 'connect', ({ port }) => {
    state.ports?.push(port);
    const answer = port === state.only ? 'open' : state.answer;
    const socket = Object.assign(new EventEmitter(), { setTimeout(_ms, expired) { if (answer === 'silent') setImmediate(expired); }, destroy() {} });
    setImmediate(() => {
      if (answer === 'open') socket.emit('connect');
      if (answer === 'refused') socket.emit('error', Object.assign(new Error('Refused'), { code: 'ECONNREFUSED' }));
    });
    return socket;
  });
  return state;
}
const atHome = () => ({ en0: [{ family: 'IPv4', address: '192.168.1.5', netmask: '255.255.255.0', internal: false }] });
const idle = (local = stand(), options = {}) => new MeshAgent({ secret: randomBytes(32), deviceName: 'Device', port: 0, lanDiscovery: false, local, interfaces: atHome, ...options });

test('an address only opens at its own IP when that can’t hijack anything here', async t => {
  const probe = answering(t), mesh = idle(), id = deviceId();
  const place = (ip, path = '203.0.113.9') => mesh.place({ id, direct: { address: path } }, ip, 8080);

  // A mesh IP goes in by itself only when nothing at all answers there.
  assert.match((await place(meshAddress(id))).note, /already answers from here/);
  mesh.local.active = ip => ip === meshAddress(id);
  assert.deepEqual(await place(meshAddress(id)), { how: 'loopback' });
  mesh.local.active = () => false;
  probe.answer = 'silent'; assert.deepEqual(await place(meshAddress(id)), { how: 'loopback' });
  // A refusal on one port can be a computer listening on another.
  probe.answer = 'refused'; assert.deepEqual(await place(meshAddress(id)), { how: 'ask' });
  mesh.approved.add(`${id}/${meshAddress(id)}`);
  assert.deepEqual(await place(meshAddress(id)), { how: 'loopback' });
  mesh.approved.clear();
  probe.answer = 'open';
  assert.match((await place('8.8.8.8')).note, /Only private addresses/);
  assert.match((await place('169.254.1.1')).note, /Only private addresses/);
  assert.match((await place('192.168.1.5')).note, /this device’s own address/);
  // This device's own network comes first: an address on it that answers is used there.
  assert.deepEqual(await place('192.168.1.20'), { how: 'network' });
  assert.deepEqual(await place('192.168.1.20', '192.168.1.20'), { how: 'network' });
  // One that doesn't answer there is never taken over.
  for (const answer of ['refused', 'silent']) { probe.answer = answer; assert.match((await place('192.168.1.20')).note, /on this device’s network but doesn’t answer there/, answer); }
  // A mesh IP is never on a real network, even one that uses that range.
  probe.answer = 'open';
  const wide = idle(stand(), { interfaces: () => ({ en0: [{ family: 'IPv4', address: '100.64.0.5', netmask: '255.192.0.0', internal: false }] }) });
  assert.match((await wide.place({ id }, meshAddress(id), 8080)).note, /on this device’s network/);
  probe.answer = 'refused';

  // Aliasing the sharing device's own address would cut the path to it.
  assert.match((await place('10.0.0.9', '10.0.0.9')).note, /Nothing answers/);
  probe.answer = 'open';
  assert.deepEqual(await place('10.0.0.9', '10.0.0.9'), { how: 'network' });

  // Any other shared IP: this device's own network when it answers there, otherwise the mesh.
  assert.deepEqual(await place('10.0.0.9'), { how: 'network' });
  for (const answer of ['refused', 'silent']) { probe.answer = answer; assert.deepEqual(await place('10.0.0.9'), { how: 'loopback' }, answer); }
  // Unless whoever uses this device chose localhost for it.
  mesh.declined.add(`${id}/10.0.0.9`);
  assert.deepEqual(await place('10.0.0.9'), { how: 'ask' });
  probe.answer = 'open';
  assert.deepEqual(await place('10.0.0.9'), { how: 'network' });
  mesh.declined.clear(); probe.answer = 'silent';
  // A device often shares its own address on a network that can't be reached from here.
  assert.deepEqual(await mesh.place({ id, addresses: ['10.0.0.12:47820'] }, '10.0.0.12', 80), { how: 'loopback' });
  // If it can be reached, the direct connection on its way there must not be cut
  // off. That address is still only the device's word, so no link goes there yet.
  const ports = probe.ports = [];
  probe.answer = 'open';
  assert.match((await mesh.place({ id, addresses: ['10.0.0.12:47820'] }, '10.0.0.12', 80)).note, /may lead straight to the device sharing it/);
  assert.deepEqual(ports, [47820]);
  delete probe.ports;
  assert.deepEqual(await mesh.place({ id, addresses: ['10.0.0.12:47820'], direct: { address: '10.0.0.12' } }, '10.0.0.12', 80), { how: 'network' });
  // Once chosen and added, the address leads here, so nothing can be learned from it.
  mesh.local.active = ip => ip === '10.0.0.12'; mesh.approved.add(`${id}/10.0.0.12`); probe.answer = 'open';
  assert.deepEqual(await mesh.place({ id, addresses: ['10.0.0.12:47820'] }, '10.0.0.12', 80), { how: 'loopback' });
  mesh.local.active = () => false; mesh.approved.delete(`${id}/10.0.0.12`); probe.answer = 'silent';

  mesh.approved.add(`${id}/10.0.0.9`);
  for (const answer of ['refused', 'silent']) { probe.answer = answer; assert.deepEqual(await place('10.0.0.9'), { how: 'loopback' }, answer); }
  // On a network where that IP is real, the network is used instead.
  probe.answer = 'open';
  assert.deepEqual(await place('10.0.0.9'), { how: 'network' });
});

test('addresses this device depends on are never taken over', async t => {
  const probe = answering(t), mesh = idle(stand(), { reserved: () => ['10.0.0.5'] }), id = deviceId();
  probe.answer = 'silent';
  t.mock.method(dns.Resolver.prototype, 'getServers', () => ['10.0.0.4']);
  mesh.relayURL = 'https://10.0.0.6/';
  mesh.relaySocket = { socket: { remoteAddress: '::ffff:10.0.0.3' } };
  mesh.peers.set('other', { direct: { address: '10.0.0.7' }, addresses: ['10.0.0.8:47820'] });
  for (const ip of ['10.0.0.3', '10.0.0.4', '10.0.0.5', '10.0.0.6', '10.0.0.7']) {
    mesh.approved.add(`${id}/${ip}`);
    assert.match((await mesh.place({ id, direct: { address: '203.0.113.9' } }, ip, 8080)).note, /carries another connection/, ip);
  }
  // What another device merely says is its own stops an address being offered,
  // but can't take away one chosen here.
  assert.match((await mesh.place({ id, direct: { address: '203.0.113.9' } }, '10.0.0.8', 8080)).note, /carries another connection/);
  mesh.approved.add(`${id}/10.0.0.8`);
  assert.deepEqual(await mesh.place({ id, direct: { address: '203.0.113.9' } }, '10.0.0.8', 8080), { how: 'loopback' });
  mesh.relaySocket = null;
  assert.deepEqual(await mesh.place({ id, direct: { address: '203.0.113.9' } }, '10.0.0.2', 8080), { how: 'loopback' });
  mesh.declined.add(`${id}/10.0.0.2`);
  assert.deepEqual(await mesh.place({ id, direct: { address: '203.0.113.9' } }, '10.0.0.2', 8080), { how: 'ask' });
});

test('two devices on one mesh IP: the first seen keeps it, however the second came by it', async t => {
  // There are few enough mesh IPs that a real clash takes a moment to find.
  const seen = new Map(); let clash;
  while (!clash) { const id = deviceId(), address = meshAddress(id); if (seen.has(address)) clash = [seen.get(address), id]; seen.set(address, id); }
  const mesh = idle(), [first, second] = clash, ip = meshAddress(first);
  const earlier = { id: first, known: true, addresses: [] }, later = { id: second, known: true, addresses: [] };
  mesh.peers.set(first, earlier); mesh.peers.set(second, later);
  assert.equal(mesh.needed(later, ip), true);
  assert.equal(mesh.needed(earlier, ip), false);
  // A device that never said who it is doesn't hold anything.
  earlier.known = false;
  assert.equal(mesh.needed(later, ip), false);
});

test('a mesh IP that something here already routes is a choice', async t => {
  const probe = answering(t), id = deviceId(), ip = meshAddress(id);
  probe.answer = 'silent';
  const through = address => idle(stand(), { routeTo: async host => host === ip ? address : '192.168.1.5' });
  assert.deepEqual(await through('10.8.0.2').place({ id }, ip, 8080), { how: 'ask' });
  assert.deepEqual(await through('192.168.1.5').place({ id }, ip, 8080), { how: 'loopback' });
  // An address with no route at all leads nowhere.
  assert.deepEqual(await through('').place({ id }, ip, 8080), { how: 'loopback' });
});

test('a route that can’t be worked out counts as one, rather than hanging or opening by itself', async t => {
  t.mock.method(dgram, 'createSocket', () => { const socket = new EventEmitter(); socket.connect = () => setImmediate(() => socket.emit('error', new Error('EMFILE'))); return socket; });
  assert.equal(await idle().routed('100.70.1.2'), true);
});

test('taking back a mesh IP that was a choice closes it, and it stays closed', async t => {
  const probe = answering(t), mesh = idle(), id = deviceId(), ip = meshAddress(id), place = () => mesh.place({ id }, ip, 8080);
  probe.answer = 'refused';
  assert.deepEqual(await place(), { how: 'ask' });
  mesh.approve(id, ip, true);
  mesh.local.active = address => address === ip;
  assert.deepEqual(await place(), { how: 'loopback' });
  mesh.approve(id, ip, false);
  assert.deepEqual(await place(), { how: 'ask' });
  // Silence afterwards doesn't undo what was decided here.
  mesh.local.active = () => false; probe.answer = 'silent';
  assert.deepEqual(await place(), { how: 'ask' });
  mesh.approve(id, ip, true);
  assert.deepEqual(await place(), { how: 'loopback' });
  mesh.approved.clear();
  assert.deepEqual(await place(), { how: 'loopback' });
});

test('a link to another computer on this network goes to its address alone', () => {
  const mesh = idle(), id = deviceId(), forward = { plan: { how: 'network', ip: '192.168.1.20' } };
  assert.deepEqual(mesh.realLink(forward, { port: 8080 }, { id, direct: { address: '192.168.1.21' } }), { realAddress: '192.168.1.20:8080', realNote: 'Reached on this device’s own network.', realAsk: null, realChosen: null, path: '' });
  assert.equal('path' in mesh.realLink(forward, { port: 8080 }, { id, direct: { address: '192.168.1.20' } }), false);
  assert.equal('path' in mesh.realLink({ plan: { how: 'loopback', ip: '192.168.1.20' }, same: { server: {} } }, { port: 8080 }, { id }), false);
});

test('working out a route sends nothing and gives this device’s own address', async () => {
  const mesh = idle(), address = await mesh.routeTo('127.0.0.1');
  assert.equal(address, '127.0.0.1');
  assert.equal(await mesh.routed('127.0.0.1'), true);
});

test('a mesh IP is only automatic when this device’s own networks don’t use that range', async t => {
  const probe = answering(t), id = deviceId();
  probe.answer = 'silent';
  const tailnet = idle(stand(), { interfaces: () => ({ utun4: [{ family: 'IPv4', address: '100.101.1.1', netmask: '255.255.255.255', internal: false }] }) });
  assert.deepEqual(await tailnet.place({ id }, meshAddress(id), 8080), { how: 'ask' });
});

test('a shared IP in the mesh range means the sharing device’s own mesh IP', async t => {
  answering(t).answer = 'silent';
  const mesh = idle(), id = deviceId(), forward = {};
  await mesh.plan({ peer: { id, direct: { address: '203.0.113.9' } }, forward, service: { port: 8080, ip: '100.70.1.2' } });
  assert.deepEqual(forward.plan, { ip: meshAddress(id), how: 'loopback' });
});

function travelling(t, real) {
  const probe = answering(t), id = deviceId(), ip = '10.0.0.9', forward = {}, trip = { network: atHome(), real };
  // The helper takes a moment to remove an address that's no longer wanted.
  const local = { ...stand(), gone: 0, want(list) { if (this.wanted.length > list.length) this.gone = Date.now() + 60; this.wanted = list; }, present(address) { return this.wanted.includes(address) || Date.now() < this.gone; } };
  // A look finds this device's own address until that's gone, and the network after.
  Object.defineProperty(probe, 'answer', { get: () => local.present(ip) ? 'silent' : trip.real });
  const mesh = idle(local, { interfaces: () => trip.network, approved: [`${id}/${ip}`] });
  mesh.peers.set(id, { id, services: [{ id: 'a', port: 8080, ip }], known: false, forwards: new Map([['a', forward]]) });
  t.mock.method(mesh, 'settle', async () => {});
  return { mesh, local, forward, trip, ip };
}
const elsewhere = () => ({ en0: [{ family: 'IPv4', address: '172.20.0.5', netmask: '255.255.255.0', internal: false }] });

test('after a move to another network, a mesh IP is looked at again too', needsNetwork, async t => {
  const local = { ...stand(), active: ip => ip === address, present: () => false }, mesh = idle(local), address = '100.70.1.2', forward = { plan: { how: 'loopback', ip: address } };
  mesh.network = 'somewhere else';
  local.wanted = [address];
  await mesh.lookAgain([{ forward }]);
  assert.deepEqual(local.wanted, []);
});

test('after a move to another network where a shared IP is real, that network is used', async t => {
  const { mesh, local, forward, trip, ip } = travelling(t, 'silent');
  await mesh.arrange();
  assert.deepEqual(local.wanted, [ip]);
  Object.assign(trip, { network: elsewhere(), real: 'open' });
  await mesh.arrange();
  assert.deepEqual(local.wanted, []);
  assert.equal(forward.plan.how, 'network');
});

test('after a move to another network, a chosen IP that is free there comes back', async t => {
  const { mesh, local, trip, ip } = travelling(t, 'silent');
  await mesh.arrange();
  const want = t.mock.method(local, 'want');
  await mesh.arrange();
  assert.deepEqual(want.mock.calls.map(call => call.arguments[0]), [[ip]]);
  trip.network = elsewhere();
  await mesh.arrange();
  assert.deepEqual(want.mock.calls.map(call => call.arguments[0]).slice(1), [[], [ip]]);
});

test('mesh IPs go first when there are more addresses than can be added', async t => {
  const local = stand(), mesh = idle(local), id = deviceId(), own = meshAddress(id);
  const services = ['10.0.0.1', own, '10.0.0.2'].map((ip, index) => ({ id: String(index), port: 8080, ip }));
  mesh.peers.set(id, { id, services, known: false, forwards: new Map(services.map(item => [item.id, {}])) });
  t.mock.method(mesh, 'plan', async ({ forward, service }) => { forward.plan = { how: 'loopback', ip: service.ip }; });
  t.mock.method(mesh, 'settle', async () => {});
  await mesh.arrange();
  assert.equal(local.wanted[0], own);
  assert.equal(local.wanted.length, 3);
});

test('an address past the limit says why it stayed on localhost', async t => {
  const local = stand(), mesh = idle(local), id = deviceId(), own = meshAddress(id);
  const services = [...Array.from({ length: MAX_ADDRESSES + 2 }, (_, index) => `10.0.${index >> 8}.${(index & 255) + 1}`), own].map((ip, index) => ({ id: String(index), port: 8080, ip }));
  const peer = { id, services, known: true, addresses: [], forwards: new Map(services.map(item => [item.id, { port: 1 }])) };
  mesh.peers.set(id, peer);
  t.mock.method(mesh, 'plan', async ({ forward, service }) => { forward.plan = { how: 'loopback', ip: service.ip }; });
  t.mock.method(mesh, 'settle', async () => {});
  await mesh.arrange();
  assert.equal(local.wanted.length, MAX_ADDRESSES); assert.ok(local.wanted.includes(own));
  const left = services.filter(item => !local.wanted.includes(item.ip));
  assert.equal(left.length, 3);
  for (const item of left) assert.match(peer.forwards.get(item.id).plan.note, /Only 64 addresses can open/);
  for (const item of services.filter(item => local.wanted.includes(item.ip))) assert.equal(peer.forwards.get(item.id).plan.note, undefined);
});

test('a slow answer from one device doesn’t hold up another', async t => {
  const mesh = idle(), { resolve, promise } = Promise.withResolvers(), started = [];
  const peers = [deviceId(), deviceId()].map(id => ({ id, services: [{ id: 'a', port: 8080 }], known: false, forwards: new Map([['a', {}]]) }));
  for (const peer of peers) mesh.peers.set(peer.id, peer);
  t.mock.method(mesh, 'plan', async ({ peer }) => { started.push(peer.id); await promise; });
  const arranging = mesh.arrange();
  await until(() => started.length === 2);
  resolve(); await arranging;
});

test('an address already added here is judged without asking the network, and localhost chosen here holds', async t => {
  const probe = answering(t), local = stand(), peer = { id: deviceId(), direct: { address: '203.0.113.9' } }; local.wanted = ['10.0.0.9'];
  const ports = probe.ports = [];
  probe.answer = 'open';
  assert.deepEqual(await idle(local).place(peer, '10.0.0.9', 8080), { how: 'loopback' });
  assert.deepEqual(await idle(local, { declined: [`${peer.id}/10.0.0.9`] }).place(peer, '10.0.0.9', 8080), { how: 'ask' });
  assert.deepEqual(ports, []);
});

test('saved choices and ports that make no sense are dropped', () => {
  const mesh = idle(stand(), { approved: ['a/10.0.0.9', 7, null], assigned: { 'a/b': 8080, 'a/c': 'x', 'a/d': 70000 } });
  assert.deepEqual([...mesh.approved], ['a/10.0.0.9']);
  assert.deepEqual([...mesh.assigned.keys()], ['a/b']);
  assert.equal(idle(stand(), { approved: 'nonsense', assigned: null }).approved.size, 0);
});

test('addresses added here only answer this device', () => {
  const mesh = idle();
  const socket = (remoteAddress, localAddress = '10.0.0.9') => ({ remoteAddress, localAddress });
  assert.equal(mesh.ownClient(socket('127.0.0.1'), '10.0.0.9'), true);
  assert.equal(mesh.ownClient(socket('::ffff:127.0.0.1', '::ffff:10.0.0.9'), '10.0.0.9'), true);
  assert.equal(mesh.ownClient(socket('192.168.1.5'), '10.0.0.9'), true);
  assert.equal(mesh.ownClient(socket('192.168.1.77'), '10.0.0.9'), false);
  // With a low port on every address, connections to any other address are refused.
  assert.equal(mesh.ownClient(socket('127.0.0.1', '192.168.1.5'), '10.0.0.9'), false);
});

test('a device never dials an address that leads back to itself', t => {
  const connect = t.mock.method(net, 'connect', () => { throw new Error('This must not dial.'); });
  const local = stand(); local.wanted = ['10.0.0.9'];
  const mesh = idle(local);
  mesh.dial(deviceId(), '10.0.0.9:47820');
  assert.equal(connect.mock.callCount(), 0);
  mesh.dial(deviceId(), '10.0.0.10:47820');
  assert.equal(connect.mock.callCount(), 1);
});
