import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { WebSocketConnection, acceptWebSocket, connectWebSocket } from '../electron/websocket.mjs';
import { Mux } from '../electron/mux.mjs';
import { OUTDATED, SecureChannel, createIdentity, createInvite, discoveryPacket, meshKeys, openIdentity, parseInvite, readDiscovery } from '../electron/meshcrypto.mjs';

const sha = buffer => createHash('sha256').update(buffer).digest('hex');
async function until(predicate, ms = 3000) { const start = Date.now(); while (!predicate()) { if (Date.now() - start > ms) throw new Error('Timed out waiting for condition'); await new Promise(resolve => setTimeout(resolve, 5)); } }
const collect = stream => new Promise((resolve, reject) => { const parts = []; stream.on('data', part => parts.push(part)); stream.on('end', () => resolve(Buffer.concat(parts))); stream.on('error', reject); });

function echoServer(t) {
  const server = http.createServer((_request, response) => response.end('plain http'));
  server.on('upgrade', (request, socket, head) => {
    const ws = acceptWebSocket(request, socket, head);
    ws?.on('message', (data, binary) => ws.send(binary ? data : 'echo:' + data));
  });
  t.after(() => server.close());
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('WebSocket server interoperates with the Node.js WebSocket client', async t => {
  const port = await echoServer(t);
  const client = new WebSocket(`ws://127.0.0.1:${port}/`); client.binaryType = 'arraybuffer';
  t.after(() => client.close()); // An open connection would keep this file running after a failure.
  const messages = [];
  client.onmessage = event => messages.push(event.data);
  await new Promise((resolve, reject) => { client.onopen = resolve; client.onerror = reject; });
  const large = randomBytes(300 * 1024);
  client.send('hello'); client.send(large);
  await until(() => messages.length === 2, 10000);
  assert.equal(messages[0], 'echo:hello');
  assert.equal(sha(Buffer.from(messages[1])), sha(large));
  client.close();
});

test('WebSocket messages survive being cut at any point on the way in', async () => {
  const frame = (payload, masked) => {
    const size = payload.length, length = size < 126 ? [size] : size < 65536 ? [126, size >> 8, size & 255] : [127, 0, 0, 0, 0, size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255];
    const key = masked ? randomBytes(4) : Buffer.alloc(0), body = Buffer.from(payload);
    if (masked) for (let index = 0; index < size; index++) body[index] ^= key[index & 3];
    return Buffer.concat([Buffer.from([0x82, (masked ? 0x80 : 0) | length[0], ...length.slice(1)]), key, body]);
  };
  const socket = () => Object.assign(new EventEmitter(), { write: () => true, destroy() {}, end() {}, writableLength: 0 });
  const received = (client, stream, cuts, head = Buffer.alloc(0)) => {
    const wire = socket(), ws = new WebSocketConnection(wire, { client, head }), messages = [];
    ws.on('message', data => messages.push(data)); clearInterval(ws.timer);
    let from = 0; for (const cut of [...cuts, stream.length]) { wire.emit('data', stream.subarray(from, cut)); from = cut; }
    return messages;
  };
  for (const client of [false, true]) for (const size of [0, 1, 125, 126, 300, 65535, 65536, 70000]) {
    const first = randomBytes(size), second = randomBytes(7), stream = Buffer.concat([frame(first, !client), frame(second, !client)]);
    const edges = [...Array(Math.min(stream.length, 32)).keys(), ...Array.from({ length: 32 }, (_, index) => stream.length - index - 1)].filter(cut => cut > 0);
    for (const cut of size < 400 ? [...Array(stream.length).keys()] : edges) {
      const messages = received(client, stream, [cut]);
      assert.equal(messages.length, 2, `${size} bytes cut at ${cut}`);
      assert.ok(messages[0].equals(first) && messages[1].equals(second), `${size} bytes cut at ${cut}`);
    }
    // One byte at a time, the worst a slow network can do.
    if (size < 400) assert.equal(received(client, stream, [...Array(stream.length).keys()]).length, 2);
  }
  // Bytes that came in with the handshake are followed by the rest, in order.
  const payload = randomBytes(40), stream = frame(payload, true), wire = socket(), ws = new WebSocketConnection(wire, { head: stream.subarray(0, 7) }), messages = [];
  ws.on('message', data => messages.push(data)); clearInterval(ws.timer);
  wire.emit('data', stream.subarray(7));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 1); assert.ok(messages[0].equals(payload));
});

