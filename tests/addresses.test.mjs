import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { APPLE_ENV, LocalAddresses, MAX_ADDRESSES, inMeshRange, isIPv4, isPrivate, macHelper, meshAddress, runApple, sameSubnet, signedRequest, windowsBootstrap, windowsHelper, windowsStarter } from '../electron/addresses.mjs';

const unix = process.platform !== 'win32';
async function until(predicate, ms = 8000) { const start = Date.now(); while (!predicate()) { if (Date.now() - start > ms) throw new Error('Timed out waiting for condition'); await new Promise(resolve => setTimeout(resolve, 20)); } }
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const temporary = t => { const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dropovpn-addresses-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true })); return directory; };

test('every device gets a stable mesh IP in shared address space', () => {
  const id = 'a1b2c3d4e5f60718a1b2c3d4e5f60718';
  assert.equal(meshAddress(id), meshAddress(id));
  assert.notEqual(meshAddress(id), meshAddress('b1b2c3d4e5f60718a1b2c3d4e5f60718'));
  for (let index = 0; index < 2000; index++) {
    const address = meshAddress(index.toString(16).padStart(32, '0')), parts = address.split('.').map(Number);
    assert.ok(isPrivate(address) && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127, address);
    assert.ok(parts[3] >= 1 && parts[3] <= 254, address);
  }
});

test('only private addresses may be added to this device', () => {
  for (const good of ['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.1', '192.168.1.20', '100.64.0.1', '100.127.255.1']) assert.equal(isPrivate(good), true, good);
  for (const bad of ['8.8.8.8', '1.1.1.1', '127.0.0.1', '0.0.0.0', '169.254.1.1', '172.15.0.1', '172.32.0.1', '192.169.1.1', '100.63.0.1', '100.128.0.1', '224.0.0.1', '255.255.255.255', '10.0.0', '10.0.0.1.5', '10.0.0.256', '10.0.0.1 ', ' 10.0.0.1', '10.0.0.1\n', '10.0.0.1;id', 'localhost', '', null, undefined, 42]) assert.equal(isPrivate(bad), false, String(bad));
  assert.equal(isIPv4('192.168.1.20'), true); assert.equal(isIPv4('256.1.1.1'), false); assert.equal(isIPv4('example.com'), false); assert.equal(isIPv4('::1'), false);
  assert.equal(sameSubnet('192.168.1.5', '192.168.1.20', '255.255.255.0'), true);
  assert.equal(sameSubnet('192.168.1.5', '192.168.2.20', '255.255.255.0'), false);
});

test('addresses other software would read differently are refused', () => {
  for (const value of ['010.0.0.1', '10.01.0.1', '10.0.0.09', '00.0.0.0']) assert.equal(isIPv4(value), false, value);
  for (const value of ['0.0.0.0', '10.0.0.1', '100.64.0.10']) assert.equal(isIPv4(value), true, value);
});

test('the mesh range is exactly shared address space', () => {
  for (const value of ['100.64.0.0', '100.100.1.1', '100.127.255.255']) assert.equal(inMeshRange(value), true, value);
  for (const value of ['100.63.255.255', '100.128.0.0', '10.10.16.49', 'nonsense', null]) assert.equal(inMeshRange(value), false, value);
});

test('the Windows helper quotes its paths and only touches the loopback interface', () => {
  const script = windowsHelper({ parent: 42, request: "C:\\Users\\O'Brien\\request", publicKey });
  assert.match(script, /O''Brien/); assert.match(script, /\$parent=Get-Process -Id 42 .*; \$null=\$parent\.Handle;/);
  assert.match(script, /\$parent -and -not \$parent\.HasExited/);
  assert.match(script, /add address 1 \$ip 255\.255\.255\.255 store=active/);
  assert.match(script, /delete address 1 \$ip/);
  assert.equal([...script.matchAll(/interface ipv4 (\w+) address (\S+)/g)].every(match => match[2] === '1'), true);
  // Run as administrator on a path this user can redirect, a delete could reach any file.
  assert.doesNotMatch(script, /Remove-Item -LiteralPath (?!\$state)/);
});

