import { app, BrowserWindow, ipcMain, dialog, safeStorage, Tray, Menu, nativeImage, powerMonitor, shell, clipboard } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { friendlyError } from './errors.mjs';
import { importProfile } from './profile.mjs';
import { detectEngine } from './launcher.mjs';
import { VPN } from './vpn.mjs';
import { MAX_SERVICES, MeshAgent, inUse, isLoopback, parseTarget } from './mesh.mjs';
import { createInvite, parseInvite, validateRelayToken, validateRelayURL } from './meshcrypto.mjs';
import { Tunnels } from './tunnels.mjs';
import { DEFAULT_RELAY } from './relay-defaults.mjs';
import { Updater } from './updater.mjs';
import { LocalAddresses, MAX_ADDRESSES, isPrivate, meshAddress, standInHelper } from './addresses.mjs';
import { UPDATE_PUBLIC_KEY } from './update-key.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const engineOptions = { resourcesPath: app.isPackaged ? process.resourcesPath : path.join(here, '../vendor', `${process.platform}-${process.arch}`) };
const development = !app.isPackaged && process.env.DROPOVPN_DEV === '1';
const uiURL = development ? 'http://127.0.0.1:5173/' : new URL('../dist/index.html', import.meta.url).href;
app.setName('DropoVPN');
if (process.env.DROPOVPN_TEST_DATA && !app.isPackaged) app.setPath('userData', process.env.DROPOVPN_TEST_DATA);
// Isolated development sessions (smoke tests, screenshots) keep the mesh on
// loopback, never announce themselves, and never use the shared relay; the
// screenshot script points them at a local stand-in instead.
const isolated = !!process.env.DROPOVPN_TEST_DATA && !app.isPackaged;
const defaultRelay = !isolated ? DEFAULT_RELAY : process.env.DROPOVPN_TEST_RELAY ? { url: process.env.DROPOVPN_TEST_RELAY, token: process.env.DROPOVPN_TEST_RELAY_TOKEN || '' } : null;
let window, tray, store, vpn, engine, mesh = null, stopping = null, addresses, tunnels, updater, updateTimers = [], updateDismissed = '', updateResult = null, quitting = false;
let importsReady = false, importingFiles = false, windowCrashes = [];
const pendingImports = new Set();
const showWindow = () => { if (window && !window.isDestroyed()) { window.show(); window.focus(); } };
// An unexpected error must not put a dialog in front of a working tunnel, and
// has to stay findable after a restart. Keep the stack beside the app's data.
function recordError(error) {
  const detail = error?.stack || String(error);
  console.error(detail);
  try {
    const file = path.join(app.getPath('userData'), 'errors.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.renameSync(file, file + '.old');
    fs.appendFileSync(file, `${new Date().toISOString()} DropoVPN ${app.getVersion()} ${process.platform}\n${detail}\n\n`, { mode: 0o600 });
  } catch { /* Activity below still shows it. */ }
  try { vpn?.log(`Something went wrong: ${error?.message || error}`, 'warning'); } catch { /* Nothing more can be done about an error here. */ }
}
process.on('uncaughtException', recordError);
process.on('unhandledRejection', recordError);
function queueProfileFiles(files, directory = process.cwd()) {
  for (const filename of files) if (typeof filename === 'string' && !filename.startsWith('-') && path.extname(filename).toLowerCase() === '.ovpn') pendingImports.add(path.resolve(directory, filename));
  if (importsReady) void flushProfileFiles();
}
app.on('open-file', (event, filename) => { event.preventDefault(); queueProfileFiles([filename]); });
queueProfileFiles(process.argv.slice(1));
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, argv, directory) => { queueProfileFiles(argv.slice(1), directory); showWindow(); });
  app.whenReady().then(start).catch(error => { dialog.showErrorBox('DropoVPN could not start', error.message); app.exit(1); });
}