test('WebSocket client reassembles fragments, answers pings, and enforces message limits', async t => {
  const port = await echoServer(t);
  const ws = await connectWebSocket(`ws://127.0.0.1:${port}/`);
  const got = []; ws.on('message', data => got.push(data));
  ws.send('first'); ws.send(Buffer.from([1, 2, 3]));
  await until(() => got.length === 2);
  assert.equal(got[0], 'echo:first'); assert.deepEqual([...got[1]], [1, 2, 3]);
  ws.close(); await until(() => ws.closed);

  // Raw server frames: a fragmented text message with a ping between the fragments.
  const raw = http.createServer();
  raw.on('upgrade', (request, socket, head) => {
    acceptWebSocket(request, socket, head);
    socket.write(Buffer.from([0x01, 0x03, ...Buffer.from('abc'), 0x89, 0x00, 0x80, 0x03, ...Buffer.from('def')]));
  });
  t.after(() => raw.close());
  await new Promise(resolve => raw.listen(0, '127.0.0.1', resolve));
  const client = await connectWebSocket(`ws://127.0.0.1:${raw.address().port}/`, { maxMessage: 16 });
  const fragments = []; client.on('message', data => fragments.push(data));
  await until(() => fragments.length === 1);
  assert.equal(fragments[0], 'abcdef');
  const closed = new Promise(resolve => client.on('close', code => resolve(code)));
  client.socket.emit('data', Buffer.from([0x82, 0x20, ...randomBytes(32)]));
  assert.equal(await closed, 1009);
});

function pair({ delay = true } = {}) {
  const deliver = (target, frame) => delay ? setImmediate(() => target.receive(frame)) : target.receive(frame);
  const left = new Mux({ send: frame => deliver(right, frame), initiator: true, keepalive: 0 });
  const right = new Mux({ send: frame => deliver(left, frame), initiator: false, keepalive: 0 });
  return { left, right };
}

test('multiplexed streams carry large transfers in both directions intact', async () => {
  const { left, right } = pair();
  const up = randomBytes(3 * 1024 * 1024 + 17), down = randomBytes(2 * 1024 * 1024 + 5);
  const accepted = new Promise(resolve => right.once('stream', (stream, meta) => resolve({ stream, meta })));
  const client = left.open({ service: 'web' });
  const { stream: server, meta } = await accepted;
  assert.deepEqual(meta, { service: 'web' });
  const [fromClient, fromServer] = [collect(server), collect(client)];
  client.end(up); server.end(down);
  assert.equal(sha(await fromClient), sha(up));
  assert.equal(sha(await fromServer), sha(down));
  await until(() => left.streams.size === 0 && right.streams.size === 0);
  left.close(); right.close();
});

test('flow control stops a sender when the receiver is not reading', async () => {
  const { left, right } = pair();
  let receiver; right.on('stream', stream => { receiver = stream; stream.pause(); });
  const sender = left.open({}); let written = 0;
  const payload = randomBytes(4 * 1024 * 1024);
  sender.write(payload, () => { written = payload.length; });
  await until(() => receiver && receiver.readableLength > 0);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(receiver.readableLength <= 256 * 1024, `receiver buffered ${receiver.readableLength} bytes`);
  assert.equal(written, 0);
  const received = collect(receiver); sender.end(); receiver.resume();
  assert.equal((await received).length, payload.length);
  assert.equal(written, payload.length);
  left.close(); right.close();
});

test('a reset or closed connection tears down streams on both sides', async () => {
  const { left, right } = pair();
  let remote; right.on('stream', stream => { remote = stream; });
  const local = left.open({});
  await until(() => remote);
  const error = new Promise(resolve => remote.on('error', resolve));
  local.destroy(new Error('Target refused the connection'));
  assert.match((await error).message, /refused/);
  const second = left.open({}); let other; right.once('stream', stream => { other = stream; });
  await until(() => other);
  const closed = new Promise(resolve => second.on('close', resolve));
  right.close(new Error('Peer stopped'));
  left.close(new Error('Peer stopped'));
  await closed;
  assert.equal(second.destroyed, true); assert.equal(other.destroyed, true);
  assert.throws(() => left.open({}), /closed/);
});