test('on Windows, permission is reported without administrator rights', () => {
  const script = windowsStarter({ powershell: 'C:\\ps.exe', pending: "C:\\Users\\O'Brien\\pending", helper: 'exit 0' });
  const order = ['Start-Process', 'catch { exit 1223 }', '$null=$p.Handle', "Remove-Item -LiteralPath 'C:\\Users\\O''Brien\\pending'", '$p.WaitForExit()', 'exit $p.ExitCode'].map(part => script.indexOf(part));
  assert.ok(order.every(index => index >= 0), String(order));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.doesNotMatch(script, / -Wait/);
});

test('what runs as administrator on Windows is short, and only runs the exact script', () => {
  const script = windowsHelper({ parent: 42, request: 'C:\\Users\\someone\\request', publicKey });
  const bootstrap = windowsBootstrap({ file: `C:\\Users\\${"O'Brien".padEnd(64, 'x')}\\AppData\\Roaming\\DropoVPN\\Addresses\\helper`, script });
  assert.ok(script.length > 2500);
  assert.ok(Buffer.from(bootstrap, 'utf16le').toString('base64').length < 1600, String(bootstrap.length));
  assert.ok(bootstrap.includes(createHash('sha256').update(script).digest('base64')));
  assert.match(bootstrap, /O''Brien/);
  assert.ok(bootstrap.indexOf('-cne') < bootstrap.indexOf('[ScriptBlock]::Create'));
  // In the same scope, or the helper's $script: variables would land somewhere else.
  assert.match(bootstrap, /\{exit 1\};\. \(\[ScriptBlock\]::Create\(/);
  assert.doesNotMatch(bootstrap, /[A-Z][a-z]+-[A-Z][a-z]+/);
});

test('the Windows starter reports the elevated process and its exit code', { skip: process.platform !== 'win32' || !process.env.CI }, async t => {
  const directory = temporary(t), pending = path.join(directory, 'pending'), powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  fs.writeFileSync(pending, '');
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsStarter({ powershell, pending, helper: 'exit 7' }), 'utf16le').toString('base64')], { stdio: 'ignore' });
  assert.equal(await new Promise(resolve => child.once('close', resolve)), 7);
  assert.equal(fs.existsSync(pending), false);
});

// The helper's real script against a stand-in for ifconfig, which records calls
// instead of changing this computer's network.
function helper(t, { parent = process.pid, ...options } = {}) {
  const directory = temporary(t), request = path.join(directory, 'request'), pending = path.join(directory, 'pending'), calls = path.join(directory, 'calls'), ifconfig = path.join(directory, "if'config"), state = path.join(directory, 'state'), loopback = path.join(directory, 'loopback');
  fs.writeFileSync(ifconfig, `#!/bin/sh\n[ "$#" = 1 ] && { /bin/cat "${loopback}" 2>/dev/null; exit 0; }\necho "$@" >> '${calls}'\n`, { mode: 0o700 }); fs.writeFileSync(pending, '');
  let count = 0;
  const swapIn = bytes => { fs.writeFileSync(request + '.new', bytes); fs.renameSync(request + '.new', request); };
  return { directory, request, pending, state, loopback, swapIn, ask: (addresses, key = privateKey, number = ++count) => swapIn(signedRequest(key, number, addresses)), read: () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [], run: () => { const child = spawn('/bin/sh', ['-c', macHelper({ parent, request, pending, publicKey, ifconfig, state, ...options })], { stdio: 'ignore' }); t.after(() => child.kill()); return child; } };
}

