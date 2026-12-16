import { _electron as electron } from '@playwright/test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { meshKeys, parseInvite } from '../electron/meshcrypto.mjs';

// Two isolated DropoVPN windows and a real relay process on loopback: create a
// mesh, share a local site, join from the second device, open the site there,
// then publish it as a public URL on the relay's domain. Nothing leaves this
// computer; the isolated sessions never broadcast on the network.
const free = () => new Promise(resolve => { const server = net.createServer().listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
const get = (port, headers = {}) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, headers, agent: false }, response => { let body = ''; response.on('data', part => { body += part; }); response.on('end', () => resolve({ status: response.statusCode, body })); }).on('error', reject));
async function until(check, ms = 20000) { const start = Date.now(); for (;;) { const value = await check(); if (value) return value; if (Date.now() - start > ms) throw new Error('Timed out'); await new Promise(resolve => setTimeout(resolve, 100)); } }

const site = http.createServer((request, response) => response.end(`Hello from device A (host ${request.headers.host})`));
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const sitePort = site.address().port, relayPort = await free(), token = randomBytes(18).toString('base64url');
const relay = spawn(process.execPath, ['relay/server.mjs'], { env: { ...process.env, PORT: String(relayPort), HOST: '127.0.0.1', DROPO_RELAY_TOKEN: token, DROPO_PUBLIC_DOMAIN: 'localhost', DROPO_PUBLIC_SCHEME: 'http', DROPO_PUBLIC_PORT: String(relayPort) }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise(resolve => relay.stdout.once('data', resolve));

const directories = [], apps = [], servers = [], t = server => servers.push(server);
async function launch(name, addresses, directory = fs.mkdtempSync(path.join(os.tmpdir(), `dropovpn-mesh-${name}-`))) {
  directories.push(directory);
  // Isolated sessions never ask for administrator permission: a stand-in answers.
  const env = { ...process.env, DROPOVPN_TEST_DATA: directory, DROPOVPN_TEST_ADDRESSES: addresses }; delete env.ELECTRON_RUN_AS_NODE; delete env.DROPOVPN_DEV;
  const app = await electron.launch({ args: ['.'], env }); apps.push(app);
  // Keep the invite out of the real clipboard.
  await app.evaluate(({ clipboard }) => { globalThis.copied = []; clipboard.writeText = text => { globalThis.copied.push(text); }; });
  const window = await app.firstWindow();
  const errors = []; window.on('pageerror', error => errors.push(error.message));
  await window.getByRole('heading', { name: 'Your connection.', exact: true }).waitFor();
  return { app, window, errors, directory };
}
async function rename(window, name) {
  await window.getByRole('button', { name: 'Rename this device', exact: true }).click();
  await window.getByLabel('Device name', { exact: true }).fill(name);
  await window.getByRole('button', { name: 'Save name', exact: false }).click();
  await window.getByRole('heading', { name, exact: false }).waitFor();
}

try {
  const a = await launch('a', 'decline'), b = await launch('b', 'approve');
  fs.mkdirSync('test-results', { recursive: true });

  await a.window.getByRole('navigation').getByRole('button', { name: /^Device mesh/ }).click();
  await a.window.getByRole('heading', { name: 'Your devices, one network.', exact: true }).waitFor();
  await a.window.screenshot({ path: 'test-results/mesh-start.png' });
  await a.window.getByRole('button', { name: 'Create a mesh', exact: false }).click();
  await rename(a.window, 'Device A');
  await a.window.getByRole('button', { name: 'Set up', exact: false }).click();
  await a.window.getByLabel('Relay address', { exact: true }).fill(`ws://127.0.0.1:${relayPort}`);
  await a.window.getByLabel('Access token', { exact: true }).fill(token);
  await a.window.getByRole('button', { name: 'Save relay', exact: false }).click();
  await until(async () => (await a.window.evaluate(() => window.dropovpn.snapshot())).mesh.relay.status === 'connected');
  await a.window.getByLabel('Local address', { exact: true }).fill(`http://127.0.0.1:${sitePort}`);
  await a.window.getByLabel('Name Optional', { exact: true }).fill('Demo site');
  await a.window.getByRole('button', { name: 'Share', exact: true }).click();
  await a.window.getByRole('button', { name: 'Stop sharing Demo site', exact: true }).waitFor();
  await a.window.getByRole('button', { name: 'Copy invite', exact: false }).first().click();
  const invite = await until(() => a.app.evaluate(() => globalThis.copied.at(-1)));
  assert.match(invite, /^dropo1\./);
  assert.equal((await a.window.evaluate(() => JSON.stringify(window.dropovpn.snapshot()))).includes(invite.slice(7, 30)), false);

  await b.window.getByRole('navigation').getByRole('button', { name: /^Device mesh/ }).click();
  await b.window.getByRole('button', { name: 'Join with an invite', exact: false }).click();
  await b.window.getByLabel('Invite', { exact: true }).fill(invite);
  await b.window.getByRole('button', { name: 'Join mesh', exact: false }).click();
  await rename(b.window, 'Device B');

  // Device B gets the shared site on its own localhost, first through the relay.
  const peer = await until(async () => (await b.window.evaluate(() => window.dropovpn.snapshot())).mesh.peers.find(item => item.name === 'Device A' && item.services[0]?.localPort));
  const response = await get(peer.services[0].localPort);
  assert.equal(response.status, 200); assert.match(response.body, /^Hello from device A/);
  await b.window.getByText(`http://localhost:${peer.services[0].localPort}`, { exact: true }).waitFor();
  // Both sessions are on loopback, so the devices upgrade to a direct path.
  await until(async () => (await b.window.evaluate(() => window.dropovpn.snapshot())).mesh.peers[0].path === 'direct');
  await b.window.getByText('Direct', { exact: true }).waitFor();
  await b.window.getByRole('button', { name: 'Copy', exact: true }).click();
  assert.equal(await b.app.evaluate(() => globalThis.copied.at(-1)), `http://localhost:${peer.services[0].localPort}`);
  await b.window.screenshot({ path: 'test-results/mesh-device-b.png', fullPage: true });
  // A path typed with an address reaches the other device's link.
  const docs = http.createServer((request, response) => response.end(request.url)); t(docs);
  await new Promise(resolve => docs.listen(0, '127.0.0.1', resolve));
  await a.window.getByLabel('Local address', { exact: true }).fill(`http://127.0.0.1:${docs.address().port}/docs?page=2`);
  await a.window.getByLabel('Name Optional', { exact: true }).fill('Docs');
  await a.window.getByRole('button', { name: 'Share', exact: true }).click();
  const docsLink = await until(async () => { const item = (await b.window.evaluate(() => window.dropovpn.snapshot())).mesh.peers[0].services.find(service => service.name === 'Docs'); return item?.localPort && `http://localhost:${item.localPort}${item.path}`; });
  assert.match(docsLink, /\/docs\?page=2$/);
  await b.window.getByText(docsLink, { exact: true }).waitFor();
  await b.window.evaluate(link => window.dropovpn.copyLink(link), docsLink);
  assert.equal(await b.app.evaluate(() => globalThis.copied.at(-1)), docsLink);
  await b.app.evaluate(({ shell }) => { globalThis.opened = []; shell.openExternal = async link => { globalThis.opened.push(link); }; });
  await b.window.evaluate(link => window.dropovpn.openLink(link), docsLink);
  assert.deepEqual(await b.app.evaluate(() => globalThis.opened), [docsLink]);
  const localPort = new URL(docsLink).port;
  for (const link of [`http://localhost:${localPort}@evil.example/`, `http://localhost:${localPort}/a b`, 'http://localhost:1/docs', `file://localhost:${localPort}/etc/passwd`]) await assert.rejects(b.window.evaluate(value => window.dropovpn.openLink(value), link), /no longer active/, link);
  await a.window.getByRole('button', { name: 'Stop sharing Docs', exact: true }).click();
  // A device on the old version can't join, and the person is told why.
  const hello = Buffer.concat([Buffer.from([1, 1]), randomBytes(64)]), oldHello = Buffer.concat([hello, createHmac('sha256', meshKeys(parseInvite(invite).secret).auth).update(hello).digest()]);
  const length = Buffer.alloc(4); length.writeUInt32BE(oldHello.length);
  const meshPort = (await b.window.evaluate(() => window.dropovpn.snapshot())).mesh.port;
  await new Promise(resolve => { const socket = net.connect(meshPort, '127.0.0.1', () => socket.write(Buffer.concat([length, oldHello]))); socket.on('close', resolve); socket.on('error', resolve); });
  await b.window.getByText('on an older version of DropoVPN', { exact: false }).waitFor();
  await b.window.screenshot({ path: 'test-results/mesh-outdated.png', fullPage: true });
  await b.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 680));
  await b.window.screenshot({ path: 'test-results/mesh-device-b-small.png' });
  await a.window.getByText('Device B', { exact: true }).waitFor();
  await a.window.screenshot({ path: 'test-results/mesh-device-a.png', fullPage: true });

  // Opening shared addresses at their own IP is a choice, and it asks first.
  const addresses = async side => (await side.window.evaluate(() => window.dropovpn.snapshot())).mesh.sameAddresses;
  assert.equal((await addresses(b)).enabled, false);
  await b.window.getByRole('button', { name: 'Turn on', exact: true }).click();
  await until(async () => (await addresses(b)).status === 'ready');
  await until(async () => await b.window.getByRole('button', { name: 'Turn on', exact: true }).count() === 0);
  assert.equal((await get(peer.services[0].localPort)).status, 200);
  await b.window.screenshot({ path: 'test-results/mesh-same-addresses.png', fullPage: true });

  // A shared IP opens by itself on every device with this on: through the mesh
  // when that device's own network doesn't reach it. Each device can send it
  // back to localhost, and opening it again from there is a choice past a warning.
  await a.window.getByLabel('Local address', { exact: true }).fill('10.200.77.5:8088');
  await a.window.getByLabel('Name Optional', { exact: true }).fill('Office wiki');
  await a.window.getByRole('button', { name: 'Share', exact: true }).click();
  const wiki = async () => (await b.window.evaluate(() => window.dropovpn.snapshot())).mesh.peers[0].services.find(item => item.name === 'Office wiki');
  await until(async () => (await wiki())?.realChosen === '10.200.77.5');
  assert.equal((await wiki()).realAsk, null);
  const onDisk = async () => JSON.parse(fs.readFileSync(path.join(b.directory, 'dropovpn.json'), 'utf8')).mesh;
  await b.window.screenshot({ path: 'test-results/mesh-same-opened.png', fullPage: true });
  await b.window.getByRole('button', { name: 'Use localhost for Office wiki', exact: true }).click();
  await until(async () => (await wiki()).realAsk === '10.200.77.5');
  await until(async () => (await onDisk()).encryptedDeclined);
  await b.app.evaluate(({ dialog }) => { globalThis.warnings = []; dialog.showMessageBox = async (_window, options) => { globalThis.warnings.push(options); return { response: globalThis.warnings.length === 1 ? 0 : 1 }; }; });
  const choose = b.window.getByRole('button', { name: 'Open at 10.200.77.5', exact: true });
  await b.window.screenshot({ path: 'test-results/mesh-same-ask.png', fullPage: true });
  await choose.click();
  await until(async () => (await b.app.evaluate(() => globalThis.warnings.length)) === 1);
  await until(() => choose.isEnabled());
  assert.equal((await wiki()).realChosen, null);
  await choose.click();
  await until(async () => (await wiki()).realChosen === '10.200.77.5');
  const warning = await b.app.evaluate(() => globalThis.warnings.at(-1));
  assert.equal(warning.defaultId, 0); assert.equal(warning.cancelId, 0); assert.match(warning.detail, /on every port/);
  await until(async () => (await onDisk()).encryptedApproved && !(await onDisk()).encryptedDeclined);
  await b.window.getByRole('button', { name: 'Stop opening 10.200.77.5 here', exact: true }).waitFor();
  await b.window.screenshot({ path: 'test-results/mesh-same-chosen.png', fullPage: true });
  // A choice ends with the sharing, so it opens by itself again if it comes back.
  await b.window.getByRole('button', { name: 'Use localhost for Office wiki', exact: true }).click();
  await until(async () => (await onDisk()).encryptedDeclined);
  await a.window.getByRole('button', { name: 'Stop sharing Office wiki', exact: true }).click();
  await until(async () => !(await wiki()));
  await until(async () => !(await onDisk()).encryptedDeclined && !(await onDisk()).encryptedApproved);
  await a.window.getByRole('switch', { name: 'Open addresses at their own IP', exact: true }).click();
  await a.window.getByText('Administrator permission was declined', { exact: false }).waitFor();
  await a.window.screenshot({ path: 'test-results/mesh-same-declined.png', fullPage: true });
  await a.window.getByRole('button', { name: 'Try again', exact: true }).click();
  await until(async () => (await addresses(a)).status === 'declined');
  await a.window.getByRole('switch', { name: 'Open addresses at their own IP', exact: true }).click();
  await a.window.getByText('Administrator permission was declined', { exact: false }).waitFor({ state: 'hidden' });
  assert.equal((await addresses(a)).status, 'off');

  // A public URL on the relay's own domain.
  await a.window.getByRole('navigation').getByRole('button', { name: /^Public URLs/ }).click();
  await a.window.getByRole('combobox', { name: 'Provider', exact: true }).selectOption('relay');
  await a.window.getByLabel('Local address', { exact: true }).fill(`127.0.0.1:${sitePort}`);
  await a.window.getByLabel('Name Optional', { exact: true }).fill('demo');
  await a.window.getByRole('button', { name: 'Create URL', exact: false }).click();
  const url = `http://demo.localhost:${relayPort}`;
  await a.window.getByText(url, { exact: true }).waitFor();
  const published = await get(relayPort, { host: `demo.localhost:${relayPort}` });
  assert.match(published.body, new RegExp(`^Hello from device A \\(host 127.0.0.1:${sitePort}\\)`));
  await a.window.getByRole('button', { name: 'Copy', exact: true }).click();
  assert.equal(await a.app.evaluate(() => globalThis.copied.at(-1)), url);
  await until(() => a.window.getByRole('button', { name: 'Create URL', exact: false }).isEnabled());
  await a.window.screenshot({ path: 'test-results/public-urls.png', fullPage: true });
  await a.window.getByRole('button', { name: `Stop ${url}`, exact: true }).click();
  await a.window.getByRole('heading', { name: 'Nothing is public right now.', exact: true }).waitFor();
  assert.match((await get(relayPort, { host: `demo.localhost:${relayPort}` })).body, /not active/);

  // Leaving removes Device A from Device B's working set.
  await a.app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }); });
  await a.window.getByRole('navigation').getByRole('button', { name: /^Device mesh/ }).click();
  await a.window.getByRole('button', { name: 'Leave mesh', exact: true }).click();
  await a.window.getByRole('heading', { name: 'Your devices, one network.', exact: true }).waitFor();
  await until(async () => !(await b.window.evaluate(() => window.dropovpn.snapshot())).mesh.peers[0].online);
  await b.window.getByText('Offline', { exact: true }).waitFor();
  await assert.rejects(get(peer.services[0].localPort));
  assert.deepEqual([...a.errors, ...b.errors], []);

  // After a restart this device is the same device, and still lists the one that went offline.
  const stored = () => JSON.parse(fs.readFileSync(path.join(b.directory, 'dropovpn.json'), 'utf8')).mesh;
  await until(() => stored().known.some(item => item.name === 'Device A'));
  const { deviceId, encryptedIdentity } = stored();
  assert.match(deviceId, /^[a-f0-9]{32}$/); assert.ok(encryptedIdentity);
  assert.equal(fs.readFileSync(path.join(b.directory, 'dropovpn.json'), 'utf8').includes(invite.slice(7, 30)), false);
  await b.app.close();
  const back = await launch('b', 'approve', b.directory);
  await back.window.getByRole('navigation').getByRole('button', { name: /^Device mesh/ }).click();
  await back.window.getByText('Device A', { exact: true }).waitFor();
  await back.window.getByText('Offline', { exact: true }).waitFor();
  await back.window.screenshot({ path: 'test-results/mesh-remembered.png', fullPage: true });
  assert.equal(stored().deviceId, deviceId);
  assert.deepEqual(back.errors, []);
  console.log('Mesh smoke test passed: create, relay, share, invite, join, open on localhost, direct upgrade, shared paths, older device notice, same-address setting, public URL, leave, remembered devices.');
} finally {
  for (const app of apps) await app.close().catch(() => {});
  relay.kill(); site.close(); for (const server of servers) server.close();
  for (const directory of new Set(directories)) fs.rmSync(directory, { recursive: true, force: true });
}