test('mux refuses streams from the wrong side and survives malformed frames', async () => {
  const sent = [];
  const mux = new Mux({ send: frame => sent.push(frame), initiator: true, keepalive: 0 });
  let opened = 0; mux.on('stream', () => opened++);
  const odd = Buffer.concat([Buffer.from([1, 0, 0, 0, 3]), Buffer.from('{}')]);
  mux.receive(odd);
  assert.equal(opened, 0); assert.equal(sent.at(-1)[0], 5);
  const even = Buffer.concat([Buffer.from([1, 0, 0, 0, 4]), Buffer.from('not json')]);
  mux.receive(even); assert.equal(opened, 0);
  mux.receive(Buffer.from([2, 0, 0]));
  assert.equal(mux.closed, true);
});

test('invites round-trip and reject tampering', () => {
  const secret = randomBytes(32);
  const invite = createInvite({ secret, relayURL: 'wss://relay.example.com/', relayToken: 'a-long-relay-access-token' });
  const parsed = parseInvite(invite);
  assert.equal(parsed.secret.equals(secret), true);
  assert.equal(parsed.relayURL, 'wss://relay.example.com/'); assert.equal(parsed.relayToken, 'a-long-relay-access-token');
  assert.deepEqual(parseInvite(createInvite({ secret })).relayURL, '');
  assert.throws(() => parseInvite(invite.slice(0, -4)), /not valid/);
  assert.throws(() => parseInvite('dropo1.' + Buffer.from(JSON.stringify({ k: secret.toString('base64url'), r: 'https://relay.example.com' })).toString('base64url')), /relay address/);
  assert.throws(() => parseInvite('hello'), /not valid/);
});

const device = () => openIdentity(createIdentity());
function handshake(initiatorKeys, responderKeys, identities = [device(), device()]) {
  const ids = identities.map(identity => identity.deviceId);
  const wire = [];
  let a, b;
  a = new SecureChannel({ keys: initiatorKeys, identity: identities[0], initiator: true, send: message => { wire.push(Buffer.from(message)); setImmediate(() => b.receive(message)); } });
  b = new SecureChannel({ keys: responderKeys, identity: identities[1], initiator: false, send: message => setImmediate(() => a.receive(message)) });
  return { a, b, ids, wire, identities };
}

test('secure channels authenticate the mesh, encrypt records, and reject replays', async () => {
  const keys = meshKeys(randomBytes(32));
  const { a, b, ids, wire, identities } = handshake(keys, keys);
  const records = [];
  let opened = 0; a.on('open', () => { opened++; a.write(Buffer.from('catalog from initiator')); }); b.on('open', () => opened++);
  b.on('record', record => records.push(record.toString()));
  a.start();
  // The initiator writes from its open handler, and the wire delivers one tick later,
  // so the record can still be in flight when both sides have opened.
  await until(() => opened === 2 && records.length > 0);
  assert.equal(a.peerId, ids[1]); assert.equal(b.peerId, ids[0]);
  assert.deepEqual(records, ['catalog from initiator']);
  assert.equal(wire.some(message => message.includes(Buffer.from('catalog from initiator'))), false);
  assert.equal(wire.some(message => message.includes(identities[0].publicKey)), false);

  // A replayed first message gets a response but never opens a session.
  const sent = [], replay = new SecureChannel({ keys, identity: device(), initiator: false, send: message => sent.push(message), timeout: 50 });
  let replayOpened = false; replay.on('open', () => { replayOpened = true; });
  replay.receive(wire[0]); replay.receive(wire[1]);
  await until(() => replay.closed);
  assert.equal(replayOpened, false); assert.equal(sent.length, 1);

  // Tampering with a record closes the channel.
  const closed = new Promise(resolve => b.on('close', resolve));
  const record = wire.at(-1); record[5] ^= 1; b.receive(record);
  assert.match(await closed, /authentication/);
});

