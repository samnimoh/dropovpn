import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import dgram from 'node:dgram';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { MAX_SERVICES, MeshAgent, parseTarget } from '../electron/mesh.mjs';
import { OUTDATED, createIdentity, meshKeys, openIdentity, relayProof } from '../electron/meshcrypto.mjs';
import * as websocket from '../electron/websocket.mjs';
const { acceptWebSocket, connectWebSocket } = websocket;
import { createRelay } from '../relay/server.mjs';

const token = 'test-relay-access-token-0123456789';
const deviceId = () => randomBytes(16).toString('hex');
const sha = buffer => createHash('sha256').update(buffer).digest('hex');
async function until(predicate, ms = 5000) { const start = Date.now(); while (!predicate()) { if (Date.now() - start > ms) throw new Error('Timed out waiting for condition'); await new Promise(resolve => setTimeout(resolve, 10)); } }
const listening = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
function get(port, { path = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers, agent: false }, response => {
      const parts = []; response.on('data', part => parts.push(part));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(parts) }));
    }).on('error', reject);
  });
}

// A local "dev server" that reports what it received.
async function devServer(t, large = randomBytes(1)) {
  const server = http.createServer((request, response) => {
    if (request.url === '/large') { response.end(large); return; }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ hello: 'from the shared device', host: request.headers.host, forwardedHost: request.headers['x-forwarded-host'] || null }));
  });
  server.on('upgrade', (request, socket, head) => { const ws = acceptWebSocket(request, socket, head); ws?.on('message', data => ws.send('echo:' + data)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return listening(server);
}
async function agent(t, options) {
  const mesh = new MeshAgent({ deviceName: 'Device', port: 0, lanDiscovery: false, advertise: ['127.0.0.1'], ...options });
  await mesh.start(); t.after(() => mesh.stop());
  return mesh;
}
async function relay(t, options = {}) {
  const server = createRelay({ token, publicDomain: 'tunnels.test', publicScheme: 'http', ...options });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return listening(server);
}
const service = port => ({ id: 'a1b2c3d4e5f60718', name: 'Web app', host: '127.0.0.1', port, protocol: 'http' });
const peerNamed = (mesh, name) => mesh.snapshot().peers.find(peer => peer.name === name);

test('refuses shared addresses that only look like one', () => {
  for (const value of ['hello', '!!!', '-1', '12.34', '3000:', '999.1.1.1:80', 'http://', 'ftp://localhost:21', 'user:pass@localhost:3000']) assert.throws(() => parseTarget(value), /Enter a local address/, value);
  for (const value of ['3000', 'localhost:3000', 'my-box.local:8080', '192.168.1.20:8080', 'http://[::1]:3000']) assert.ok(parseTarget(value).port, value);
});

test('parses shared addresses the way people type them', () => {
  assert.deepEqual(parseTarget('3000'), { host: 'localhost', port: 3000, protocol: 'http', address: 'localhost:3000', path: '' });
  assert.deepEqual(parseTarget('192.168.1.20:8080'), { host: '192.168.1.20', port: 8080, protocol: 'http', address: '192.168.1.20:8080', path: '' });
  assert.equal(parseTarget('http://0.0.0.0:5173/').host, '127.0.0.1');
  // Other spellings of this device can't get around the check for ports that lead back.
  assert.equal(parseTarget('http://[::ffff:127.0.0.1]:3000').host, '127.0.0.1');
  assert.equal(parseTarget('localhost.:3000').host, 'localhost');
  assert.equal(parseTarget('tcp://localhost:5432').protocol, 'tcp');
  assert.equal(parseTarget('http://[::1]:8000').address, '[::1]:8000');
  assert.equal(parseTarget('https://localhost').port, 443);
  for (const bad of ['', 'ftp://host:21', 'localhost:99999', 'http://user:pass@localhost:3000', 'x'.repeat(400)]) assert.throws(() => parseTarget(bad));
});

test('devices connect directly and open each other’s shared addresses on localhost', async t => {
  const large = randomBytes(3 * 1024 * 1024);
  const port = await devServer(t, large), secret = randomBytes(32);
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop' });
  // Stands in for a LAN discovery announcement.
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort && peerNamed(laptop, 'Desktop'));
  const remote = peerNamed(desktop, 'Laptop');
  assert.equal(remote.path, 'direct'); assert.equal(remote.online, true);
  assert.equal(peerNamed(laptop, 'Desktop').path, 'direct');
  // The original port is taken by the real server on this test machine.
  const local = remote.services[0].localPort;
  assert.notEqual(local, port);
  const response = await get(local);
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.body).hello, 'from the shared device');
  assert.equal(sha((await get(local, { path: '/large' })).body), sha(large));
  const ws = await connectWebSocket(`ws://127.0.0.1:${local}/`);
  const reply = new Promise(resolve => ws.once('message', resolve)); ws.send('over the mesh');
  assert.equal(await reply, 'echo:over the mesh'); ws.close();

  // Unsharing removes the forward from the other device.
  laptop.update({ services: [] });
  await until(() => peerNamed(desktop, 'Laptop').services.length === 0);
  await assert.rejects(get(local));
});

test('a stopped shared address returns a readable error page', async t => {
  // Both test devices share one machine. Holding the port on IPv6 loopback
  // keeps the forward off it while IPv4 connections to it are still refused.
  const holder = http.createServer();
  const port = await new Promise(resolve => holder.once('error', () => resolve(null)).listen(0, '::1', () => resolve(holder.address().port)));
  if (!port) return t.skip('IPv6 loopback is unavailable.');
  t.after(() => holder.close());
  const secret = randomBytes(32);
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop' });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  const response = await get(peerNamed(desktop, 'Laptop').services[0].localPort);
  assert.equal(response.status, 502); assert.match(response.body.toString(), /Nothing answered .* on Laptop/);
});

test('a bare IPv6 address gets a hint, and bracketed ones work', () => {
  for (const value of ['::1:3000', 'fe80::1', '::1', 'http://::1:3000', '2001:db8::1:8080']) assert.throws(() => parseTarget(value), /brackets, like \[::1\]:3000/, value);
  assert.equal(parseTarget('[::1]:3000').address, '[::1]:3000');
  assert.equal(parseTarget('http://[::1]:3000/a').path, '/a');
  assert.throws(() => parseTarget('localhost:3000:4'), /brackets/);
});

test('a path typed with an address is kept, and only for web addresses', () => {
  assert.deepEqual(parseTarget('http://localhost:3000/app?x=1'), { host: 'localhost', port: 3000, protocol: 'http', address: 'localhost:3000', path: '/app?x=1' });
  assert.equal(parseTarget('localhost:3000/docs').path, '/docs');
  assert.equal(parseTarget('http://localhost:3000/?x=1').path, '/?x=1');
  assert.equal(parseTarget('http://localhost:3000/#top').path, '');
  for (const value of ['3000', 'localhost:3000', 'localhost:3000/', 'tcp://localhost:5432/ignored']) assert.equal(parseTarget(value).path, '', value);
  assert.equal(parseTarget('http://localhost:3000/café').path, '/caf%C3%A9');
  assert.throws(() => parseTarget(`localhost:3000/${'é'.repeat(100)}`), /Enter a local address/);
});

