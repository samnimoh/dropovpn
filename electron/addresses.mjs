import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { friendlyError } from './errors.mjs';

// A device can only listen on an IP it holds. To open a shared 192.168.1.20:8080
// under that same address, this device adds the IP to its loopback interface,
// which takes administrator permission. A small helper does only that. It runs
// only as long as DropoVPN does, and removes what it added when it exits.
export const MAX_ADDRESSES = 64;
const MAX_REQUEST = MAX_ADDRESSES * 16 + 512;
const OCTET = '(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
// Only private and shared address space: a mesh member can never make this
// device shadow a public address. The helper applies the same pattern itself.
export const PRIVATE_IPV4 = `(10\\.${OCTET}|172\\.(1[6-9]|2[0-9]|3[01])|192\\.168|100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))\\.${OCTET}\\.${OCTET}`;
const privateAddress = new RegExp(`^${PRIVATE_IPV4}$`);
export const isPrivate = value => typeof value === 'string' && privateAddress.test(value);
// A leading zero would make these octal to other software, so it is refused.
export const isIPv4 = value => typeof value === 'string' && /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(value) && value.split('.').every(part => Number(part) <= 255);
export const number = address => address.split('.').reduce((value, part) => (value << 8 | Number(part)) >>> 0, 0);
export const dotted = value => [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
export const inMeshRange = value => isIPv4(value) && ((number(value) & 0xffc00000) >>> 0) === 0x64400000;
export const sameSubnet = (a, b, netmask) => ((number(a) & number(netmask)) >>> 0) === ((number(b) & number(netmask)) >>> 0);

// A port shared from a device has no address of its own, so it opens at the
// device's mesh IP: stable, the same on every device, and in space that LANs
// rarely use. A device's real IP can't stand in for it, because pointing that
// IP at loopback would cut off the direct connection to the device itself.
export function meshAddress(deviceId) {
  const hash = createHash('sha256').update('dropovpn mesh ip ' + deviceId).digest();
  return dotted((0x64400000 | (hash.readUInt16BE(0) & 0x3f) << 16 | hash[2] << 8 | (1 + hash[3] % 254)) >>> 0);
}

const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const psQuote = value => "'" + String(value).replaceAll("'", "''") + "'";
const encoded = value => Buffer.from(value, 'utf16le').toString('base64');

// The list lives in a folder any app running as this user can write to, so the
// helper acts only on a list signed by this run of DropoVPN, and never goes back
// to an older one. The private key exists only in memory, one for each helper.
export function signedRequest(privateKey, count, addresses) {
  const body = Buffer.from([count, ...addresses].map(line => line + '\n').join(''));
  return Buffer.concat([Buffer.from(sign('sha256', body, privateKey).toString('base64') + '\n'), body]);
}

// The state file lists what is on loopback right now, in a folder only root can
// write to, so a helper that was killed outright is cleaned up after by the next.
// A read that stalls is given up on, so the helper always gets back to noticing
// that DropoVPN has gone. An address already on loopback was put there by someone
// else, so it is theirs to keep: it is used but never recorded or removed.
export function macHelper({ parent, request, pending, publicKey, ifconfig = '/sbin/ifconfig', state = '/var/run/dropovpn-aliases', head = '/usr/bin/head' }) {
  return `umask 077
parent=${Number(parent)}; request=${shellQuote(request)}; pending=${shellQuote(pending)}; ifconfig=${shellQuote(ifconfig)}; state=${shellQuote(state)}; head=${shellQuote(head)}; key=${shellQuote(publicKey.export({ type: 'spki', format: 'pem' }))}
applied=' '; saved=' '; wanted=''; seen=0
started=$(/bin/ps -o lstart= -p "$parent")
work=$(/usr/bin/mktemp -d /tmp/dropovpn.XXXXXX) || exit 1
cleanup() { for ip in $applied; do "$ifconfig" lo0 -alias "$ip" >/dev/null 2>&1; done; /bin/rm -rf "$work" "$state"; }
trap cleanup EXIT
trap 'exit 0' HUP INT TERM
/usr/bin/printf '%s\n' "$key" > "$work/key"
fetch() {
  "$head" -c ${MAX_REQUEST} "$request" > "$work/copy" 2>/dev/null &
  reader=$!
  for tick in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do kill -0 "$reader" 2>/dev/null || break; /bin/sleep 0.1; done
  { kill "$reader"; wait "$reader"; } 2>/dev/null
}
verify() {
  /usr/bin/sed -n 1p "$work/copy" | /usr/bin/openssl base64 -d -A > "$work/signature" 2>/dev/null
  /usr/bin/sed 1d "$work/copy" > "$work/body"
  /usr/bin/openssl dgst -sha256 -verify "$work/key" -signature "$work/signature" "$work/body" >/dev/null 2>&1 || return
  count=$(/usr/bin/sed -n 1p "$work/body")
  case "$count" in ''|*[!0-9]*) return ;; esac
  [ "$count" -gt "$seen" ] || return
  seen=$count
  wanted=$(LC_ALL=C /usr/bin/grep -aE '^${PRIVATE_IPV4}$' "$work/body" | /usr/bin/sort -u | /usr/bin/tr '\n' ' ')
}
if [ -f "$state" ]; then
  for ip in $(LC_ALL=C /usr/bin/grep -aE '^${PRIVATE_IPV4}$' "$state"); do "$ifconfig" lo0 -alias "$ip" >/dev/null 2>&1; done
  /bin/rm -f "$state"
fi
/bin/rm -f "$pending"
while [ -n "$started" ] && [ -f "$request" ] && [ "$(/bin/ps -o lstart= -p "$parent")" = "$started" ]; do
  fetch
  /usr/bin/cmp -s "$work/copy" "$work/read" || { /bin/cp "$work/copy" "$work/read"; verify; }
  kept=' '
  for ip in $applied; do
    case " $wanted " in *" $ip "*) kept="$kept$ip " ;; *) "$ifconfig" lo0 -alias "$ip" >/dev/null 2>&1 ;; esac
  done
  applied=$kept
  for ip in $wanted; do
    case "$ip" in *[!0-9.]*) continue ;; esac
    case "$applied" in *" $ip "*) continue ;; esac
    "$ifconfig" lo0 2>/dev/null | /usr/bin/grep -qF "inet $ip " && continue
    "$ifconfig" lo0 alias "$ip" netmask 255.255.255.255 >/dev/null 2>&1 && applied="$applied$ip "
  done
  if [ "$applied" != "$saved" ]; then /usr/bin/printf '%s\n' $applied > "$state"; saved=$applied; fi
  /bin/sleep 1
done
`;
}

export function windowsHelper({ parent, request, publicKey, netsh = '', state = 'HKLM:\\SOFTWARE\\DropoVPN' }) {
  const { n, e } = publicKey.export({ format: 'jwk' }), base64 = value => Buffer.from(value, 'base64url').toString('base64');
  // Interface 1 is the loopback pseudo-interface on every Windows install.
  // store=active keeps the addresses out of the saved configuration, so a
  // crash or power cut leaves nothing behind after a restart. What is on
  // loopback right now is kept where only an administrator can write, so a
  // helper that was killed outright is cleaned up after by the next. Holding
  // DropoVPN's process handle means a reused process id can't pass for it.
  return `$ErrorActionPreference='Continue'
$env:PSModulePath=(Join-Path $PSHOME 'Modules')+';'+$env:PSModulePath
Import-Module Microsoft.PowerShell.Utility,Microsoft.PowerShell.Management
$request=${psQuote(request)}; $parent=Get-Process -Id ${Number(parent)} -ErrorAction SilentlyContinue; $null=$parent.Handle; $netsh=${netsh ? psQuote(netsh) : "Join-Path ([Environment]::SystemDirectory) 'netsh.exe'"}; $state=${psQuote(state)}
$rsa=New-Object System.Security.Cryptography.RSACryptoServiceProvider
$rsa.FromXmlString('<RSAKeyValue><Modulus>${base64(n)}</Modulus><Exponent>${base64(e)}</Exponent></RSAKeyValue>')
$applied=New-Object 'System.Collections.Generic.HashSet[string]'; $wanted=@(); $seen=[uint64]0; $saved=''
function Read-Request {
  try {
    if ((Get-Item -LiteralPath $request).Length -gt ${MAX_REQUEST}) { return }
    $bytes=[IO.File]::ReadAllBytes($request); $split=[Array]::IndexOf($bytes,[byte]10)
    if ($split -lt 0) { return }
    $body=New-Object byte[] ($bytes.Length-$split-1); [Array]::Copy($bytes,$split+1,$body,0,$body.Length)
    if (-not $rsa.VerifyData($body,'SHA256',[Convert]::FromBase64String([Text.Encoding]::ASCII.GetString($bytes,0,$split)))) { return }
    $lines=[Text.Encoding]::ASCII.GetString($body).Split([char]10); $count=[uint64]$lines[0]
    if ($count -le $script:seen) { return }
    $script:seen=$count; $script:wanted=@($lines | Where-Object { $_ -cmatch '^${PRIVATE_IPV4}$' } | Sort-Object -Unique)
  } catch { }
}
function Save-Applied {
  $now=@($applied) -join ' '
  if ($now -eq $script:saved) { return }
  if (-not (Test-Path -LiteralPath $state)) { New-Item -Path $state -Force | Out-Null }
  Set-ItemProperty -LiteralPath $state -Name Aliases -Value $now; $script:saved=$now
}
try {
  $left=(Get-ItemProperty -LiteralPath $state -Name Aliases -ErrorAction SilentlyContinue).Aliases
  foreach ($ip in @("$left".Split(' ') | Where-Object { $_ -cmatch '^${PRIVATE_IPV4}$' })) { & $netsh interface ipv4 delete address 1 $ip | Out-Null }
  while ((Test-Path -LiteralPath $request -PathType Leaf) -and $parent -and -not $parent.HasExited) {
    Read-Request
    foreach ($ip in @($applied)) { if ($wanted -notcontains $ip) { & $netsh interface ipv4 delete address 1 $ip | Out-Null; [void]$applied.Remove($ip) } }
    foreach ($ip in $wanted) { if (-not $applied.Contains($ip)) { & $netsh interface ipv4 add address 1 $ip 255.255.255.255 store=active | Out-Null; if ($LASTEXITCODE -eq 0) { [void]$applied.Add($ip) } } }
    Save-Applied
    Start-Sleep -Seconds 1
  }
} finally {
  foreach ($ip in @($applied)) { & $netsh interface ipv4 delete address 1 $ip | Out-Null }
  $applied.Clear(); Save-Applied
}`;
}

// Nothing from the app's environment should reach a shell that runs as root.
export const APPLE_ENV = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8' };
const ELEVATE = ' with administrator privileges with prompt "DropoVPN needs permission to open shared addresses on this device."';
export function runApple(script, elevate = ELEVATE) {
  const child = spawn('/usr/bin/osascript', ['-'], { stdio: ['pipe', 'pipe', 'pipe'], env: APPLE_ENV });
  child.stdin.on('error', () => {});
  child.stdin.end(`with timeout of 2147483647 seconds\ndo shell script ${JSON.stringify(script)}${elevate}\nend timeout`);
  return child;
}

// What's run as administrator stays short, because the system may cut off a long
// command line on the way through the prompt. It reads the helper from this
// user's folder into memory and runs it only if it's exactly the script meant.
export const windowsBootstrap = ({ file, script }) => `$b=[IO.File]::ReadAllBytes(${psQuote(file)});if([Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($b)) -cne '${createHash('sha256').update(script).digest('base64')}'){exit 1};. ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString($b)))`;

// Permission having been given is the signal, and it's sent from here: an
// administrator must never delete a path in a folder this user can swap for a
// link to somewhere else.
export const windowsStarter = ({ powershell, pending, helper }) => `$ErrorActionPreference='Stop'; try { $p=Start-Process -FilePath ${psQuote(powershell)} -Verb RunAs -WindowStyle Hidden -ArgumentList @('-NoProfile','-NonInteractive','-EncodedCommand','${encoded(helper)}') -PassThru } catch { exit 1223 }; $null=$p.Handle; Remove-Item -LiteralPath ${psQuote(pending)} -Force -ErrorAction SilentlyContinue; $p.WaitForExit(); exit $p.ExitCode`;

export function startHelper({ parent, request, pending, publicKey, platform = process.platform }) {
  if (platform === 'darwin') return runApple(macHelper({ parent, request, pending, publicKey }));
  if (platform !== 'win32') throw new Error('Opening addresses at their own IP works on macOS and Windows.');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = windowsHelper({ parent, request, publicKey }), file = path.join(path.dirname(request), 'helper');
  fs.writeFileSync(file, script, { mode: 0o600 });
  const starter = windowsStarter({ powershell, pending, helper: windowsBootstrap({ file, script }) });
  return spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded(starter)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

// Stands in for the helper in isolated sessions, which never ask for permission.
export const standInHelper = answer => ({ pending }) => {
  const child = new EventEmitter();
  setTimeout(() => { if (answer === 'approve') fs.rmSync(pending, { force: true }); else child.emit('close', 1223); }, 50);
  return child;
};

export class LocalAddresses extends EventEmitter {
  constructor({ directory, parent = process.pid, launch = startHelper, interfaces = os.networkInterfaces, poll = 500, log = () => {} }) {
    super(); Object.assign(this, { directory, parent, launch, interfaces, poll, log });
    // A random name, because the Mac helper deletes this file as administrator.
    this.request = path.join(directory, 'request'); this.pending = path.join(directory, `pending-${randomUUID()}`);
    this.state = { enabled: false, status: 'off', message: '' }; this.wanted = []; this.helper = null; this.timer = null; this.seen = '';
  }
  update(patch) { Object.assign(this.state, patch); this.emit('change'); }
  // Choosing the setting asks for permission straight away. Restoring it at
  // startup waits until a shared address actually needs it.
  enable(enabled, { ask = true } = {}) {
    if (enabled === this.state.enabled) return;
    if (!enabled) { this.halt(); this.update({ enabled: false, status: 'off', message: '' }); return; }
    this.update({ enabled: true, status: 'idle', message: '' });
    if (ask || this.wanted.length) this.start();
  }
  retry() { if (this.state.enabled && !this.helper) { this.update({ status: 'idle', message: '' }); this.start(); } }
  want(addresses) {
    const next = [...new Set(addresses)].filter(isPrivate).slice(0, MAX_ADDRESSES).sort();
    if (next.join() === this.wanted.join()) return;
    this.wanted = next; this.unsent = true;
    if (this.helper) this.send();
    else if (this.state.enabled && this.state.status === 'idle' && next.length) this.start();
  }
  present(address) { return isPrivate(address) && Object.values(this.interfaces()).flat().some(item => item?.internal && item.family === 'IPv4' && item.address === address); }
  // An address someone added by hand is theirs, not one of these.
  active(address) { return this.state.status === 'ready' && this.wanted.includes(address) && this.present(address); }
  write() {
    const temporary = `${this.request}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, signedRequest(this.signer, ++this.count, this.wanted), { mode: 0o600 });
    fs.renameSync(temporary, this.request);
    this.unsent = false; this.unsendable = false;
  }
  // Windows refuses the swap while the helper has the list open, so check() tries again.
  send() {
    if (!this.unsent) return;
    try { this.write(); }
    catch (error) { if (!this.unsendable) this.log(`Could not update shared addresses: ${error.message}`, 'warning'); this.unsendable = true; }
  }
  start() {
    if (this.helper) return;
    let child, output = '';
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      this.signer = privateKey; this.count = 0;
      this.write(); fs.writeFileSync(this.pending, '', { mode: 0o600 });
      child = this.launch({ parent: this.parent, request: this.request, pending: this.pending, publicKey });
    } catch (error) { this.halt(); this.update({ status: 'failed', message: friendlyError(error) }); return; }
    this.helper = child;
    this.update({ status: 'waiting', message: 'Waiting for administrator permission…' });
    child.stdout?.resume();
    child.stderr?.on('data', bytes => { output = (output + bytes).slice(-2000); });
    child.once('error', error => this.ended(child, null, error.message));
    child.once('close', code => this.ended(child, code, output));
    this.timer = setInterval(() => this.check(), this.poll); this.timer.unref?.();
  }
  check() {
    this.send();
    if (this.state.status === 'waiting' && !fs.existsSync(this.pending)) { this.log('Shared addresses can now open at their own IP here.'); this.update({ status: 'ready', message: '' }); }
    const seen = this.wanted.filter(address => this.active(address)).join();
    if (seen !== this.seen) { this.seen = seen; this.emit('change'); }
  }
  ended(child, code, output) {
    if (this.helper !== child) return;
    const declined = code === 1223 || /User canceled|-128|-60007/.test(output), wasReady = this.state.status === 'ready';
    this.halt();
    if (!this.state.enabled) return;
    if (declined) this.update({ status: 'declined', message: 'Administrator permission was declined, so shared addresses stay on localhost.' });
    else this.update({ status: 'failed', message: wasReady ? 'The address helper stopped, so shared addresses went back to localhost.' : 'Shared addresses could not be added to this device.' });
    this.log(this.state.message, 'warning');
  }
  // The helper notices that its list is gone, removes what it added and exits.
  halt() {
    const child = this.helper;
    clearInterval(this.timer); this.timer = null; this.helper = null; this.seen = ''; this.signer = null;
    try { fs.rmSync(this.directory, { recursive: true, force: true }); } catch { /* The helper still exits when DropoVPN does. */ }
    child?.kill?.(); // A prompt still on screen goes with it.
  }
  stop() { this.halt(); this.state.status = this.state.enabled ? 'idle' : 'off'; }
}