test('the Mac helper applies valid addresses, follows changes and cleans up', { skip: !unix }, async t => {
  const { request, pending, state, ask, read, run } = helper(t);
  ask(['192.168.1.20', '100.72.14.9']);
  const child = run(), closed = new Promise(resolve => child.once('close', resolve));
  await until(() => read().length === 2);
  assert.equal(fs.existsSync(pending), false);
  assert.deepEqual(read().sort(), ['lo0 alias 100.72.14.9 netmask 255.255.255.255', 'lo0 alias 192.168.1.20 netmask 255.255.255.255']);
  ask(['100.72.14.9', '10.1.2.3']);
  await until(() => read().length === 4);
  assert.deepEqual(read().slice(2).sort(), ['lo0 -alias 192.168.1.20', 'lo0 alias 10.1.2.3 netmask 255.255.255.255']);
  fs.rmSync(request);
  await closed;
  assert.deepEqual(read().slice(4).sort(), ['lo0 -alias 10.1.2.3', 'lo0 -alias 100.72.14.9']);
  assert.equal(fs.existsSync(state), false);
});

test('the Mac helper ignores anything that is not a private address', { skip: !unix }, async t => {
  const { request, ask, read, run, directory } = helper(t), marker = path.join(directory, 'pwned');
  const hostile = ['8.8.8.8', '127.0.0.1', `10.0.0.1; touch ${marker}`, `$(touch ${marker})`, `\`touch ${marker}\``, '10.0.0.1 netmask 0.0.0.0', '-alias', '../../etc/passwd', '10.0.0.999', '10.9.8.7'];
  ask(hostile);
  const child = run(), closed = new Promise(resolve => child.once('close', resolve));
  await until(() => read().length === 1);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.deepEqual(read(), ['lo0 alias 10.9.8.7 netmask 255.255.255.255']);
  assert.equal(fs.existsSync(marker), false);
  fs.rmSync(request); await closed;
});

test('the Mac helper survives the trip through AppleScript', { skip: process.platform !== 'darwin' }, async t => {
  const directory = temporary(t), log = path.join(directory, 'log'), fake = path.join(directory, "if config's");
  const request = path.join(directory, "request's liste café"), pending = path.join(directory, 'pending'), state = path.join(directory, 'state');
  fs.writeFileSync(fake, `#!/bin/sh\n[ "$#" = 1 ] && exit 0\necho "$@" >> "${log}"\n`, { mode: 0o755 });
  fs.writeFileSync(request, signedRequest(privateKey, 1, ['10.1.2.3'])); fs.writeFileSync(pending, '');
  // Everything the app sends, apart from asking for administrator permission.
  const child = runApple(macHelper({ parent: process.pid, request, pending, publicKey, ifconfig: fake, state }), '');
  t.after(() => child.kill());
  const closed = new Promise(resolve => child.once('close', resolve));
  await until(() => fs.existsSync(log) && !fs.existsSync(pending));
  assert.match(fs.readFileSync(log, 'utf8'), /^lo0 alias 10\.1\.2\.3 netmask 255\.255\.255\.255$/m);
  fs.rmSync(request);
  assert.equal(await closed, 0);
  assert.match(fs.readFileSync(log, 'utf8'), /^lo0 -alias 10\.1\.2\.3$/m);
});

test('the Mac helper removes its addresses when DropoVPN disappears', { skip: !unix }, async t => {
  const app = spawn('/bin/sleep', ['60']); t.after(() => app.kill());
  const { ask, read, run } = helper(t, { parent: app.pid });
  ask(['10.9.8.7']);
  const child = run(), closed = new Promise(resolve => child.once('close', resolve));
  await until(() => read().length === 1);
  app.kill('SIGKILL');
  await closed;
  assert.deepEqual(read(), ['lo0 alias 10.9.8.7 netmask 255.255.255.255', 'lo0 -alias 10.9.8.7']);
});