test('a shared path reaches other devices, and a bad one doesn’t', async t => {
  const port = await devServer(t), secret = randomBytes(32);
  const hostile = { ...service(port), id: 'b1b2c3d4e5f60718', path: '/\nx' }, tall = { ...service(port), id: 'c1b2c3d4e5f60718', path: 'javascript:alert(1)' };
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [{ ...service(port), path: '/app?x=1' }, hostile, tall] }), desktop = await agent(t, { secret, deviceName: 'Desktop' });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services.length === 3);
  assert.deepEqual(peerNamed(desktop, 'Laptop').services.map(item => item.path), ['/app?x=1', '', '']);
});

test('a device seen before stays listed while it’s offline, and is found again', async t => {
  const port = await devServer(t), secret = randomBytes(32), lists = [];
  const identity = createIdentity(), laptop = await agent(t, { secret, identity, deviceName: 'Laptop', services: [service(port)] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop' });
  desktop.on('known', list => lists.push(list));
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.online);
  assert.deepEqual(lists.at(-1).map(item => [item.id, item.name, item.addresses]), [[laptop.deviceId, 'Laptop', [`127.0.0.1:${laptop.listenPort}`]]]);
  await desktop.stop();

  const again = await agent(t, { secret, deviceName: 'Desktop', known: lists.at(-1) });
  await until(() => peerNamed(again, 'Laptop')?.services[0]?.localPort);
  assert.equal(peerNamed(again, 'Laptop').online, true);

  const before = again.knownPeers()[0].lastSeen, saved = []; again.on('known', list => saved.push(list));
  await new Promise(resolve => setTimeout(resolve, 5));
  await laptop.stop();
  await until(() => !peerNamed(again, 'Laptop').online && saved.length);
  assert.ok(saved.at(-1)[0].lastSeen > before);
  const later = await agent(t, { secret, deviceName: 'Desktop', known: again.knownPeers() });
  assert.deepEqual(later.snapshot().peers.map(peer => [peer.name, peer.online, peer.services.length]), [['Laptop', false, 0]]);
});

test('what was saved about other devices is checked before it’s used', async t => {
  const fresh = new Date().toISOString(), id = deviceId(), mesh = await agent(t, { secret: randomBytes(32), known: [
    null, 'nonsense', { id: 'nope', name: 'Bad id', lastSeen: fresh }, { id: deviceId(), name: 'No date' },
    { id: deviceId(), name: 'Long gone', lastSeen: new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString() },
    { id: deviceId(), name: 'From the future', lastSeen: 'tomorrow' },
    { id, name: 'Good\u0000 name', platform: 'darwin', lastSeen: fresh, addresses: ['127.0.0.1:1', 'not an address', 'http://x'], services: [{ id: 'a1b2c3d4e5f60718', port: 80 }] }
  ] });
  assert.deepEqual(mesh.snapshot().peers.map(peer => [peer.id, peer.name, peer.services.length]), [[id, 'Good name', 0]]);
  assert.deepEqual(mesh.knownPeers()[0].addresses, ['127.0.0.1:1']);
});

test('a device that’s only remembered makes room for one that’s here', async t => {
  const now = Date.now(), known = Array.from({ length: 64 }, (_, index) => ({ id: deviceId(), name: `Old ${index}`, lastSeen: new Date(now - (index + 1) * 60000).toISOString() }));
  const secret = randomBytes(32), mesh = await agent(t, { secret, known }), visitor = await agent(t, { secret, deviceName: 'Visitor' });
  assert.equal(mesh.peers.size, 64);
  visitor.candidate(mesh.deviceId, `127.0.0.1:${mesh.listenPort}`);
  await until(() => peerNamed(mesh, 'Visitor')?.online);
  assert.equal(mesh.peers.size, 65);
  assert.ok(peerNamed(mesh, 'Old 63'));
});

test('what’s remembered stays bounded, and the devices known longest stay', async t => {
  const now = Date.now(), known = Array.from({ length: 64 }, (_, index) => ({ id: deviceId(), name: `Old ${index}`, lastSeen: new Date(now - (index + 1) * 60000).toISOString() }));
  const secret = randomBytes(32), mesh = await agent(t, { secret, known, grace: 0 }), visitor = await agent(t, { secret, deviceName: 'Visitor' });
  visitor.candidate(mesh.deviceId, `127.0.0.1:${mesh.listenPort}`);
  await until(() => peerNamed(mesh, 'Visitor')?.online);
  await visitor.stop();
  await until(() => !peerNamed(mesh, 'Visitor'));
  assert.equal(mesh.knownPeers().length, 64);
  assert.ok(peerNamed(mesh, 'Old 63'));
});

test('a flood of new devices can’t push out one known longer, even if it leaves last', async t => {
  const secret = randomBytes(32), mesh = await agent(t, { secret, grace: 0 }), laptop = await agent(t, { secret, deviceName: 'Laptop' });
  mesh.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(mesh, 'Laptop')?.online);
  for (let index = 0; index < 64; index++) Object.assign(mesh.peer(deviceId()), { known: true, name: 'Throwaway', lastSeen: new Date().toISOString() });
  await laptop.stop();
  await until(() => peerNamed(mesh, 'Laptop') && !peerNamed(mesh, 'Laptop').online && mesh.knownPeers().length === 64);
  assert.ok(peerNamed(mesh, 'Laptop'));
});

test('devices that never say who they are can’t push out a remembered one or keep a new one away', async t => {
  const away = deviceId(), secret = randomBytes(32), mesh = await agent(t, { secret, known: [{ id: away, name: 'Away', lastSeen: new Date().toISOString() }] });
  const silent = [], closed = [];
  for (let index = 0; index < 64; index++) { const id = deviceId(); silent.push(id); mesh.peer(id).direct = { mux: { close() { closed.push(id); }, message() {} } }; }
  const visitor = await agent(t, { secret, deviceName: 'Visitor' });
  visitor.candidate(mesh.deviceId, `127.0.0.1:${mesh.listenPort}`);
  await until(() => peerNamed(mesh, 'Visitor')?.online);
  assert.ok(peerNamed(mesh, 'Away'));
  assert.equal(mesh.peers.has(silent[0]), false);
  assert.deepEqual(closed, [silent[0]]);
  assert.equal(mesh.peers.has(silent[1]), true);
});

test('a device connected until this one stops is remembered as seen then', async t => {
  const secret = randomBytes(32), desktop = await agent(t, { secret, deviceName: 'Desktop' }), laptop = await agent(t, { secret, deviceName: 'Laptop' });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.online);
  const before = desktop.knownPeers()[0].lastSeen;
  await new Promise(resolve => setTimeout(resolve, 5));
  await desktop.stop();
  assert.ok(desktop.knownPeers()[0].lastSeen > before);
});

test('a device that’s connected is never pushed out', async t => {
  const mesh = await agent(t, { secret: randomBytes(32) });
  for (let index = 0; index < 64; index++) Object.assign(mesh.peer(deviceId()), { known: true, state: 'online', online: true });
  assert.equal(mesh.peer(deviceId()), undefined);
  assert.equal(mesh.peers.size, 64);
});