test('a mesh member can’t pass as another device', async () => {
  const keys = meshKeys(randomBytes(32)), victim = device(), member = device();
  const claimed = { ...member, deviceId: victim.deviceId }, borrowed = { ...claimed, publicKey: victim.publicKey };
  for (const forged of [claimed, borrowed]) for (const initiator of [true, false]) {
    const { a, b } = handshake(keys, keys, initiator ? [forged, device()] : [device(), forged]), honest = initiator ? b : a;
    let opened = false, reason; honest.on('open', () => { opened = true; }); honest.on('close', message => { reason = message; });
    a.start();
    await until(() => honest.closed);
    assert.match(reason, /could not prove/); assert.equal(opened, false);
    a.close(); b.close();
  }
});

test('a real proof from one session doesn’t work in another', async () => {
  // A member accepts a connection from one device, then replays that device's proof to a third.
  const keys = meshKeys(randomBytes(32)), honest = device(), member = device(), target = device();
  let proof, listener, forged, attacked;
  const dialer = new SecureChannel({ keys, identity: honest, initiator: true, send: message => setImmediate(() => listener.receive(message)) });
  listener = new SecureChannel({ keys, identity: member, initiator: false, send: message => setImmediate(() => dialer.receive(message)) });
  listener.admit = plain => { proof = Buffer.from(plain); };
  dialer.start();
  await until(() => proof);
  forged = new SecureChannel({ keys, identity: { ...member, deviceId: honest.deviceId }, initiator: true, send: message => setImmediate(() => attacked.receive(message)) });
  forged.proof = () => proof;
  attacked = new SecureChannel({ keys, identity: target, initiator: false, send: message => setImmediate(() => forged.receive(message)) });
  let reason; attacked.on('close', message => { reason = message; });
  forged.start();
  await until(() => attacked.closed);
  assert.match(reason, /could not prove/);
  for (const channel of [dialer, listener, forged]) channel.close();
});

test('a device on the old handshake is told apart from a stranger', async () => {
  const keys = meshKeys(randomBytes(32)), hello = Buffer.concat([Buffer.from([1, 1]), randomBytes(64)]);
  const reason = mac => new Promise(resolve => { const channel = new SecureChannel({ keys, identity: device(), initiator: false, send: () => {} }); channel.on('close', resolve); channel.receive(Buffer.concat([hello, mac])); });
  assert.equal(await reason(createHmac('sha256', keys.auth).update(hello).digest()), OUTDATED);
  assert.match(await reason(randomBytes(32)), /not part of your mesh/);
});

test('devices with a different mesh key cannot complete a handshake', async () => {
  const { a, b } = handshake(meshKeys(randomBytes(32)), meshKeys(randomBytes(32)));
  const reasons = []; a.on('close', reason => reasons.push(reason)); b.on('close', reason => reasons.push(reason));
  let opened = false; a.on('open', () => { opened = true; }); b.on('open', () => { opened = true; });
  a.start();
  await until(() => b.closed);
  assert.equal(opened, false); assert.match(reasons[0], /not part of your mesh/);
  a.close();
});

test('LAN discovery packets verify, expire, and ignore other meshes', () => {
  const keys = meshKeys(randomBytes(32)), device = randomBytes(16).toString('hex');
  const packet = discoveryPacket(keys, device, 47820, 1_000_000);
  assert.deepEqual(readDiscovery(keys, packet, 1_000_500), { deviceId: device, port: 47820 });
  assert.equal(readDiscovery(keys, packet, 1_000_000 + 121000), null);
  assert.equal(readDiscovery(meshKeys(randomBytes(32)), packet, 1_000_500), null);
  const forged = Buffer.from(packet); forged[27] ^= 1;
  assert.equal(readDiscovery(keys, forged, 1_000_500), null);
  // The device id is masked differently in every announcement.
  const again = discoveryPacket(keys, device, 47820, 1_000_000);
  assert.equal(packet.includes(Buffer.from(device, 'hex')), false);
  assert.notDeepEqual(packet.subarray(10, 34), again.subarray(10, 34));
  assert.equal(readDiscovery(keys, again, 1_000_500).deviceId, device);
});