test('the Mac helper acts only on lists from this run, and never goes back to an older one', { skip: !unix }, async t => {
  const { request, ask, swapIn, read, run } = helper(t), other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  ask(['10.1.1.1'], privateKey, 5);
  const child = run(), closed = new Promise(resolve => child.once('close', resolve));
  await until(() => read().length === 1);
  const genuine = fs.readFileSync(request);
  // Tried in turn, each with time to be read: all must leave things as they are.
  const attempts = [
    Buffer.from('10.6.6.6\n'),
    Buffer.concat([genuine, Buffer.from('10.6.6.6\n')]),
    Buffer.from(genuine.toString().replace('10.1.1.1', '10.6.6.6')),
    signedRequest(other, 9, ['10.6.6.6']),
    signedRequest(privateKey, 4, ['10.6.6.6']),
    signedRequest(privateKey, 5, ['10.6.6.6']),
    signedRequest(privateKey, 'six', ['10.6.6.6']),
    Buffer.concat([genuine, Buffer.alloc(8192)])
  ];
  for (const attempt of attempts) { swapIn(attempt); await new Promise(resolve => setTimeout(resolve, 1300)); }
  assert.deepEqual(read(), ['lo0 alias 10.1.1.1 netmask 255.255.255.255']);
  ask(['10.2.2.2'], privateKey, 6);
  await until(() => read().length === 3);
  assert.deepEqual(read().slice(1).sort(), ['lo0 -alias 10.1.1.1', 'lo0 alias 10.2.2.2 netmask 255.255.255.255']);
  fs.rmSync(request); await closed;
});

test('the Mac helper stops if its list is swapped for something it can’t read', { skip: !unix }, async t => {
  const { request, ask, read, run } = helper(t);
  ask(['10.9.8.7']);
  const child = run(), closed = new Promise(resolve => child.once('close', resolve));
  await until(() => read().length === 1);
  fs.rmSync(request); assert.equal(spawnSync('/usr/bin/mkfifo', [request]).status, 0);
  await closed;
  assert.deepEqual(read(), ['lo0 alias 10.9.8.7 netmask 255.255.255.255', 'lo0 -alias 10.9.8.7']);
});

test('a read that stalls can’t keep the Mac helper from noticing DropoVPN has gone', { skip: !unix }, async t => {
  const app = spawn('/bin/sleep', ['60']); t.after(() => app.kill());
  const directory = temporary(t), head = path.join(directory, 'head');
  fs.writeFileSync(head, '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o700 });
  const { ask, run, pending } = helper(t, { parent: app.pid, head });
  ask(['10.9.8.7']);
  const child = run(), closed = new Promise(resolve => child.once('close', resolve));
  await until(() => !fs.existsSync(pending));
  app.kill('SIGKILL');
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('The helper is stuck on its read.')), 6000))]);
});

test('a helper that was killed outright is cleaned up after by the next one', { skip: !unix }, async t => {
  const { request, state, ask, read, run } = helper(t);
  ask(['10.9.8.7']);
  const first = run();
  await until(() => read().length === 1 && fs.existsSync(state));
  await new Promise(resolve => { first.once('close', resolve); first.kill('SIGKILL'); });
  assert.deepEqual(read(), ['lo0 alias 10.9.8.7 netmask 255.255.255.255']);
  // What's in the file is checked too, like everything else this script reads.
  fs.appendFileSync(state, '8.8.8.8\n-alias\n');
  ask(['10.1.2.3']);
  const second = run(), closed = new Promise(resolve => second.once('close', resolve));
  await until(() => read().length === 3);
  assert.deepEqual(read().slice(1), ['lo0 -alias 10.9.8.7', 'lo0 alias 10.1.2.3 netmask 255.255.255.255']);
  fs.rmSync(request); await closed;
});