test('a member can’t take another device’s place in the mesh', async t => {
  const port = await devServer(t), secret = randomBytes(32);
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] });
  const member = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] }), viewer = await agent(t, { secret, deviceName: 'Viewer' });
  member.deviceId = member.identity.deviceId = laptop.deviceId;
  member.candidate(viewer.deviceId, `127.0.0.1:${viewer.listenPort}`);
  await until(() => member.dialing.size); await until(() => !member.dialing.size);
  assert.equal(viewer.peers.size, 0);
  laptop.candidate(viewer.deviceId, `127.0.0.1:${viewer.listenPort}`);
  await until(() => peerNamed(viewer, 'Laptop')?.services[0]?.localPort);
  assert.deepEqual([...viewer.peers.keys()], [laptop.deviceId]);
});

test('a device that needs updating is reported rather than silently dropped', async t => {
  const secret = randomBytes(32), logs = [], mesh = await agent(t, { secret, log: message => logs.push(message) });
  const say = () => new Promise(resolve => {
    const hello = Buffer.concat([Buffer.from([1, 1]), randomBytes(64)]), message = Buffer.concat([hello, createHmac('sha256', meshKeys(secret).auth).update(hello).digest()]);
    const header = Buffer.alloc(4); header.writeUInt32BE(message.length);
    const socket = net.connect(mesh.listenPort, '127.0.0.1', () => socket.write(Buffer.concat([header, message]))); socket.on('error', resolve); socket.on('close', resolve);
  });
  assert.equal(mesh.snapshot().outdated, false);
  await say(); await say();
  assert.equal(mesh.snapshot().outdated, true);
  assert.deepEqual(logs, [OUTDATED]);
});

test('devices from another mesh never see shared addresses', async t => {
  const port = await devServer(t);
  const laptop = await agent(t, { secret: randomBytes(32), deviceName: 'Laptop', services: [service(port)] });
  const stranger = await agent(t, { secret: randomBytes(32), deviceName: 'Stranger' });
  stranger.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(stranger.snapshot().peers, []); assert.deepEqual(laptop.snapshot().peers, []);
});

test('the relay connects devices across networks and serves public URLs', async t => {
  const port = await devServer(t), relayPort = await relay(t), secret = randomBytes(32);
  const relayURL = `ws://127.0.0.1:${relayPort}`;
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)], direct: false, relayURL, relayToken: token });
  const phone = await agent(t, { secret, deviceName: 'Phone', direct: false, relayURL, relayToken: token });
  await until(() => peerNamed(phone, 'Laptop')?.services[0]?.localPort);
  assert.equal(peerNamed(phone, 'Laptop').path, 'relay');
  assert.equal(laptop.relay.status, 'connected'); assert.equal(laptop.relay.publicTunnels, true);
  assert.equal(JSON.parse((await get(peerNamed(phone, 'Laptop').services[0].localPort)).body).hello, 'from the shared device');

  const url = await laptop.expose({ id: 'tunnel-1', name: 'demo', host: '127.0.0.1', port });
  assert.equal(url, 'http://demo.tunnels.test');
  const response = await get(relayPort, { headers: { host: 'demo.tunnels.test' }, path: '/hello?x=1' });
  const body = JSON.parse(response.body);
  // Dev servers that check Host see their own address, as with ngrok's host rewrite.
  assert.equal(body.host, `127.0.0.1:${port}`); assert.equal(body.forwardedHost, 'demo.tunnels.test');
  const ws = await connectWebSocket(`ws://127.0.0.1:${relayPort}/socket`, { headers: { Host: 'demo.tunnels.test' } });
  const reply = new Promise(resolve => ws.once('message', resolve)); ws.send('through the relay');
  assert.equal(await reply, 'echo:through the relay'); ws.close();

  await assert.rejects(phone.expose({ id: 'tunnel-2', name: 'demo', host: '127.0.0.1', port }), /already in use/);
  laptop.unexpose('tunnel-1');
  await until(() => !laptop.exposed.size);
  assert.match((await get(relayPort, { headers: { host: 'demo.tunnels.test' } })).body.toString(), /not active/);
  assert.equal((await get(relayPort)).status, 200);
});

