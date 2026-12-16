// Tries opening shared addresses at their own IP for real, on this computer. It
// asks for administrator permission, adds three unused private addresses to
// loopback, connects through them with two local mesh agents, and removes them.
// The tests can't cover this, because they never touch the network settings.
//
//   node scripts/address-check.mjs
//
// Nothing here uses your saved settings, your relay or the rest of your mesh.
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { MeshAgent } from '../electron/mesh.mjs';
import { LocalAddresses, meshAddress, sameSubnet } from '../electron/addresses.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, seconds, what) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(50)) if (await predicate()) return;
  throw new Error(`Gave up waiting for ${typeof what === 'function' ? what() : what}.`);
}
function fetchAt(host, port) {
  return new Promise((resolve, reject) => {
    http.get({ host, port, agent: false, timeout: 4000 }, response => { let body = ''; response.on('data', part => { body += part; }); response.on('end', () => resolve(body)); }).on('error', reject).on('timeout', function () { this.destroy(new Error('No answer.')); });
  });
}
// Address space with nothing in it on any network this computer is on.
export function unusedAddresses(interfaces = os.networkInterfaces) {
  const networks = Object.values(interfaces()).flat().filter(item => item?.family === 'IPv4' && !item.internal);
  return ['10.254.77.', '172.31.77.', '192.168.254.'].flatMap(prefix => [71, 72].map(last => prefix + last)).filter(ip => !networks.some(item => sameSubnet(ip, item.address, item.netmask)));
}
// A device that shares ports under other addresses, which one computer can't do for real.
class Sharer extends MeshAgent {
  catalog() { const catalog = super.catalog(); return { ...catalog, services: catalog.services.map(service => ({ ...service, ...this.shown?.[service.id] })) }; }
}

export async function check({ say = console.log, launch, interfaces = os.networkInterfaces, shown = unusedAddresses(interfaces), lowPorts = process.platform === 'darwin' } = {}) {
  if (shown.length < 2) throw new Error('This computer’s networks cover the addresses this check uses.');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dropovpn-check-')), [literal, low] = shown, stops = [];
  const local = new LocalAddresses({ directory: path.join(directory, 'addresses'), interfaces, log: message => say(`  ${message}`), ...(launch ? { launch } : {}) });
  let failures = 0;
  const step = async (name, work) => { try { await work(); say(`PASS  ${name}`); } catch (error) { failures++; say(`FAIL  ${name}: ${error.message}`); } };
  try {
    const app = http.createServer((_request, response) => response.end('reached the shared app')), secret = randomBytes(32);
    await new Promise(resolve => app.listen(0, '127.0.0.1', resolve)); stops.push(() => app.close());
    const port = app.address().port, base = { host: '127.0.0.1', port, protocol: 'http' };
    const services = [{ ...base, id: 'a1b2c3d4e5f60718', name: 'By port' }, { ...base, id: 'b1b2c3d4e5f60718', name: 'By address' }, ...(lowPorts ? [{ ...base, id: 'c1b2c3d4e5f60718', name: 'On port 80' }] : [])];
    const sharer = new Sharer({ secret, deviceName: 'Sharing device', services, port: 0, lanDiscovery: false, advertise: ['127.0.0.1'] });
    sharer.shown = { b1b2c3d4e5f60718: { ip: literal }, c1b2c3d4e5f60718: { ip: low, port: 80 } };
    const viewer = new MeshAgent({ secret, deviceName: 'This device', port: 0, lanDiscovery: false, advertise: ['127.0.0.1'], local, interfaces });
    await sharer.start(); stops.push(() => sharer.stop());
    await viewer.start(); stops.push(() => viewer.stop());
    const service = id => viewer.snapshot().peers[0]?.services.find(item => item.id === id);

    say('Asking for administrator permission. Approve it in the dialog that appears.');
    local.enable(true);
    await step('administrator permission was granted', () => until(() => { if (['declined', 'failed'].includes(local.state.status)) throw new Error(local.state.message); return local.state.status === 'ready'; }, 120, 'permission'));
    viewer.candidate(sharer.deviceId, `127.0.0.1:${sharer.listenPort}`);
    await step('the two devices connected and checked each other’s keys', () => until(() => service('a1b2c3d4e5f60718')?.localPort, 10, 'the connection'));

    const ip = meshAddress(sharer.deviceId);
    await step(`a shared port opens at the device’s mesh IP, ${ip}:${port}`, async () => {
      // Some networks answer for addresses that don't exist, and then it's a choice.
      await until(() => service('a1b2c3d4e5f60718')?.realAddress || viewer.asks(sharer.deviceId, ip), 15, 'the mesh IP');
      if (viewer.asks(sharer.deviceId, ip)) viewer.approve(sharer.deviceId, ip, true);
      await until(() => service('a1b2c3d4e5f60718')?.realAddress, 15, () => service('a1b2c3d4e5f60718')?.realNote || 'the address');
      if (await fetchAt(ip, port) !== 'reached the shared app') throw new Error('Something else answered.');
    });
    await step(`a shared IP opens at ${literal}:${port} by itself, through the mesh`, async () => {
      await until(() => service('b1b2c3d4e5f60718')?.realAddress, 15, () => service('b1b2c3d4e5f60718')?.realNote || 'the address');
      if (await fetchAt(literal, port) !== 'reached the shared app') throw new Error('Something else answered.');
    });
    if (lowPorts) await step(`a shared IP opens on port 80 too, at ${low}`, async () => {
      if (await new Promise(resolve => { const socket = net.connect({ host: '127.0.0.1', port: 80 }); socket.once('connect', () => { socket.destroy(); resolve(true); }); socket.once('error', () => resolve(false)); })) { say('  Something on this computer already uses port 80, so this step was skipped.'); return; }
      await until(() => service('c1b2c3d4e5f60718')?.realAddress, 15, () => service('c1b2c3d4e5f60718')?.realNote || 'the address');
      if (await fetchAt(low, 80) !== 'reached the shared app') throw new Error('Something else answered.');
    });
    await step('choosing localhost removes that address', async () => {
      viewer.approve(sharer.deviceId, literal, false);
      await until(() => !local.present(literal), 6, `${literal} to go`);
    });
  } finally {
    for (const stop of stops.reverse()) { try { await stop(); } catch { /* Keep cleaning up. */ } }
    local.enable(false);
    await step('everything added was removed', () => until(() => !shown.some(ip => local.present(ip)), 6, 'the addresses to go'));
    fs.rmSync(directory, { recursive: true, force: true });
  }
  return failures;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  check().then(failures => { console.log(failures ? `\n${failures} step(s) failed.` : '\nAll good: addresses open at their own IP on this computer.'); process.exit(failures ? 1 : 0); }, error => { console.error(error.message); process.exit(1); });
}