test('an address someone added by hand is left alone', { skip: !unix }, async t => {
  const { request, loopback, ask, read, run, pending } = helper(t);
  fs.writeFileSync(loopback, 'lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384\n\tinet 127.0.0.1 netmask 0xff000000\n\tinet 10.9.8.70 netmask 0xffffffff\n');
  ask(['10.9.8.70', '10.9.8.7']);
  const child = run(), closed = new Promise(resolve => child.once('close', resolve));
  await until(() => read().length === 1 && !fs.existsSync(pending));
  await new Promise(resolve => setTimeout(resolve, 1200));
  ask([]);
  await until(() => read().length === 2);
  fs.rmSync(request); await closed;
  assert.deepEqual(read(), ['lo0 alias 10.9.8.7 netmask 255.255.255.255', 'lo0 -alias 10.9.8.7']);
});

test('the Windows helper follows signed lists and removes what it added', { skip: process.platform !== 'win32' }, async t => {
  const directory = temporary(t), calls = path.join(directory, 'calls'), netsh = path.join(directory, 'netsh.cmd'), request = path.join(directory, 'request'), state = `HKCU:\\Software\\DropoVPN-test-${randomUUID()}`;
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  t.after(() => spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', `Remove-Item -LiteralPath '${state}' -Recurse -Force -ErrorAction SilentlyContinue`]));
  const read = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/).map(line => line.trim()) : [];
  const swapIn = bytes => { for (let tries = 0; ; tries++) { try { fs.writeFileSync(request + '.new', bytes); fs.renameSync(request + '.new', request); return; } catch (error) { if (tries > 20) throw error; } } };
  const script = windowsHelper({ parent: process.pid, request, publicKey, netsh, state }), file = path.join(directory, 'helper');
  fs.writeFileSync(file, script);
  const run = () => { const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsBootstrap({ file, script }), 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true }); t.after(() => child.kill()); return child; };
  fs.writeFileSync(netsh, `@>>"${calls}" echo %*\r\n`);
  swapIn(signedRequest(privateKey, 2, ['10.1.2.3']));
  const first = run();
  await until(() => read().length === 1, 30000);
  assert.match(read()[0], /^interface ipv4 add address 1 10\.1\.2\.3 255\.255\.255\.255 store=active$/);
  // Neither an older list nor one signed by anything else is followed.
  swapIn(signedRequest(privateKey, 1, ['10.6.6.6']));
  await new Promise(resolve => setTimeout(resolve, 2500));
  swapIn(signedRequest(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey, 9, ['10.6.6.6']));
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(read().length, 1);
  // A helper killed outright leaves its address behind, for the next one to remove.
  first.kill('SIGKILL');
  await new Promise(resolve => first.once('close', resolve));
  swapIn(signedRequest(privateKey, 3, ['10.7.7.7']));
  const second = run(), closed = new Promise(resolve => second.once('close', resolve));
  await until(() => read().length === 3, 30000);
  assert.match(read()[1], /^interface ipv4 delete address 1 10\.1\.2\.3$/);
  assert.match(read()[2], /^interface ipv4 add address 1 10\.7\.7\.7 /);
  fs.rmSync(request);
  await closed;
  assert.match(read()[3], /^interface ipv4 delete address 1 10\.7\.7\.7$/);
});

test('nothing from the app’s environment reaches the shell behind AppleScript', { skip: process.platform !== 'darwin' }, async t => {
  const output = path.join(temporary(t), 'environment');
  process.env.DROPOVPN_CANARY = 'present'; t.after(() => delete process.env.DROPOVPN_CANARY);
  const child = runApple(`/usr/bin/env > '${output}'`, '');
  await new Promise(resolve => child.once('close', resolve));
  const seen = fs.readFileSync(output, 'utf8');
  assert.match(seen, new RegExp(`^PATH=${APPLE_ENV.PATH}$`, 'm'));
  assert.doesNotMatch(seen, /DROPOVPN_CANARY/);
});

