import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { friendlyError } from '../electron/errors.mjs';

test('system errors read as sentences, without paths or codes', async () => {
  let missing; try { fs.readFileSync('/nonexistent/secret-folder/profile.ovpn'); } catch (error) { missing = error; }
  assert.equal(friendlyError(missing), 'That file or folder no longer exists.');
  const refused = await new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => net.connect(port, '127.0.0.1').once('error', resolve)); }); });
  assert.doesNotMatch(friendlyError(refused), /ECONNREFUSED|127\.0\.0\.1/);
  assert.match(friendlyError(Object.assign(new Error('EACCES: permission denied, open /etc/x'), { code: 'EACCES' })), /permission/);
  assert.match(friendlyError(Object.assign(new Error('listen EADDRINUSE: address already in use'), { code: 'EADDRINUSE' })), /already in use/);
});

test('a failed fetch names the connection, whatever undici wrapped it in', () => {
  assert.match(friendlyError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }) })), /couldn’t be found/);
  assert.match(friendlyError(new TypeError('fetch failed')), /connection failed/);
});

test('unreadable data is described, and each caller can say what it was', () => {
  let parsing; try { JSON.parse('<html>'); } catch (error) { parsing = error; }
  assert.equal(friendlyError(parsing), 'That file isn’t in a format DropoVPN can read.');
  assert.equal(friendlyError(parsing, 'The update server sent something else.'), 'The update server sent something else.');
});

test('messages written for people pass through', () => {
  assert.equal(friendlyError(new Error('This device is already in a mesh.')), 'This device is already in a mesh.');
  assert.equal(friendlyError({}), 'The operation could not be completed.');
  assert.equal(friendlyError(null), 'The operation could not be completed.');
});