test('the relay refuses wrong access tokens and a mesh without a public domain', async t => {
  const relayPort = await relay(t, { publicDomain: '' });
  const intruder = await agent(t, { secret: randomBytes(32), deviceName: 'Intruder', direct: false, relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: 'wrong-token-wrong-token' });
  await until(() => intruder.relay.status === 'error');
  assert.match(intruder.relay.message, /access token/);
  const member = await agent(t, { secret: randomBytes(32), deviceName: 'Member', direct: false, relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  await until(() => member.relay.status === 'connected');
  assert.equal(member.relay.publicTunnels, false);
  await assert.rejects(member.expose({ id: 'tunnel-3', host: '127.0.0.1', port: 1 }), /public domain/);
});

test('devices upgrade from the relay to a direct path once they learn each other’s addresses', async t => {
  const relayPort = await relay(t), secret = randomBytes(32), relayURL = `ws://127.0.0.1:${relayPort}`;
  const laptop = await agent(t, { secret, deviceName: 'Laptop', relayURL, relayToken: token });
  const desktop = await agent(t, { secret, deviceName: 'Desktop', relayURL, relayToken: token });
  await until(() => peerNamed(desktop, 'Laptop')?.path === 'direct' && peerNamed(laptop, 'Desktop')?.path === 'direct');
});

// The device with the lower id starts relayed sessions, so test both orders.
const byId = () => [createIdentity(), createIdentity()].sort((a, b) => openIdentity(a).deviceId < openIdentity(b).deviceId ? -1 : 1);
for (const [laptopRank, desktopRank] of [[0, 1], [1, 0]]) test(`a device that restarts reconnects through the relay (${laptopRank < desktopRank ? 'it' : 'its peer'} starts the session)`, async t => {
  const ranked = byId();
  const port = await devServer(t), relayPort = await relay(t), secret = randomBytes(32), relayURL = `ws://127.0.0.1:${relayPort}`;
  const options = { secret, direct: false, relayURL, relayToken: token };
  const laptop = await agent(t, { ...options, identity: ranked[laptopRank], deviceName: 'Laptop', services: [service(port)] });
  const first = await agent(t, { ...options, identity: ranked[desktopRank], deviceName: 'Desktop' });
  await until(() => peerNamed(first, 'Laptop')?.online && peerNamed(laptop, 'Desktop')?.online);
  await first.stop();
  await until(() => !peerNamed(laptop, 'Desktop').online);
  const again = await agent(t, { ...options, identity: ranked[desktopRank], deviceName: 'Desktop' });
  await until(() => peerNamed(again, 'Laptop')?.services[0]?.localPort && peerNamed(laptop, 'Desktop').online);
  assert.equal(JSON.parse((await get(peerNamed(again, 'Laptop').services[0].localPort)).body).hello, 'from the shared device');
});

test('devices on the same network find each other with signed UDP announcements', async t => {
  const secret = randomBytes(32), ports = [47000 + Math.floor(Math.random() * 1000), 48000 + Math.floor(Math.random() * 1000)];
  const options = index => ({ secret, lanDiscovery: true, discoveryPort: ports[index], discoveryTargets: [{ address: '127.0.0.1', port: ports[1 - index] }] });
  const laptop = await agent(t, { ...options(0), deviceName: 'Laptop' });
  const desktop = await agent(t, { ...options(1), deviceName: 'Desktop' });
  await until(() => peerNamed(desktop, 'Laptop')?.path === 'direct' && peerNamed(laptop, 'Desktop')?.path === 'direct');
});

// Hostile input: none of these may crash a device or the relay.
const raw = (port, text) => new Promise((resolve, reject) => { const socket = net.connect(port, '127.0.0.1', () => socket.write(text)); let data = ''; socket.on('data', part => { data += part; }); socket.on('close', () => resolve(data)); socket.on('error', reject); setTimeout(() => socket.destroy(), 1000); });

test('the relay survives request targets that are not valid URLs', async t => {
  const relayPort = await relay(t);
  assert.match(await raw(relayPort, 'GET http://a:b/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), /^HTTP\/1.1 400/);
  assert.match(await raw(relayPort, 'GET http://a:b/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'), /^HTTP\/1.1 400/);
  assert.equal((await get(relayPort)).status, 200);
});

test('a device survives a hostile relay and caps what it can make the device do', async t => {
  const server = http.createServer();
  server.on('upgrade', (request, socket, head) => {
    const ws = acceptWebSocket(request, socket, head);
    ws.send(JSON.stringify({ type: 'welcome', peers: [], publicTunnels: false }));
    for (const message of ['null', '"text"', '[]', '{"type":"joined","peer":null}']) ws.send(message);
    for (let index = 0; index < 500; index++) ws.send(JSON.stringify({ type: 'joined', peer: 'f'.repeat(28) + index.toString(16).padStart(4, '0') }));
    // Malformed frames arrive later: the device drops the connection, not the process.
    setTimeout(() => { ws.send(Buffer.from([1, ...randomBytes(16), 1, 2, 3])); ws.send(Buffer.from([9, 9])); ws.send(Buffer.from([2])); }, 300);
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = await listening(server);
  const mesh = await agent(t, { secret: randomBytes(32), direct: false, relayURL: `ws://127.0.0.1:${port}`, relayToken: token });
  await until(() => mesh.relayPeers.size === 64);
  await new Promise(resolve => setTimeout(resolve, 100));
  // This device starts sessions with every higher id, but only with 64 of them.
  assert.equal(mesh.relayPeers.size, 64); assert.equal(mesh.relayChannels.size, 64);
  await until(() => mesh.relay.status !== 'connected');
  // Catalog addresses that are not real IPv4 endpoints are ignored, never dialled.
  assert.doesNotThrow(() => { mesh.candidate('a'.repeat(32), '10.0.0.1:99999'); mesh.candidate('a'.repeat(32), '300.0.0.1:80'); });
  assert.equal(mesh.candidates.has('a'.repeat(32)), false);
});

test('fresh LAN announcements displace stale or replayed addresses', async t => {
  const mesh = await agent(t, { secret: randomBytes(32), direct: false });
  const peer = 'b'.repeat(32);
  for (let index = 1; index <= 20; index++) mesh.candidate(peer, `10.9.0.${index}:47820`);
  mesh.candidate(peer, '192.168.1.5:47820');
  const known = [...mesh.candidates.get(peer).keys()];
  assert.equal(known.length, 16); assert.equal(known.at(-1), '192.168.1.5:47820'); assert.equal(known.includes('10.9.0.1:47820'), false);
});

test('WebSocket peers cannot grow memory with empty fragments', async t => {
  const server = net.createServer(socket => {
    const { WebSocketConnection } = websocket;
    const ws = new WebSocketConnection(socket);
    ws.on('close', code => server.emit('closed', code));
  });
  t.after(() => server.close());
  const port = await listening(server);
  const closed = new Promise(resolve => server.once('closed', resolve));
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  const frame = opcode => Buffer.from([opcode, 0x80, 0, 0, 0, 0]);
  socket.write(Buffer.concat([frame(0x01), ...Array.from({ length: 1100 }, () => frame(0x00))]));
  assert.equal(await closed, 1009);
  socket.destroy();
});

test('public URL names stay with their mesh while its device reconnects', async t => {
  const port = await devServer(t), relayPort = await relay(t), relayURL = `ws://127.0.0.1:${relayPort}`, secret = randomBytes(32);
  const identity = createIdentity(), owner = await agent(t, { secret, identity, deviceName: 'Owner', direct: false, relayURL, relayToken: token });
  await until(() => owner.relay.status === 'connected');
  await owner.expose({ id: 'own', name: 'shop', host: '127.0.0.1', port });
  await owner.stop();
  const other = await agent(t, { secret: randomBytes(32), deviceName: 'Other mesh', direct: false, relayURL, relayToken: token });
  await until(() => other.relay.status === 'connected');
  await assert.rejects(other.expose({ id: 'steal', name: 'shop', host: '127.0.0.1', port }), /already in use/);
  const back = await agent(t, { secret, identity, deviceName: 'Owner', direct: false, relayURL, relayToken: token });
  await until(() => back.relay.status === 'connected');
  assert.equal(await back.expose({ id: 'own', name: 'shop', host: '127.0.0.1', port }), 'http://shop.tunnels.test');
});

test('device connections never route to a public URL, whatever the domain layout', async t => {
  const port = await devServer(t), relayPort = await relay(t, { publicDomain: 'example.test' }), secret = randomBytes(32);
  const first = await agent(t, { secret, deviceName: 'First', direct: false, relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  await until(() => first.relay.status === 'connected');
  await first.expose({ id: 'collide', name: 'relay', host: '127.0.0.1', port });
  // A second device reaches the relay at the host name the tunnel now owns.
  const second = await connectWebSocket(`ws://127.0.0.1:${relayPort}/_dropovpn/v1/agent`, { headers: { Host: 'relay.example.test', Authorization: `Bearer ${token}`, 'X-DropoVPN-Mesh': first.keys.id, 'X-DropoVPN-Device': deviceId() } });
  const welcome = await new Promise(resolve => second.once('message', resolve));
  assert.equal(JSON.parse(welcome).type, 'welcome'); second.close();
});

test('the relay limits connections per address and paces devices that exceed their budget', async t => {
  const relayPort = await relay(t, { maxPerAddress: 2, deviceRate: 64 * 1024, clientAddressHeader: 'fly-client-ip' });
  const connect = (address, mesh = 'c'.repeat(32), device = deviceId()) => connectWebSocket(`ws://127.0.0.1:${relayPort}/_dropovpn/v1/agent`, { headers: { Authorization: `Bearer ${token}`, 'X-DropoVPN-Mesh': mesh, 'X-DropoVPN-Device': device, 'Fly-Client-IP': address } });
  const sockets = [await connect('203.0.113.7'), await connect('203.0.113.7')];
  await assert.rejects(connect('203.0.113.7'), error => error.status === 429);
  sockets.push(await connect('198.51.100.9'));
  // Peer traffic above 64 KB/s is slowed down rather than discarded.
  const receiverId = deviceId(), receiver = await connect('198.51.100.10', 'd'.repeat(32), receiverId);
  let received = 0; receiver.on('message', (data, binary) => { if (binary) received += data.length; });
  const sender = await connect('198.51.100.11', 'd'.repeat(32));
  sockets.push(receiver, sender);
  const start = Date.now();
  for (let index = 0; index < 8; index++) sender.send(Buffer.concat([Buffer.from([1]), Buffer.from(receiverId, 'hex'), randomBytes(32 * 1024)]));
  await until(() => received >= 8 * (32 * 1024 + 17), 10000);
  // One second of burst plus at most one 64 KB read before the pause; the rest is paced.
  assert.ok(Date.now() - start >= 1800, `256 KB at 64 KB/s arrived in ${Date.now() - start} ms`);
  for (const ws of sockets) ws.close();
});

test('a device that drops briefly keeps its addresses, and new requests wait for it to come back', async t => {
  const port = await devServer(t), secret = randomBytes(32);
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop' });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  const local = peerNamed(desktop, 'Laptop').services[0].localPort;
  desktop.peers.get(laptop.deviceId).direct.mux.close(new Error('The network changed.'));
  await until(() => peerNamed(desktop, 'Laptop').reconnecting);
  assert.equal(peerNamed(desktop, 'Laptop').online, false);
  assert.equal(peerNamed(desktop, 'Laptop').services[0].localPort, local);
  const pending = get(local);
  await new Promise(resolve => setTimeout(resolve, 150));
  desktop.refresh();
  assert.equal(JSON.parse((await pending).body).hello, 'from the shared device');
  await until(() => peerNamed(desktop, 'Laptop').online);
  assert.equal(peerNamed(desktop, 'Laptop').reconnecting, false);
});

test('a device that stays away goes offline after the grace period', async t => {
  const port = await devServer(t), secret = randomBytes(32);
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop', grace: 300 });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  const local = peerNamed(desktop, 'Laptop').services[0].localPort;
  // The laptop vanishes without saying goodbye, as when its network drops.
  laptop.stopped = true; desktop.peers.get(laptop.deviceId).direct.mux.close(new Error('The network dropped.'));
  await until(() => peerNamed(desktop, 'Laptop').reconnecting);
  await until(() => !peerNamed(desktop, 'Laptop').reconnecting && !peerNamed(desktop, 'Laptop').online);
  await until(() => !peerNamed(desktop, 'Laptop').services[0].localPort);
  await assert.rejects(get(local));
});

test('waking up replaces connections that went quiet instead of waiting for keepalives', async t => {
  const secret = randomBytes(32), relayPort = await relay(t);
  const laptop = await agent(t, { secret, deviceName: 'Laptop', relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  const desktop = await agent(t, { secret, deviceName: 'Desktop', relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  await until(() => peerNamed(desktop, 'Laptop')?.path === 'direct' && desktop.relay.status === 'connected');
  const peer = desktop.peers.get(laptop.deviceId), session = peer.direct, socket = desktop.relaySocket;
  // As if the computer slept: nothing has arrived for a minute.
  session.mux.lastSeen = Date.now() - 60000; socket.lastReceived = Date.now() - 60000;
  desktop.refresh();
  assert.equal(session.mux.closed, true);
  await until(() => peer.direct && peer.direct !== session && desktop.relaySocket && desktop.relaySocket !== socket && desktop.relay.status === 'connected');
});

test('a device that leaves on purpose goes offline at once', async t => {
  const port = await devServer(t), secret = randomBytes(32);
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [service(port)] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop' });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  await laptop.stop();
  await until(() => !peerNamed(desktop, 'Laptop').online);
  assert.equal(peerNamed(desktop, 'Laptop').reconnecting, false);
});

const freePort = async () => { const server = net.createServer(), port = await listening(server); await new Promise(resolve => server.close(resolve)); return port; };
const freePortUdp = () => new Promise(resolve => { const socket = dgram.createSocket('udp4'); socket.bind(0, '127.0.0.1', () => { const { port } = socket.address(); socket.close(() => resolve(port)); }); });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function linked(t, options = {}, sharing) {
  sharing ??= service(await devServer(t));
  const secret = randomBytes(32);
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [sharing], ...options });
  const desktop = await agent(t, { secret, deviceName: 'Desktop', ...options });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  return { laptop, desktop, peer: desktop.peers.get(laptop.deviceId), local: peerNamed(desktop, 'Laptop').services[0].localPort };
}
// A path that can stop passing traffic while both ends still believe in it.
async function freezable(t, port) {
  const sockets = new Set(); let frozen = false;
  const server = net.createServer(client => {
    const upstream = net.connect(port, '127.0.0.1');
    for (const socket of [client, upstream]) { socket.on('error', () => {}); sockets.add(socket); }
    client.pipe(upstream); upstream.pipe(client);
    client.on('close', () => { if (!frozen) upstream.destroy(); }); upstream.on('close', () => { if (!frozen) client.destroy(); });
  });
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  const proxyPort = await listening(server);
  return { port: proxyPort, freeze() { frozen = true; for (const socket of sockets) { socket.unpipe(); socket.pause(); } } };
}

test('a session that has been up a while still gets the grace period when it drops', async t => {
  const { desktop, peer, local } = await linked(t);
  peer.lastOnline = Date.now() - 120000; // Nothing refreshes this while a session sits idle.
  peer.direct.mux.close(new Error('The network changed.'));
  await until(() => peerNamed(desktop, 'Laptop').reconnecting);
  assert.equal(peerNamed(desktop, 'Laptop').services[0].localPort, local);
});

test('a client that finishes sending still gets the whole reply', async t => {
  const app = net.createServer({ allowHalfOpen: true }, socket => { let got = ''; socket.on('error', () => {}); socket.on('data', part => { got += part; }); socket.on('end', () => socket.end(`answer to ${got}`)); });
  t.after(() => app.close());
  const { local } = await linked(t, {}, { ...service(await listening(app)), protocol: 'tcp' });
  const reply = await new Promise((resolve, reject) => {
    const client = net.connect(local, '127.0.0.1'); let got = '';
    client.on('data', part => { got += part; }); client.on('end', () => resolve(got)); client.on('error', reject);
    client.end('ping');
  });
  assert.equal(reply, 'answer to ping');
});

test('an app that finishes first can still read what the client sends', async t => {
  let received;
  const heard = new Promise(resolve => { received = resolve; });
  // Checking whether the port is free connects too, so only real data counts.
  const app = net.createServer({ allowHalfOpen: true }, socket => { socket.on('error', () => {}); socket.on('data', received); socket.on('end', () => socket.destroy()); socket.end('greeting'); });
  t.after(() => app.close());
  const { local } = await linked(t, {}, { ...service(await listening(app)), protocol: 'tcp' });
  const client = net.connect({ host: '127.0.0.1', port: local, allowHalfOpen: true }); client.on('error', () => {}); client.resume();
  client.on('end', () => client.end('late reply'));
  assert.equal(String(await heard), 'late reply');
});

test('a client that resets while its device reconnects does nothing worse than leave', async t => {
  const { laptop, desktop, peer, local } = await linked(t);
  laptop.stopped = true;
  desktop.lastDial.set(`127.0.0.1:${laptop.listenPort}`, Date.now() + 1e9);
  peer.direct.mux.close(new Error('The network changed.'));
  await until(() => peerNamed(desktop, 'Laptop').reconnecting);
  const client = net.connect(local, '127.0.0.1'); client.on('error', () => {});
  await new Promise(resolve => client.once('connect', resolve));
  await until(() => peer.waiters.length === 1);
  client.resetAndDestroy();
  await until(() => peer.waiters.length === 0);
  laptop.stopped = false;
});

test('two devices sharing the same empty port never forward into each other', async t => {
  const port = await freePort(), secret = randomBytes(32), shared = id => ({ ...service(port), id });
  const left = await agent(t, { secret, deviceName: 'Left', services: [shared('a1b2c3d4e5f60718')] });
  const right = await agent(t, { secret, deviceName: 'Right', services: [shared('b1b2c3d4e5f60718')] });
  right.candidate(left.deviceId, `127.0.0.1:${left.listenPort}`);
  await until(() => peerNamed(right, 'Left')?.services[0]?.localPort && peerNamed(left, 'Right')?.services[0]?.localPort);
  assert.notEqual(peerNamed(right, 'Left').services[0].localPort, port);
  assert.notEqual(peerNamed(left, 'Right').services[0].localPort, port);
  assert.equal((await get(peerNamed(right, 'Left').services[0].localPort)).status, 502);
  await until(() => right.peers.get(left.deviceId).direct.mux.streams.size === 0);
});

test('a device refuses to serve a port that is its own forward', async t => {
  const { laptop, desktop, peer } = await linked(t);
  laptop.forwardPorts = () => [laptop.services[0].port];
  const stream = peer.direct.mux.open({ service: laptop.services[0].id });
  const failure = new Promise(resolve => { stream.on('error', resolve); stream.on('close', resolve); });
  stream.on('data', () => assert.fail('A looped port must not answer.'));
  await failure;
  assert.equal(desktop.peers.get(laptop.deviceId).direct, peer.direct);
});

test('links keep their port across reconnects and restarts', async t => {
  // Nothing runs on the shared port here, so only the remembered port can win over it.
  const secret = randomBytes(32), sharing = service(await freePort());
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [sharing] });
  const kept = await freePort(), key = `${laptop.deviceId}/${sharing.id}`, remembered = [];
  const desktop = new MeshAgent({ deviceName: 'Desktop', secret, port: 0, lanDiscovery: false, advertise: ['127.0.0.1'], assigned: { [key]: kept } });
  desktop.on('assigned', map => remembered.push(map));
  await desktop.start(); t.after(() => desktop.stop());
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  assert.equal(peerNamed(desktop, 'Laptop').services[0].localPort, kept);
  assert.deepEqual(remembered, []); // Nothing new to save.

  const fresh = await agent(t, { secret, deviceName: 'Fresh' });
  fresh.on('assigned', map => remembered.push(map));
  fresh.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => remembered.length);
  assert.deepEqual(Object.keys(remembered[0]), [key]);
});

test('a remembered port this device now shares itself is given up', async t => {
  const port = await devServer(t), secret = randomBytes(32), sharing = service(port), taken = await freePort();
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [sharing] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop', services: [{ ...service(taken), id: 'b1b2c3d4e5f60718' }], assigned: { [`${laptop.deviceId}/${sharing.id}`]: taken } });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  assert.notEqual(peerNamed(desktop, 'Laptop').services[0].localPort, taken);
});

test('a port another device’s links remember isn’t given away while it’s offline', async t => {
  const port = await new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
  const secret = randomBytes(32), away = deviceId(), gone = deviceId();
  const target = await new Promise(resolve => { const server = http.createServer((_request, response) => response.end('ok')); t.after(() => { server.closeAllConnections(); server.close(); }); server.listen(0, '127.0.0.1', () => resolve(server)); });
  const laptop = await agent(t, { secret, deviceName: 'Laptop', services: [{ ...service(target.address().port), port }] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop', known: [{ id: away, name: 'Away', lastSeen: new Date().toISOString() }], assigned: { [`${away}/a1b2c3d4e5f60718`]: port } });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  assert.notEqual(peerNamed(desktop, 'Laptop').services[0].localPort, port);
  // A device that's been forgotten doesn't hold on to its port forever.
  const later = await agent(t, { secret, deviceName: 'Later', assigned: { [`${gone}/a1b2c3d4e5f60718`]: port } });
  later.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(later, 'Laptop')?.services[0]?.localPort);
  assert.equal(peerNamed(later, 'Laptop').services[0].localPort, port);
});

test('sharing a port again keeps its link, whatever id the share has now', async t => {
  const port = await new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
  const secret = randomBytes(32), laptop = await agent(t, { secret, deviceName: 'Laptop', services: [{ ...service(1), port }] });
  const desktop = await agent(t, { secret, deviceName: 'Desktop', known: [{ id: laptop.deviceId, name: 'Laptop', lastSeen: new Date().toISOString() }], assigned: { [`${laptop.deviceId}/b1b2c3d4e5f60718`]: port } });
  desktop.candidate(laptop.deviceId, `127.0.0.1:${laptop.listenPort}`);
  await until(() => peerNamed(desktop, 'Laptop')?.services[0]?.localPort);
  assert.equal(peerNamed(desktop, 'Laptop').services[0].localPort, port);
});

test('past the limit, ports remembered for the devices known longest are the last to go', async t => {
  const mesh = await agent(t, { secret: randomBytes(32) }), devices = Array.from({ length: 12 }, () => deviceId());
  for (const id of devices) mesh.peer(id).known = true;
  for (const [index, id] of devices.entries()) for (let item = 0; item < MAX_SERVICES; item++) mesh.remember(`${id}/${item}`, 2000 + index * 100 + item);
  assert.equal(mesh.assigned.size, 256);
  assert.ok(devices.slice(0, 8).every(id => mesh.assigned.has(`${id}/0`)));
  assert.equal(mesh.assigned.has(`${devices[11]}/${MAX_SERVICES - 1}`), false);
});

test('a full mesh on a relay makes room for a device that proves its id', async t => {
  const secret = randomBytes(32), url = `ws://127.0.0.1:${await relay(t, { maxDevices: 2 })}`, mesh = meshKeys(secret).id;
  const open = (device, proof) => connectWebSocket(`${url}/_dropovpn/v1/agent`, { headers: { Authorization: `Bearer ${token}`, 'X-DropoVPN-Mesh': mesh, 'X-DropoVPN-Device': device, ...(proof ? { 'X-DropoVPN-Proof': proof } : {}) } });
  const [first, second] = [await open(deviceId()), await open(deviceId())], closed = new Promise(resolve => first.once('close', resolve));
  await assert.rejects(open(deviceId()), error => error.status === 429);
  const proving = await agent(t, { secret, deviceName: 'Proving', relayURL: url, relayToken: token, direct: false });
  await until(() => proving.snapshot().relay.status === 'connected');
  assert.equal(await closed, 4429);
  const also = await agent(t, { secret, deviceName: 'Also', relayURL: url, relayToken: token, direct: false });
  await until(() => also.snapshot().relay.status === 'connected');
  // Once everyone there has proved who they are, a full mesh is simply full.
  const late = await agent(t, { secret, deviceName: 'Late', relayURL: url, relayToken: token, direct: false });
  await until(() => late.snapshot().relay.message === 'The relay is full right now.');
  second.close();
});

test('a device that proves its id can’t be pushed off the relay by one that doesn’t', async t => {
  const secret = randomBytes(32), url = `ws://127.0.0.1:${await relay(t)}`, holder = await agent(t, { secret, deviceName: 'Holder', relayURL: url, relayToken: token, direct: false });
  await until(() => holder.snapshot().relay.status === 'connected');
  const open = (device, proof, mesh = holder.keys.id) => connectWebSocket(`${url}/_dropovpn/v1/agent`, { headers: { Authorization: `Bearer ${token}`, 'X-DropoVPN-Mesh': mesh, 'X-DropoVPN-Device': device, ...(proof ? { 'X-DropoVPN-Proof': proof } : {}) } });
  await assert.rejects(open(holder.deviceId), error => error.status === 409);
  await assert.rejects(open(holder.deviceId, Buffer.alloc(96, 7).toString('base64')), error => error.status === 409);
  // A proof is good for one device in one mesh.
  const other = openIdentity(randomBytes(32));
  await assert.rejects(open(holder.deviceId, relayProof(other, holder.keys.id)), error => error.status === 409);
  await assert.rejects(open(holder.deviceId, relayProof(holder.identity, 'a'.repeat(32))), error => error.status === 409);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(holder.snapshot().relay.status, 'connected');
  // The device itself can always come back, as a restart does.
  (await open(holder.deviceId, relayProof(holder.identity, holder.keys.id))).close();
  // Apps from before proofs still connect, and can still replace themselves.
  const first = await open(deviceId()), id = deviceId(), old = await open(id), again = await open(id);
  first.close(); old.close(); again.close();
});

test('remembered ports stay bounded', () => {
  const mesh = new MeshAgent({ deviceName: 'Device', secret: randomBytes(32), port: 0, lanDiscovery: false });
  for (let index = 0; index < 300; index++) mesh.remember(`device${index}/a`, 2000 + index);
  assert.equal(mesh.assigned.size, 256);
  assert.equal(mesh.assigned.has('device0/a'), false);
  assert.equal(mesh.assigned.get('device299/a'), 2299);
});

test('one device’s shared ports can’t push out what another device’s links remember', () => {
  const mesh = new MeshAgent({ deviceName: 'Device', secret: randomBytes(32), port: 0, lanDiscovery: false });
  mesh.remember('quiet/a', 3000);
  for (let index = 0; index < 500; index++) mesh.remember(`noisy/${index}`, 4000 + index);
  assert.equal(mesh.assigned.get('quiet/a'), 3000);
  assert.equal([...mesh.assigned.keys()].filter(key => key.startsWith('noisy/')).length, MAX_SERVICES);
});

test('moving to another network drops the direct session it left behind', async t => {
  const network = address => () => ({ en0: [{ family: 'IPv4', address, netmask: '255.255.255.0', internal: false }] });
  const { desktop, peer } = await linked(t, { interfaces: network('192.168.1.5') });
  const session = peer.direct;
  session.localAddress = '192.168.1.5';
  desktop.interfaces = network('192.168.1.5'); desktop.advertise = ['192.168.1.5']; desktop.maintain(); desktop.maintain();
  assert.equal(peer.direct, session); // Still here, nothing moved.
  desktop.advertise = ['192.168.77.5']; desktop.maintain();
  assert.equal(peer.direct, session); // This address list is new, but the session's address remains.
  desktop.interfaces = network('192.168.77.5'); desktop.advertise = ['192.168.77.6']; desktop.maintain();
  assert.notEqual(peer.direct, session);
});

test('a session on an IPv6 address survives the IPv4 address list changing', async t => {
  const { desktop, peer } = await linked(t);
  const session = peer.direct;
  session.localAddress = 'fe80::1';
  desktop.advertise = ['127.0.0.9']; desktop.maintain();
  assert.equal(peer.direct, session);
});

test('a quiet direct path gives way to a working relay', async t => {
  const relayPort = await relay(t);
  const { peer, local } = await linked(t, { relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  await until(() => peer.direct && peer.relay);
  const direct = t.mock.method(peer.direct.mux, 'open'), relayed = t.mock.method(peer.relay.mux, 'open');
  assert.equal((await get(local)).status, 200);
  assert.deepEqual([direct.mock.callCount(), relayed.mock.callCount()], [1, 0]);
  peer.direct.mux.lastSeen = Date.now() - 60000;
  assert.equal((await get(local)).status, 200);
  assert.deepEqual([direct.mock.callCount(), relayed.mock.callCount()], [1, 1]);
});

test('a device replaces a dead session when the other side dials again', async t => {
  const port = await devServer(t), secret = randomBytes(32), ranked = byId();
  const low = await agent(t, { secret, identity: ranked[0], deviceName: 'Low', services: [service(port)] });
  const high = await agent(t, { secret, identity: ranked[1], deviceName: 'High', advertise: [] });
  const path = await freezable(t, high.listenPort);
  low.candidate(high.deviceId, `127.0.0.1:${path.port}`);
  await until(() => peerNamed(high, 'Low')?.services[0]?.localPort && peerNamed(low, 'High'));
  const dead = low.peers.get(high.deviceId).direct;
  assert.equal(dead.initiatorId, low.deviceId);
  dead.since -= 60000; // Sessions are nearly always older than a simultaneous dial.
  path.freeze();
  high.peers.get(low.deviceId).direct.mux.lastSeen = Date.now() - 60000;
  high.refresh();
  await until(() => high.peers.get(low.deviceId).direct);
  assert.notEqual(low.peers.get(high.deviceId).direct, dead);
  assert.equal((await get(peerNamed(high, 'Low').services[0].localPort)).status, 200);
});

test('simultaneous dials still settle on the session the lower id started', async t => {
  const port = await devServer(t), secret = randomBytes(32), ranked = byId();
  const low = await agent(t, { secret, identity: ranked[0], deviceName: 'Low', services: [service(port)] });
  const high = await agent(t, { secret, identity: ranked[1], deviceName: 'High', advertise: [] });
  const path = await freezable(t, high.listenPort);
  low.candidate(high.deviceId, `127.0.0.1:${path.port}`);
  await until(() => peerNamed(high, 'Low')?.services[0]?.localPort && peerNamed(low, 'High'));
  const first = low.peers.get(high.deviceId).direct;
  let refused = 0; const attach = low.attach.bind(low);
  low.attach = (kind, channel, initiatorId) => { channel.once('close', reason => { if (reason === 'Duplicate session.') refused++; }); return attach(kind, channel, initiatorId); };
  path.freeze();
  high.peers.get(low.deviceId).direct.mux.lastSeen = Date.now() - 60000;
  high.refresh();
  await until(() => refused === 1);
  assert.equal(low.peers.get(high.deviceId).direct, first);
});

// A relay address whose first connection stalls, as on a dead network before sleep.
async function stalled(t, relayPort, release) {
  let connections = 0;
  const pipe = client => {
    const upstream = net.connect(relayPort, '127.0.0.1'); upstream.on('error', () => {});
    client.pipe(upstream); upstream.pipe(client);
    client.on('close', () => upstream.destroy()); upstream.on('close', () => client.destroy());
  };
  const held = [];
  const gate = net.createServer(client => {
    client.on('error', () => {});
    if (++connections === 1) { held.push(client); return; }
    pipe(client);
  });
  t.after(() => { for (const client of held) client.destroy(); gate.close(); });
  return { port: await listening(gate), release: () => release(held[0], pipe) };
}

test('a stalled relay attempt that fails late can’t report over a working one', async t => {
  const relayPort = await relay(t), gate = await stalled(t, relayPort, client => client.destroy());
  const laptop = await agent(t, { secret: randomBytes(32), deviceName: 'Laptop', direct: false, relayURL: `ws://127.0.0.1:${gate.port}`, relayToken: token });
  await wait(100);
  laptop.refresh();
  await until(() => laptop.relay.status === 'connected');
  const socket = laptop.relaySocket;
  gate.release();
  await wait(100);
  assert.equal(laptop.relay.status, 'connected');
  assert.equal(laptop.relaySocket, socket);
});

test('a stalled relay attempt that succeeds late leaves one working connection', async t => {
  const relayPort = await relay(t), gate = await stalled(t, relayPort, (client, pipe) => pipe(client));
  const laptop = await agent(t, { secret: randomBytes(32), deviceName: 'Laptop', direct: false, relayURL: `ws://127.0.0.1:${gate.port}`, relayToken: token });
  await wait(100);
  laptop.refresh();
  await until(() => laptop.relay.status === 'connected');
  const mux = laptop.relayMux;
  gate.release();
  await wait(200);
  assert.equal(mux.closed, true); // Left open, its streams would never be cleaned up.
  // The relay keeps a device's newest connection, so this one may need a moment.
  await until(() => laptop.relay.status === 'connected' && laptop.relaySocket && !laptop.relaySocket.closed);
  await wait(200);
  assert.equal(laptop.relay.status, 'connected');
  assert.equal(laptop.relaySocket.closed, false);
});

test('devices still on the relay try their direct addresses again now and then', async t => {
  const mesh = await agent(t, { secret: randomBytes(32) }), id = deviceId(), peer = mesh.peer(id);
  peer.relay = { mux: { lastSeen: Date.now(), close() {}, message() {} } }; peer.addresses = ['127.0.0.1:9'];
  const candidate = t.mock.method(mesh, 'candidate', () => {});
  mesh.relearned = 0;
  mesh.maintain();
  assert.deepEqual(candidate.mock.calls.map(call => call.arguments), [[id, '127.0.0.1:9']]);
  mesh.maintain();
  assert.equal(candidate.mock.callCount(), 1);
});

test('local discovery that fails stops announcing and comes back after a network change', async t => {
  const mesh = await agent(t, { secret: randomBytes(32), lanDiscovery: true, discoveryPort: await freePortUdp(), discoveryTargets: [] });
  await until(() => mesh.announceTimer);
  mesh.udp.emit('error', new Error('The network went away.'));
  assert.equal(mesh.udp, null);
  await wait(20); // A send on the closed socket would be an uncaught error.
  mesh.refresh();
  assert.ok(mesh.udp);
});

test('stopping a public URL disconnects whoever is using it', async t => {
  const app = http.createServer((_request, response) => response.write('still going'));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const port = await listening(app), relayPort = await relay(t);
  const laptop = await agent(t, { secret: randomBytes(32), deviceName: 'Laptop', direct: false, relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  await until(() => laptop.relay.publicTunnels);
  await laptop.expose({ id: 'tunnel-1', name: 'demo', host: '127.0.0.1', port });
  const closed = new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: relayPort, agent: false, headers: { host: 'demo.tunnels.test' } }, response => {
      response.once('data', () => laptop.unexpose('tunnel-1'));
      response.on('close', resolve); response.on('error', () => {});
    }).on('error', reject);
  });
  await closed;
  assert.equal([...laptop.relayMux.streams.values()].filter(stream => stream.meta?.tunnel).length, 0);
});

test('one device can’t use the same public name twice', async t => {
  const port = await devServer(t), relayPort = await relay(t);
  const laptop = await agent(t, { secret: randomBytes(32), deviceName: 'Laptop', direct: false, relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  await until(() => laptop.relay.publicTunnels);
  await laptop.expose({ id: 'tunnel-1', name: 'shop', host: '127.0.0.1', port });
  await assert.rejects(laptop.expose({ id: 'tunnel-2', name: 'shop', host: '127.0.0.1', port }), /already in use/);
  assert.equal((await get(relayPort, { headers: { host: 'shop.tunnels.test' } })).status, 200);
});

test('an invalid reply from a shared app is that visitor’s 502, not the relay’s crash', async t => {
  const replies = {
    '/reason': 'HTTP/1.1 200 O\x01K\r\nContent-Length: 0\r\n\r\n',
    '/status': 'HTTP/1.1 42 Early\r\nContent-Length: 0\r\n\r\n',
    '/fine': 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'
  };
  const app = net.createServer(socket => { socket.on('error', () => {}); socket.once('data', data => { socket.end(replies[String(data).split(' ')[1]]); }); });
  t.after(() => app.close());
  const port = await listening(app), relayPort = await relay(t);
  const laptop = await agent(t, { secret: randomBytes(32), deviceName: 'Laptop', direct: false, relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  await until(() => laptop.relay.publicTunnels);
  await laptop.expose({ id: 'tunnel-1', name: 'demo', host: '127.0.0.1', port });
  const headers = { host: 'demo.tunnels.test' };
  assert.equal((await get(relayPort, { headers, path: '/reason' })).status, 502);
  assert.equal((await get(relayPort, { headers, path: '/status' })).status, 502);
  assert.equal((await get(relayPort, { headers, path: '/fine' })).status, 200);
});

test('a reply cut off halfway reaches the visitor as a failure, not a hang', async t => {
  const app = net.createServer(socket => { socket.on('error', () => {}); socket.once('data', () => { socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial'); setTimeout(() => socket.destroy(), 30); }); });
  t.after(() => app.close());
  const port = await listening(app), relayPort = await relay(t);
  const laptop = await agent(t, { secret: randomBytes(32), deviceName: 'Laptop', direct: false, relayURL: `ws://127.0.0.1:${relayPort}`, relayToken: token });
  await until(() => laptop.relay.publicTunnels);
  await laptop.expose({ id: 'tunnel-1', name: 'demo', host: '127.0.0.1', port });
  const ended = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: relayPort, agent: false, headers: { host: 'demo.tunnels.test' } }, response => {
      response.resume(); response.on('end', () => resolve(false)); response.on('close', () => resolve(response.complete));
    }).on('error', reject);
  });
  assert.equal(ended, false);
});