test('a junk request can’t make the helper read past the addresses it allows', { skip: !unix }, async t => {
  const app = spawn('/bin/sleep', ['60']); t.after(() => app.kill());
  const { swapIn, read, run } = helper(t, { parent: app.pid });
  // Bytes that would make grep call this a binary file and print nothing useful.
  swapIn(signedRequest(privateKey, 1, ['10.9.8.7', '\0\0\0\0']));
  const child = run(), closed = new Promise(resolve => child.once('close', resolve));
  await until(() => read().length === 1);
  assert.deepEqual(read(), ['lo0 alias 10.9.8.7 netmask 255.255.255.255']);
  app.kill('SIGKILL'); await closed;
});

const listed = local => fs.readFileSync(local.request, 'utf8').split('\n').slice(2).filter(Boolean);
function stand(t, interfaces = () => ({})) {
  const launched = [], local = new LocalAddresses({ directory: path.join(temporary(t), 'addresses'), interfaces, poll: 10, launch: options => { const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), options }); launched.push(child); return child; } });
  t.after(() => local.stop());
  return { local, launched };
}

test('asks once, reports approval and writes the addresses it needs', async t => {
  const { local, launched } = stand(t);
  local.enable(true);
  assert.equal(local.state.status, 'waiting'); assert.equal(launched.length, 1);
  local.want(['192.168.1.20', '8.8.8.8', '192.168.1.20', '100.72.14.9']);
  assert.deepEqual(listed(local), ['100.72.14.9', '192.168.1.20']);
  fs.rmSync(local.pending);
  await until(() => local.state.status === 'ready');
  local.want(['10.1.2.3']);
  assert.deepEqual(listed(local), ['10.1.2.3']);
  assert.equal(launched.length, 1);
  // Windows has no Unix permission bits; there the folder inherits the user profile's access.
  if (unix) assert.ok(fs.statSync(local.directory).mode % 0o1000 === 0o700);
  assert.equal(local.want(Array.from({ length: 200 }, (_, index) => `10.0.0.${index + 1}`)), undefined);
  assert.equal(listed(local).length, MAX_ADDRESSES);
  assert.ok(fs.statSync(local.request).size < MAX_ADDRESSES * 16 + 512);
});

test('every list is signed for the helper, with a higher count than the last', async t => {
  const { local, launched } = stand(t);
  local.enable(true); local.want(['10.1.2.3']);
  const body = () => { const bytes = fs.readFileSync(local.request), split = bytes.indexOf(10); return { signature: Buffer.from(bytes.subarray(0, split).toString(), 'base64'), body: bytes.subarray(split + 1) }; };
  const key = launched[0].options.publicKey, first = body();
  assert.equal(verify('sha256', first.body, key, first.signature), true);
  assert.equal(first.body.toString().split('\n')[0], '2');
  local.want(['10.1.2.4']);
  assert.equal(body().body.toString().split('\n')[0], '3');
  // A new helper gets a new key, so nothing signed for an earlier one can be replayed to it.
  local.enable(false); local.enable(true);
  assert.notDeepEqual(launched[1].options.publicKey.export({ type: 'spki', format: 'der' }), key.export({ type: 'spki', format: 'der' }));
});

test('a list the helper had open is sent again', async t => {
  const logs = [], { local } = stand(t);
  local.log = message => logs.push(message);
  local.enable(true);
  const rename = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('Busy.'), { code: 'EPERM' }); });
  local.want(['10.1.2.3']); local.check();
  assert.equal(logs.length, 1);
  rename.mock.restore();
  await until(() => listed(local).includes('10.1.2.3'));
});

test('the addresses asked for first are the ones kept', async t => {
  const { local } = stand(t);
  local.enable(true);
  const important = '100.72.14.9', rest = Array.from({ length: 200 }, (_, index) => `10.0.0.${index + 1}`);
  local.want([important, ...rest]);
  assert.ok(listed(local).includes(important));
});

test('turning off closes a prompt that is still on screen', async t => {
  const { local, launched } = stand(t); let killed = 0;
  local.enable(true);
  launched[0].kill = () => killed++;
  local.enable(false);
  assert.equal(killed, 1);
});