function snapshot() {
  return { profiles: store.list(), settings: store.data.settings, connection: { ...vpn.state }, logs: vpn.logs, engine, platform: process.platform, vaultAvailable: safeStorage.isEncryptionAvailable(), version: app.getVersion(), mesh: meshSnapshot(), tunnels: tunnels.snapshot(), update: { ...updater.state, enabled: store.data.settings.autoUpdate, dismissed: !!updater.state.version && updateDismissed === updater.state.version, result: updateResult } };
}
// Updates are checked automatically only in the installed app (or against a
// test feed), never from a development or test session.
function scheduleUpdates() {
  for (const timer of updateTimers) clearTimeout(timer);
  updateTimers = [];
  if (!store.data.settings.autoUpdate || (!app.isPackaged && !process.env.DROPOVPN_UPDATE_FEED)) return;
  updateTimers.push(setTimeout(() => void updater.check(), 10000), setInterval(() => void updater.check(), 6 * 60 * 60 * 1000));
}
// The mesh key and relay token never leave the main process; the renderer
// sees configuration and live state only.
function meshSnapshot() {
  const config = store.data.mesh, live = mesh?.snapshot();
  return { configured: !!config.encryptedSecret, enabled: config.enabled, deviceName: config.deviceName || defaultDeviceName(), meshIP: config.deviceId ? meshAddress(config.deviceId) : '', lanDiscovery: config.lanDiscovery, sameAddresses: { ...addresses.state }, relayURL: config.relayURL, defaultRelayURL: defaultRelay?.url || '', hasRelayToken: !!config.encryptedRelayToken, services: config.services, port: live?.port ?? null, listenError: live?.listenError || '', relay: live?.relay || { status: 'off', message: '', publicTunnels: false }, peers: live?.peers || [], approved: live?.approved || [], outdated: !!live?.outdated };
}
function publish() {
  if (window && !window.isDestroyed() && !window.webContents.isCrashed()) window.webContents.send('dropovpn:changed', snapshot());
  if (tray) {
    tray.setToolTip(`DropoVPN — ${vpn.state.status}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open DropoVPN', click: showWindow },
      { label: vpn.state.status === 'connected' ? 'Connected' : 'VPN: ' + vpn.state.status, enabled: false },
      { label: 'Disconnect', enabled: !!vpn.session || !!vpn.retryTimer || vpn.state.status === 'credentials-required', click: () => vpn.disconnect() },
      ...(['available', 'ready'].includes(updater.state.status) ? [{ type: 'separator' }, { label: updater.state.status === 'ready' ? 'Restart to update DropoVPN' : `Update to DropoVPN ${updater.state.version}…`, click: showWindow }] : []),
      { type: 'separator' }, { label: 'Quit DropoVPN', click: () => app.quit() }
    ]));
  }
}
function handle(channel, fn) {
  ipcMain.handle('dropovpn:' + channel, async (event, ...args) => {
    const sender = event.senderFrame;
    if (event.sender !== window?.webContents || sender !== window.webContents.mainFrame || sender.url !== uiURL) throw new Error('Untrusted request.');
    try { const value = await fn(...args); publish(); return { ok: true, value }; }
    catch (error) {
      const message = friendlyError(error);
      if (error.message && error.message !== message) vpn.log(error.message, 'warning');
      publish(); return { ok: false, error: message };
    }
  });
}
function id(value) { if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value)) throw new Error('Invalid profile.'); return value; }
function shortId(value) { if (typeof value !== 'string' || !/^[a-f0-9]{16}$/.test(value)) throw new Error('Invalid item.'); return value; }
function label(value, max, message) {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new Error(message);
  return value.trim();
}
const defaultDeviceName = () => os.hostname().replace(/\.local$/i, '').slice(0, 64) || 'This device';
// The saved choice wins, but a chosen engine that has gone missing shouldn't stop connections.
async function findEngine() {
  const custom = store.data.settings.enginePath, found = await detectEngine(custom, engineOptions);
  return found.available || !custom ? found : detectEngine('', engineOptions);
}

// The delayed save only runs for the agent in use, and stopping marks when each device was last seen.
function saveKnown(agent) {
  try { if (agent) store.saveMesh({ known: agent.knownPeers() }); } catch (error) { recordError(error); }
}
let meshWork = Promise.resolve();
function restartMesh({ keepTunnels = false } = {}) {
  // Serialize restarts so quick toggles never leave two agents bound.
  const work = async () => {
    // Read first, so a locked keychain can't take down a mesh that is running.
    const config = store.data.mesh, secrets = config.enabled ? store.meshSecrets() : null;
    if (!keepTunnels) tunnels.stopAll('relay');
    const previous = mesh, carried = keepTunnels ? [...(previous?.exposed.values() || [])] : [];
    // Relay URLs that carry over keep showing as live while the agent stops.
    stopping = previous; mesh = null; await previous?.stop(); stopping = null;
    if (config.encryptedSecret) saveKnown(previous);
    if (secrets) {
      mesh = new MeshAgent({ version: app.getVersion(), secret: secrets.secret, relayToken: secrets.relayToken, relayURL: config.relayURL, identity: secrets.identity, known: config.known, deviceName: config.deviceName || defaultDeviceName(), services: config.services, direct: config.lanDiscovery, lanDiscovery: config.lanDiscovery && !isolated, local: addresses, assigned: config.assigned, approved: secrets.approved, declined: secrets.declined, reserved: () => [vpn.state.remoteIp].filter(Boolean), ...(isolated ? { host: '127.0.0.1', advertise: ['127.0.0.1'] } : {}), log: (message, level) => vpn.log(message, level) });
      // A restart that keeps the relay keeps its public URLs: the new agent asks
      // again for those still live, never one that was stopped in the meantime.
      for (const tunnel of carried) if (tunnel.url && tunnels.list.some(item => item.id === tunnel.id && item.status === 'online')) mesh.exposed.set(tunnel.id, { ...tunnel, online: false, resolve: null, reject: null });
      mesh.on('change', publish);
      const agent = mesh; let saving, remembering;
      mesh.on('approved', () => { if (agent !== mesh) return; try { store.saveMesh({ approved: [...agent.approved], declined: [...agent.declined] }); } catch (error) { recordError(error); } });
      mesh.on('known', known => {
        clearTimeout(remembering);
        remembering = setTimeout(() => { if (agent !== mesh) return; try { store.saveMesh({ known }); } catch (error) { recordError(error); } }, 1000);
        remembering.unref?.();
      });
      mesh.on('assigned', assigned => {
        // Ports can change in bursts, and each save rewrites the whole store.
        clearTimeout(saving);
        saving = setTimeout(() => { if (agent !== mesh) return; try { store.saveMesh({ assigned }); } catch (error) { recordError(error); } }, 1000);
        saving.unref?.();
      });
      await mesh.start();
    }
    publish();
  };
  return (meshWork = meshWork.then(work, work));
}
// Links the renderer may open or copy: forwarded mesh addresses and active public URLs.
function knownLink(value, { open = false } = {}) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('That link is no longer active.');
  const local = value.match(open ? /^(https?):\/\/localhost:(\d+)(?:\/\S*)?$/ : /^(?:(https?):\/\/)?localhost:(\d+)(?:\/\S*)?$/);
  if (local && mesh?.forwardPorts().includes(Number(local[2]))) return value;
  const real = value.match(open ? /^https?:\/\/(\d+\.\d+\.\d+\.\d+:\d+)(?:\/\S*)?$/ : /^(?:https?:\/\/)?(\d+\.\d+\.\d+\.\d+:\d+)(?:\/\S*)?$/);
  if (real && mesh?.realAddresses().includes(real[1])) return value;
  if (tunnels.snapshot().list.some(tunnel => tunnel.url && tunnel.url === value)) return value;
  throw new Error('That link is no longer active.');
}
const COMMON_PORTS = [3000, 3001, 4000, 4200, 4321, 5173, 5174, 8000, 8080, 8081, 8787, 8888, 9000];
async function detectPorts() {
  const skip = new Set([...(mesh?.forwardPorts() || []), ...store.data.mesh.services.filter(service => isLoopback(service.host)).map(service => service.port)]);
  const found = await Promise.all(COMMON_PORTS.filter(port => !skip.has(port)).map(async port => (await inUse(port)) ? port : null));
  return found.filter(Boolean);
}

async function importFiles(filenames) {
  const imported = [], errors = [];
  for (const filename of filenames) {
    try { const parsed = importProfile(filename); imported.push(store.add(path.basename(filename, path.extname(filename)), parsed)); vpn.log(`Imported profile: ${path.basename(filename)}.`); }
    catch (error) { errors.push(`${path.basename(filename)}: ${friendlyError(error)}`); }
  }
  publish();
  if (errors.length) await dialog.showMessageBox(window, { type: 'warning', message: 'Some profiles could not be imported', detail: errors.join('\n\n') });
  return imported;
}
async function flushProfileFiles() {
  if (importingFiles) return;
  importingFiles = true;
  try {
    while (pendingImports.size) {
      const files = [...pendingImports]; pendingImports.clear();
      showWindow(); await importFiles(files);
    }
  } catch (error) { vpn.log(`Profile import failed: ${friendlyError(error)}`, 'error'); }
  finally { importingFiles = false; }
}

async function start() {
  store = new Store(app.getPath('userData'), safeStorage); engine = await findEngine();
  vpn = new VPN({ store }); let vpnServer = null;
  vpn.on('change', () => { publish(); if (vpn.state.remoteIp !== vpnServer) { vpnServer = vpn.state.remoteIp; void mesh?.arrange(); } });
  tunnels = new Tunnels({ getMesh: () => mesh ?? stopping, sharedRelay: defaultRelay?.url, log: (message, level) => vpn.log(message, level) }); tunnels.on('change', publish);
  // Isolated sessions never ask for administrator permission; a test says what the answer would be.
  addresses = new LocalAddresses({ directory: path.join(app.getPath('userData'), 'Addresses'), log: (message, level) => vpn.log(message, level), ...(isolated ? { launch: standInHelper(process.env.DROPOVPN_TEST_ADDRESSES || 'decline') } : {}) });
  addresses.on('change', () => { void mesh?.arrange(); publish(); });
  addresses.enable(store.data.mesh.sameAddresses, { ask: false });
  // A test feed may point elsewhere, but updates still need the release signature.
  updater = new Updater({ version: app.getVersion(), publicKey: UPDATE_PUBLIC_KEY, directory: path.join(app.getPath('userData'), 'Updates'), feed: process.env.DROPOVPN_UPDATE_FEED || undefined, log: (message, level) => vpn.log(message, level) });
  updater.on('change', publish);
  const pending = store.data.update.pending;
  if (pending) {
    updateResult = { ok: pending === app.getVersion(), version: pending };
    // On Windows the install step records each stage; keep its outcome in Activity.
    try { const outcome = fs.readFileSync(path.join(app.getPath('userData'), 'Updates', pending, 'install.log'), 'utf8').split(/\r?\n/).filter(line => /Installer /.test(line)).pop(); if (outcome) vpn.log(`Update: ${outcome.replace(/^\S+ /, '')}`, updateResult.ok ? 'info' : 'warning'); } catch { /* No log on macOS. */ }
    vpn.log(updateResult.ok ? `Updated to DropoVPN ${pending}.` : `DropoVPN ${pending} was not installed. ${process.platform === 'win32' ? 'If the administrator prompt was declined, choose Restart to update again.' : 'Drag the new version from Finder into Applications to finish.'}`, updateResult.ok ? 'info' : 'warning');
    store.data.update.pending = null; store.persist();
  }
  window = new BrowserWindow({ width: 1160, height: 820, minWidth: 900, minHeight: 680, title: 'DropoVPN', backgroundColor: '#f6f7f9', titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden', trafficLightPosition: { x: 22, y: 23 }, ...(process.platform === 'win32' ? { titleBarOverlay: { color: '#f6f7f9', symbolColor: '#333b4b', height: 44 } } : {}), webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => { if (url !== uiURL) event.preventDefault(); });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('close', event => { if (!quitting && store.data.settings.minimizeToTray && tray) { event.preventDefault(); window.hide(); } });
  // A renderer that dies leaves a blank window unless something reloads it.
  window.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || details.reason === 'clean-exit') return;
    vpn.log(`The DropoVPN window stopped unexpectedly (${details.reason}).`, 'warning');
    // Only a loop gives up, so crashes days apart still recover.
    const now = Date.now();
    windowCrashes = windowCrashes.filter(time => now - time < 60000).concat(now);
    if (windowCrashes.length <= 3) void window.loadURL(uiURL).catch(recordError);
    else void dialog.showMessageBox({ type: 'error', message: 'DropoVPN’s window keeps closing.', detail: 'Quit and reopen DropoVPN. Connections keep running until you do.' });
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: 'DropoVPN', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'quit' }] }] : []),
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }, ...(!app.isPackaged ? [{ role: 'toggleDevTools' }] : [])] },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] }
  ]));
  // An inline SVG produces a crisp monochrome tray icon on either platform.
  const traySVG = '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22"><path fill="black" d="M11 1C8 5 4 9 4 13a7 7 0 0014 0c0-4-4-8-7-12zm-1 15l-3-3 1.5-1.5L10 13l4-4 1.5 1.5z"/></svg>';
  let trayImage = nativeImage.createFromDataURL('data:image/svg+xml;base64,' + Buffer.from(traySVG).toString('base64'));
  // Electron nativeImage does not support SVG on every OS. Use a bundled PNG.
  if (trayImage.isEmpty()) trayImage = nativeImage.createFromPath(path.join(here, '../assets/tray.png'));
  trayImage = trayImage.resize({ width: 22, height: 22 }); trayImage.setTemplateImage(process.platform === 'darwin');
  tray = new Tray(trayImage); tray.on('click', showWindow);

  handle('snapshot', () => snapshot());
  handle('import', async () => {
    const selection = await dialog.showOpenDialog(window, { title: 'Import an OpenVPN profile', filters: [{ name: 'OpenVPN profile', extensions: ['ovpn'] }], properties: ['openFile', 'multiSelections'] });
    if (selection.canceled) return [];
    return importFiles(selection.filePaths);
  });
  handle('remove', async value => {
    id(value); const profile = store.profile(value);
    if (vpn.state.profileId === value && !['disconnected', 'error'].includes(vpn.state.status)) throw new Error('Disconnect this profile before removing it.');
    const answer = await dialog.showMessageBox(window, { type: 'question', buttons: ['Cancel', 'Remove profile'], defaultId: 0, cancelId: 0, message: `Remove ${profile.name}?`, detail: 'The imported profile and its saved password will be deleted from DropoVPN.' });
    if (answer.response === 1) store.remove(value);
  });
  handle('forget', value => { store.forget(id(value)); if (vpn.session?.id === value) vpn.session.credentials = null; });
  handle('rename', (value, name) => { if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\r\n\0]/.test(name)) throw new Error('Enter a name between 1 and 80 characters.'); store.profile(id(value)).name = name.trim(); store.persist(); });
  handle('connect', async value => { id(value); engine = await findEngine(); await vpn.connect(value, null, engine); });
  handle('disconnect', () => vpn.disconnect());
  handle('credentials', async value => {
    if (!value || typeof value.username !== 'string' || typeof value.password !== 'string' || typeof value.remember !== 'boolean' || typeof value.privateKey !== 'boolean') throw new Error('Invalid credentials.');
    await vpn.submit(value, engine);
  });
  handle('settings', value => {
    if (!value || typeof value !== 'object') throw new Error('Invalid settings.');
    if (value.launchAtLogin && !app.isPackaged) throw new Error('Install the packaged DropoVPN app before enabling Open at login.');
    if ('launchAtLogin' in value && typeof value.launchAtLogin === 'boolean') app.setLoginItemSettings({ openAtLogin: value.launchAtLogin });
    store.settings(value);
    if ('autoUpdate' in value) scheduleUpdates();
  });
  handle('engine-check', async () => { engine = await findEngine(); return engine; });
  handle('engine-select', async () => {
    const result = await dialog.showOpenDialog(window, { title: 'Select the OpenVPN executable', properties: ['openFile'] });
    if (result.canceled) return;
    const found = await detectEngine(result.filePaths[0], engineOptions);
    if (!found.available) throw new Error('Select an OpenVPN 2.6 or newer executable named openvpn or openvpn.exe.');
    store.data.settings.enginePath = found.path; store.persist(); engine = found;
  });
  handle('help', () => shell.openExternal('https://vpn.samuelnimoh.com/#setup'));
  handle('mesh-create', async () => {
    if (store.data.mesh.encryptedSecret) throw new Error('This device is already in a mesh.');
    // New meshes start on the shared relay, so devices on different networks connect at once.
    store.saveMesh({ secret: randomBytes(32), relayToken: defaultRelay?.token || '', relayURL: defaultRelay?.url || '', enabled: true });
    vpn.log('Created a new device mesh.'); await restartMesh();
  });
  handle('mesh-join', async invite => {
    const { secret, relayURL, relayToken } = parseInvite(invite);
    if (store.data.mesh.encryptedSecret) throw new Error('Leave your current mesh before joining another.');
    store.saveMesh({ secret, relayURL, relayToken, enabled: true });
    vpn.log('Joined a device mesh.'); await restartMesh();
  });
  handle('mesh-leave', async () => {
    const answer = await dialog.showMessageBox(window, { type: 'question', buttons: ['Cancel', 'Leave mesh'], defaultId: 0, cancelId: 0, message: 'Leave this device mesh?', detail: 'Your other devices will lose access to what this device shares, and this device will lose access to theirs. Public URLs on your relay stop too. To come back, join again with an invite.' });
    if (answer.response !== 1) return;
    store.saveMesh({ secret: null, relayToken: '', relayURL: '', enabled: false, services: [], sameAddresses: false, assigned: {}, approved: [], declined: [], known: [] });
    addresses.enable(false); await restartMesh(); vpn.log('Left the device mesh.');
  });
  handle('mesh-invite', () => {
    const secrets = store.meshSecrets();
    if (!secrets) throw new Error('Create or join a mesh first.');
    clipboard.writeText(createInvite({ secret: secrets.secret, relayURL: store.data.mesh.relayURL, relayToken: secrets.relayToken }));
  });
  handle('mesh-settings', async value => {
    if (!value || typeof value !== 'object') throw new Error('Invalid settings.');
    if (!store.data.mesh.encryptedSecret) throw new Error('Create or join a mesh first.');
    const patch = {};
    if ('deviceName' in value) patch.deviceName = label(value.deviceName, 64, 'Enter a device name between 1 and 64 characters.') || defaultDeviceName();
    for (const key of ['enabled', 'lanDiscovery', 'sameAddresses']) if (key in value) { if (typeof value[key] !== 'boolean') throw new Error('Invalid setting.'); patch[key] = value[key]; }
    if ('relayURL' in value) {
      patch.relayURL = validateRelayURL(value.relayURL);
      const token = validateRelayToken(value.relayToken || '');
      // An empty token field keeps the saved token for the same relay only, so a
      // token is never sent to a different host. Clearing the address removes both.
      const sameHost = !!store.data.mesh.relayURL && !!patch.relayURL && new URL(store.data.mesh.relayURL).host === new URL(patch.relayURL).host;
      if (!patch.relayURL) patch.relayToken = ''; else if (token) patch.relayToken = token;
      else if (defaultRelay && patch.relayURL === defaultRelay.url) patch.relayToken = defaultRelay.token;
      else if (!store.data.mesh.encryptedRelayToken || !sameHost) throw new Error('Enter the access token for this relay.');
      // Saving the same relay again changes nothing, so nothing needs to restart.
      if (patch.relayURL === store.data.mesh.relayURL && (!patch.relayToken || patch.relayToken === store.meshSecrets().relayToken)) { delete patch.relayURL; delete patch.relayToken; }
    }
    store.saveMesh(patch);
    if ('sameAddresses' in patch) { addresses.enable(patch.sameAddresses); void mesh?.arrange(); }
    if ('deviceName' in patch) mesh?.update({ deviceName: store.data.mesh.deviceName });
    if (['enabled', 'relayURL', 'relayToken'].some(key => key in patch)) await restartMesh();
    else if ('lanDiscovery' in patch) await restartMesh({ keepTunnels: true });
  });
  handle('mesh-share', value => {
    const services = store.data.mesh.services;
    if (!store.data.mesh.encryptedSecret) throw new Error('Create or join a mesh first.');
    if (!value || typeof value !== 'object') throw new Error('Invalid address.');
    const target = parseTarget(value.target), name = label(value.name, 64, 'Enter a name up to 64 characters.');
    if (services.length >= MAX_SERVICES) throw new Error(`You can share up to ${MAX_SERVICES} addresses.`);
    if (services.some(service => service.port === target.port && (service.host === target.host || (isLoopback(service.host) && isLoopback(target.host))))) throw new Error('This address is already shared.');
    // Sharing a forwarded address would send other devices back to themselves.
    if ((isLoopback(target.host) && mesh?.forwardPorts().includes(target.port)) || mesh?.realAddresses().includes(target.address)) throw new Error('That address opens another device’s address. Share it from that device instead.');
    const service = { id: randomBytes(8).toString('hex'), name: name || `Port ${target.port}`, host: target.host, port: target.port, protocol: target.protocol, ...(target.path ? { path: target.path } : {}) };
    store.saveMesh({ services: [...services, service] }); mesh?.update({ services: store.data.mesh.services });
    vpn.log(`Sharing ${service.name} (${target.address}) with your mesh.`);
  });
  handle('mesh-unshare', value => {
    shortId(value);
    store.saveMesh({ services: store.data.mesh.services.filter(service => service.id !== value) }); mesh?.update({ services: store.data.mesh.services });
  });
  handle('mesh-detect', () => window.isVisible() ? detectPorts() : null);
  handle('mesh-addresses-retry', () => addresses.retry());
  handle('mesh-address', async value => {
    if (!value || typeof value !== 'object' || typeof value.peerId !== 'string' || !isPrivate(value.ip) || typeof value.open !== 'boolean') throw new Error('Invalid address.');
    const { peerId, ip, open } = value, agent = mesh;
    if (open) {
      if (!agent?.asks(peerId, ip)) throw new Error('That address can’t open here right now.');
      if (agent.approved.size >= MAX_ADDRESSES) throw new Error(`You can open up to ${MAX_ADDRESSES} addresses here.`);
      const name = agent.peers.get(peerId).name;
      const answer = await dialog.showMessageBox(window, { type: 'warning', buttons: ['Cancel', `Open ${ip} here`], defaultId: 0, cancelId: 0, message: `Open ${ip} through ${name}?`, detail: `On this device, ${ip} will lead to what ${name} (mesh IP ${meshAddress(peerId)}) shares, on every port. Anything else at that address stops being reachable from here until you switch back to localhost.` });
      // The answer may come after that device stopped sharing the address.
      if (answer.response !== 1 || agent !== mesh || !agent.asks(peerId, ip)) return;
    }
    agent?.approve(peerId, ip, open);
  });
  handle('report-error', value => {
    if (typeof value !== 'string' || !value) throw new Error('Invalid report.');
    recordError({ stack: value.slice(0, 8000), message: value.split('\n')[0].slice(0, 200) });
  });
  handle('tunnel-start', value => {
    if (!value || typeof value !== 'object' || typeof value.provider !== 'string' || typeof value.target !== 'string') throw new Error('Invalid public URL.');
    return tunnels.start({ provider: value.provider, target: value.target, name: value.name ?? '' });
  });
  handle('tunnel-stop', value => tunnels.stop(shortId(value)));
  handle('tunnel-tools', () => tunnels.refresh());
  handle('update-check', () => { updateDismissed = ''; return updater.check({ manual: true }); });
  handle('update-download', () => updater.download());
  handle('update-dismiss', () => { updateDismissed = updater.state.version || ''; });
  handle('update-result-dismiss', () => { updateResult = null; });
  handle('update-notes', () => { if (/^https:\/\/github\.com\/samnimoh\/dropovpn\/releases\//.test(updater.state.notes || '')) return shell.openExternal(updater.state.notes); });
  handle('update-install', async () => {
    if (updater.state.status !== 'ready') throw new Error('Download the update first.');
    if (!['disconnected', 'error'].includes(vpn.state.status) && !updater.state.manual) {
      const answer = await dialog.showMessageBox(window, { type: 'question', buttons: ['Cancel', 'Restart and update'], defaultId: 1, cancelId: 0, message: `Install DropoVPN ${updater.state.version} now?`, detail: 'Your VPN will disconnect while DropoVPN restarts. Reconnect when it reopens.' });
      if (answer.response !== 1) return;
    }
    const version = updater.state.version;
    if (!updater.install()) return;
    store.data.update.pending = version; store.persist();
    setTimeout(() => app.quit(), 300);
  });
  handle('open-link', value => shell.openExternal(knownLink(value, { open: true })));
  handle('copy-link', value => clipboard.writeText(knownLink(value)));
  handle('clear-logs', () => { vpn.logs = []; });
  await window.loadURL(uiURL); publish();
  void restartMesh().catch(error => vpn.log(`Device mesh could not start: ${error.message}`, 'error'));
  void tunnels.refresh();
  scheduleUpdates();
  importsReady = true; await flushProfileFiles();
  powerMonitor.on('resume', () => { vpn.resume(); mesh?.refresh(); });
  app.on('activate', showWindow);
}

app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault(); quitting = true;
  tunnels?.stopAll();
  Promise.allSettled([vpn?.disconnect(), mesh?.stop()]).finally(() => { saveKnown(mesh); addresses?.stop(); tray?.destroy(); tray = null; app.quit(); });
});
// With Keep running in the background on, the window only hides. Reaching this
// means it really closed, and an app with no window has nothing left to show.
app.on('window-all-closed', () => app.quit());