test('two runs never share the file the helper deletes as administrator', async t => {
  const { local } = stand(t), { local: other } = stand(t);
  assert.notEqual(path.basename(local.pending), 'pending');
  assert.notEqual(path.basename(local.pending), path.basename(other.pending));
});

test('restored settings wait until an address actually needs permission', async t => {
  const { local, launched } = stand(t);
  local.enable(true, { ask: false });
  assert.equal(local.state.status, 'idle'); assert.equal(launched.length, 0);
  local.want([]);
  assert.equal(launched.length, 0);
  local.want(['10.1.2.3']);
  assert.equal(launched.length, 1);
});

test('a declined prompt keeps localhost working and is not asked again until retried', async t => {
  const { local, launched } = stand(t);
  local.enable(true);
  launched[0].stderr.emit('data', '0:93: execution error: User canceled. (-128)');
  launched[0].emit('close', 1);
  assert.equal(local.state.status, 'declined'); assert.match(local.state.message, /stay on localhost/);
  local.want(['10.1.2.3']);
  assert.equal(launched.length, 1);
  local.retry();
  assert.equal(launched.length, 2); assert.equal(local.state.status, 'waiting');
  assert.deepEqual(listed(local), ['10.1.2.3']);
});

test('a helper that stops after approval is reported, and turning off removes the list', async t => {
  const { local, launched } = stand(t);
  local.enable(true); fs.rmSync(local.pending);
  await until(() => local.state.status === 'ready');
  launched[0].emit('close', 0);
  assert.equal(local.state.status, 'failed'); assert.match(local.state.message, /back to localhost/);
  local.retry(); fs.rmSync(local.pending);
  await until(() => local.state.status === 'ready');
  local.enable(false);
  assert.equal(local.state.status, 'off'); assert.equal(fs.existsSync(local.directory), false);
  launched[1].emit('close', 0);
  assert.equal(local.state.status, 'off');
});

test('announces when an address appears on the loopback interface', async t => {
  let list = [];
  const { local } = stand(t, () => ({ lo0: list }));
  local.enable(true); local.want(['10.1.2.3']); fs.rmSync(local.pending);
  let changes = 0; local.on('change', () => changes++);
  await until(() => local.state.status === 'ready');
  assert.equal(local.active('10.1.2.3'), false);
  const before = changes;
  list = [{ family: 'IPv4', internal: true, address: '10.1.2.3' }];
  await until(() => changes > before);
  assert.equal(local.active('10.1.2.3'), true);
  list = [{ family: 'IPv4', internal: false, address: '10.1.2.3' }];
  assert.equal(local.active('10.1.2.3'), false);
});

test('only addresses DropoVPN asked for count as added', () => {
  const local = new LocalAddresses({ directory: '/nonexistent', interfaces: () => ({ lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }, { family: 'IPv4', address: '10.1.2.3', internal: true }] }) });
  // Someone may add their own, and those stay theirs to use and to share.
  assert.equal(local.present('10.1.2.3'), true);
  local.state.status = 'ready';
  assert.equal(local.active('10.1.2.3'), false);
  local.state.status = 'off'; local.wanted = ['127.0.0.1', '10.1.2.3'];
  // Nothing counts until the helper is running with permission.
  assert.equal(local.active('10.1.2.3'), false);
  local.state.status = 'ready';
  assert.equal(local.active('127.0.0.1'), false);
  assert.equal(local.active('10.1.2.3'), true);
});

test('a helper that cannot start says so instead of waiting forever', async t => {
  const local = new LocalAddresses({ directory: path.join(temporary(t), 'addresses'), launch: () => { throw new Error('Not on this system.'); } });
  t.after(() => local.stop());
  local.enable(true);
  assert.equal(local.state.status, 'failed'); assert.equal(local.state.message, 'Not on this system.');
});
