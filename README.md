# DropoVPN

An open-source desktop app for macOS and Windows that brings three things together:

- **VPN:** an OpenVPN client with automatic reconnection and an encrypted, per-profile saved password.
- **Device mesh:** links your own devices, so a local address like `localhost:3000` on one opens on the others. Traffic between them is end-to-end encrypted.
- **Public URLs:** gives a local web app a link anyone can open, through Cloudflare, ngrok or your own relay.

The interface uses React and TypeScript; the Electron main process manages OpenVPN, the mesh and credential storage.

**[Visit the download website](https://vpn.samuelnimoh.com)** · [Download the public preview](https://github.com/samnimoh/dropovpn/releases/tag/v0.5.0) · [Report an issue](https://github.com/samnimoh/dropovpn/issues) · [MIT license](LICENSE)

![DropoVPN connection screen with example profiles, and Device mesh and Public URLs in the sidebar](website/assets/screenshots/connection.png)

## Downloads

| Platform | Installer | Architecture |
| --- | --- | --- |
| macOS | [DMG](https://github.com/samnimoh/dropovpn/releases/download/v0.5.0/DropoVPN-0.5.0-mac-arm64.dmg) · [ZIP](https://github.com/samnimoh/dropovpn/releases/download/v0.5.0/DropoVPN-0.5.0-mac-arm64.zip) | Apple Silicon / ARM64 |
| Windows | [Installer](https://github.com/samnimoh/dropovpn/releases/download/v0.5.0/DropoVPN-0.5.0-win-x64.exe) | Intel / AMD x64 |

[Release notes](https://github.com/samnimoh/dropovpn/releases/tag/v0.5.0) · [SHA-256 checksums](https://github.com/samnimoh/dropovpn/releases/download/v0.5.0/SHA256SUMS.txt)

**Version 0.5.0 is an unsigned public preview.** macOS notarization is not included, so the first time you open DropoVPN, macOS says it could not verify the app. Choose **Done**, then open **System Settings → Privacy & Security** and choose **Open Anyway** next to DropoVPN. Windows SmartScreen may ask you to choose **More info → Run anyway**. The installers include the OpenVPN runtime. Windows setup installs the signed TAP-Windows6 network driver and requires administrator permission. Live VPN routing and reconnection still require testing with your own server. There is no Intel Mac installer in this release.

DropoVPN is a client, not a VPN service. OpenVPN is included: macOS uses the engine inside the app; Windows installs the official OpenVPN engine and signed TAP-Windows6 driver in the same setup flow. Bring a working `.ovpn` profile. There is no kill switch; traffic is not blocked during reconnection.

The device mesh and public URLs work with or without a VPN connection, and need no administrator permission unless you choose to [open addresses at their own IP](#opening-an-address-at-its-own-ip). When your devices can't reach each other directly, the app connects them through the DropoVPN relay at `dropovpn.samuelnimoh.com`. The relay is a background service the app talks to, not a web page; the download website is [vpn.samuelnimoh.com](https://vpn.samuelnimoh.com).

## Screenshots

Screenshots show the actual desktop app with synthetic example data: example profiles, example devices meshed on one computer, and an example public URL. No real server, certificate, password, VPN connection, relay or public URL is included.

<details>
<summary>Device mesh</summary>

![DropoVPN device mesh with one device connected directly and sharing two local addresses, and one device offline](website/assets/screenshots/mesh.png)

</details>

<details>
<summary>Public URLs</summary>

![DropoVPN public URLs with a live example Cloudflare quick tunnel for localhost:5173](website/assets/screenshots/public-urls.png)

</details>

<details>
<summary>VPN profiles</summary>

![DropoVPN profile management](website/assets/screenshots/profiles.png)

</details>

<details>
<summary>Preferences and engine setup</summary>

![DropoVPN preferences](website/assets/screenshots/settings.png)

</details>

## Run locally

Use Node.js 24 or newer.

```sh
npm ci
npm start
```

For development with hot reload:

```sh
npm run dev
```

Downloaded installers include OpenVPN 2.7.8. No Homebrew or separate OpenVPN installer is needed for normal use. macOS requires version 13 or later; Windows builds target x64 PCs. A system administrator prompt is still required when starting a tunnel.

For **development from source**, either build the bundled runtime or use an existing OpenVPN Community 2.6+ installation:

- **macOS:** `brew install openvpn`. DropoVPN checks the standard Apple Silicon and Intel Homebrew locations. You can also select an executable in Settings.
- **Windows:** install [OpenVPN Community](https://openvpn.net/community-downloads/) including its network driver. The default path is `C:\Program Files\OpenVPN\bin\openvpn.exe`.

Open **Import profile**, choose your `.ovpn` file, select the profile, and connect. Enter your VPN username/password and leave **Remember me on this device** checked to reuse them after reconnecting or restarting the app. Approve the operating system's administrator prompt to create the tunnel. The VPN password and your computer's administrator password are separate.

You can also open a profile with DropoVPN from Finder/Explorer or pass the `.ovpn` path to the application. Importing a file never connects automatically.

Older exports using `ignore-unknown-option block-outside-dns` are accepted. The Windows DNS option is retained on Windows and omitted on macOS. Profiles specifying only an AES-CBC `cipher` are migrated to an explicit data-cipher list (modern ciphers first) and matching legacy fallback for OpenVPN 2.6+. Existing `data-ciphers` policies and explicit fallbacks are respected.

Closing the window keeps the application in the menu bar/system tray by default. **Quit DropoVPN** disconnects the tunnel. Change this behavior in Settings.

## Behavior

- Imports multiple profiles, including embedded certificates and adjacent certificate files. Profiles can be renamed or removed.
- Encrypts profile material and optional saved credentials with Electron `safeStorage`: macOS Keychain-backed encryption or Windows DPAPI. There is no plaintext storage fallback. Windows DPAPI protects against other users, not all applications running as the same user.
- Keeps unsaved credentials in the main process only for the current connection session. Private-key passphrases are session-only.
- Uses OpenVPN's management channel to supply credentials on initial authentication, renegotiation and network reconnection.
- Configures keepalive, unlimited connection attempts and exponential retry delays capped at 30 seconds. Resuming the computer requests a fresh connection. Unexpected engine termination after a successful connection can restart the engine with backoff; administrator permission may be requested again. Fatal configuration failures or declined elevation require manual retry.
- Pauses on rejected credentials so a bad password is not repeatedly submitted. A manual disconnect or quit cancels reconnection.
- Shows tunnel status, session duration, VPN address, byte counters and a bounded in-memory activity log. Counters are OpenVPN's engine counters, not billing or application traffic totals.
- Adds and removes a per-tunnel macOS DNS resolver for pushed `dhcp-option DNS` servers. Windows networking/DNS configuration is handled by OpenVPN and its installed driver.
- Writes unexpected errors to `errors.log` in the app's data folder and lists them in **Activity**, instead of interrupting you with a dialog. If the window crashes, it reloads on its own.

## Device mesh

The device mesh works like a private network for your own devices, at the level of addresses rather than whole machines. Each device chooses what to share: a local port (`3000`), a local address (`localhost:5173`), or something on its network (`http://192.168.1.20:8080`, `tcp://localhost:5432`). Every other device in the mesh then opens it on its **own** `localhost`, using the same port when it is free and another port when it is not. Because the request arrives on `localhost`, development servers that only listen on loopback or check the `Host` header work without changes. Any TCP service works, including web apps, WebSockets, APIs and databases. A path typed with a web address, such as `http://localhost:3000/docs`, stays on the link other devices open. A link that leads to another computer on your own network opens at its address alone.

1. On the first device, open **Device mesh** and choose **Create a mesh**.
2. Choose **Copy invite**, send the invite to yourself, and choose **Join with an invite** on each other device.
3. Share addresses under **Shared from this device**. Other devices list them with **Open** and **Copy** links.

A device you have seen stays listed while it is offline, including after a restart, and DropoVPN tries the addresses it last gave. It drops off the list 30 days after you last saw it. Devices need to be on matching versions: one from 0.4.2 or earlier can't connect to a newer one, and **Device mesh** says so when it tries.

### Opening an address at its own IP

Turn on **Open addresses at their own IP** under **Device mesh** to use a shared address as it was shared, instead of through `localhost`. The `localhost` link keeps working either way, and this setting is off until you choose it. The sharing device needs a version of DropoVPN with this setting too, because older versions don't say which IP they share.

- **A shared port or hostname** such as `3000` has no IP to reuse, so it opens at the sharing device's mesh IP: a stable address in `100.64.0.0/10`, the same on every device, shown beside the link. This needs nothing more from you, unless something suggests that address already leads somewhere from your device. Then it's your choice, as for a shared IP.
- **A shared IP** such as `10.10.16.49` opens at that same `10.10.16.49` on every device in the mesh that has this setting on. Each device tries its own network first: if `10.10.16.49` answers there, for example on the office network or through your VPN, the device goes straight to it and adds nothing. If it doesn't, the device reaches it through the mesh. Then, on that device, the IP leads to the device that shares it on every port, so anything else at that IP can't be reached from there. **Use localhost** beside it switches one device back, and that device keeps the choice until you choose **Open at 10.10.16.49** again, past a warning, or the IP stops being shared. **Mesh settings** lists addresses you opened again this way, so you can undo one while its device is away. When a device moves to another network it checks again, so an IP that is real there is used there.

An address shared without a port means port 80, so `10.10.16.49` opens at `http://10.10.16.49`. Each port is its own share.

A computer can only listen on addresses it holds, so DropoVPN adds these to its loopback interface, which takes administrator permission. Turning the setting on asks straight away; after a restart, it asks when an address first needs it. That is one prompt each time DropoVPN runs. If you decline, addresses stay on `localhost` and **Try again** asks again. A small helper keeps the addresses in place until DropoVPN quits, then removes them, so nothing stays in your network settings. If the helper itself is ever killed, the next one removes what it left. An address that was already on the loopback interface stays where it is.

On a Mac, ordinary apps can't listen on a port below 1024 at a single address. For those ports DropoVPN listens on every address and accepts only connections to an opened IP from your own device.

Only private addresses open this way, and up to 64 at once. An address stays on `localhost`, with the reason beside it, when it is a public IP, when it is this device's own address, when it is on this device's own network but doesn't answer there, when the sharing device can be reached at it directly, or when this device needs it for another device, its relay, its DNS server or its VPN. When it already answers from your device, DropoVPN shows it as it is, marked as reached on your own network, and adds nothing.

Two things differ from `localhost`. Browsers treat only `localhost` and HTTPS as secure, so features such as service workers or camera access need the `localhost` link. The app also sees the IP in its `Host` header, and a server that accepts only specific hosts may refuse it.

### How devices connect

Devices connect in two ways:

- **Directly** when they can reach each other: the same Wi-Fi or LAN, or the same OpenVPN network when your server allows client-to-client traffic. Devices on a local network find each other with signed UDP announcements on port 47821 and connect on TCP port 47820 (or another free port). Your operating system may ask you to allow incoming connections. Turning off **Find devices on this network** stops both the announcements and the listener, leaving the relay as the only path.
- **Through a relay** when they cannot, for example a laptop on mobile data and a desktop at home. New meshes use the shared DropoVPN relay at `wss://dropovpn.samuelnimoh.com`, so this works without any setup; you can switch to [your own relay](#self-hosted-relay) or turn relaying off under **Device mesh → Relay**. Once two relayed devices learn they can reach each other directly, new connections switch to the direct path.

Every connection between devices is encrypted end to end. A mesh shares one 32-byte key held in the invite. Each session uses ephemeral X25519 keys mixed with that key through HKDF-SHA256, and AES-256-GCM records, so a relay forwards traffic it cannot read and recorded traffic stays private even if the key leaks later. Credit-based flow control limits how much data either side buffers per connection. Each device also has its own Ed25519 key. Its device ID is a hash of the public key, and both sides of every session prove theirs inside the encrypted channel, so the mesh key alone can't pass as another device. The mesh key, device key and relay token are encrypted with the macOS Keychain or Windows DPAPI like VPN passwords, and never reach the window's renderer process. Invites are copied straight to the clipboard from the main process.

Anyone holding an invite is a full member, so treat it like a password. Device keys show which device is which; they don't keep a member out. There is no per-device revocation; to remove a device, leave the mesh on every device and create a new one. Shared addresses are reachable only from the device they open on, but any program or user on that device can reach them. The mesh carries TCP only.

## Public URLs

**Public URLs** gives a local web address a link anyone can open, like ngrok. Choose a provider:

| Provider | What you need | Address |
| --- | --- | --- |
| Cloudflare quick tunnel | `cloudflared` installed (`brew install cloudflared` or `winget install --id Cloudflare.cloudflared`). No account. | Random `https://….trycloudflare.com` |
| ngrok | The `ngrok` agent installed and signed in with `ngrok config add-authtoken`. | Your ngrok address |
| Your DropoVPN relay | A relay with `DROPO_PUBLIC_DOMAIN` set, connected under Device mesh. | `https://name.your-domain` |

DropoVPN detects the agents in standard install locations and on `PATH`, but does not bundle them. It starts one only when you create a URL and stops it when you stop the URL or quit. Every provider rewrites the `Host` header to the local address, so development servers with host checks accept the traffic; the public host is passed as `X-Forwarded-Host`. Public URLs are not saved across restarts. Anyone with a link can reach that address while it runs.

## Self-hosted relay

The shared relay connects mesh devices only: it serves no public URLs, and its access key ships inside the app, so it is public by design. It limits connections per address and paces each device to 2 MB/s. It runs on Fly.io from [`relay/fly.toml`](relay/fly.toml) as a single machine, because devices meet in one process's memory.

To control access yourself or serve public URLs on your domain, run your own. The relay is a single dependency-free Node.js file, `relay/server.mjs`. It connects mesh devices that cannot reach each other directly and, optionally, serves public URLs on your domain. One HTTP port handles both, so it can run behind any HTTPS reverse proxy or platform that supports WebSockets.

```sh
DROPO_RELAY_TOKEN="$(openssl rand -base64 32)" DROPO_PUBLIC_DOMAIN=tunnels.example.com node relay/server.mjs
# or
docker build -f relay/Dockerfile -t dropovpn-relay .
docker run -p 8080:8080 -e DROPO_RELAY_TOKEN=… -e DROPO_PUBLIC_DOMAIN=tunnels.example.com dropovpn-relay
```

| Variable | Purpose |
| --- | --- |
| `DROPO_RELAY_TOKEN` | Required access token, at least 16 characters. Devices send it to connect. |
| `PORT`, `HOST` | Listening address. Defaults to `0.0.0.0:8080`. |
| `DROPO_PUBLIC_DOMAIN` | Enables public URLs at `*.tunnels.example.com`. Point a wildcard DNS record at the relay. |
| `DROPO_PUBLIC_SCHEME`, `DROPO_PUBLIC_PORT` | How public URLs are written. Defaults to `https` behind a TLS proxy. |
| `DROPO_TLS_CERT`, `DROPO_TLS_KEY` | Optional certificate files to serve HTTPS directly. |
| `DROPO_MAX_DEVICES`, `DROPO_MAX_PER_ADDRESS` | Connection limits overall and per client address. Defaults to 2000 and 32. |
| `DROPO_DEVICE_RATE` | Bytes per second each device may send through the relay. Off by default. |
| `DROPO_CLIENT_ADDRESS_HEADER` | Header naming the real client address behind a proxy that sets it, such as `fly-client-ip`. |

Then, under **Device mesh → Relay**, enter `wss://relay.example.com` and the token. Invites copied afterwards include both. Use `wss://`: with `ws://`, mesh traffic stays end-to-end encrypted but the token and public URL traffic do not. A minimal [Caddy](https://caddyserver.com) setup issues certificates only for active public URLs:

```caddy
{
	on_demand_tls {
		ask http://127.0.0.1:8080/_dropovpn/v1/tls-allowed
	}
}
relay.example.com {
	reverse_proxy 127.0.0.1:8080
}
*.tunnels.example.com {
	tls {
		on_demand
	}
	reverse_proxy 127.0.0.1:8080
}
```

The relay learns which devices are connected (random identifiers grouped by a one-way mesh identifier), when, and how much data they exchange. It cannot read mesh traffic. It does handle public URL traffic in the clear between TLS termination and the device, as any tunnel service does. Anyone with the relay token can connect devices and create public URLs, so keep it private. Each device shows the relay a signed proof of its ID, which gives the relay its public key and nothing more, so a mesh member can't use another device's ID to push it off the relay, or fill a mesh with IDs to keep it out. A relay running an older version ignores the proof, and apps too old to send one still connect.

## Updates

DropoVPN checks GitHub for a new release a few seconds after it starts and every six hours, and shows a banner when one is available. Nothing downloads until you choose **Download update**, and nothing installs until you choose **Restart to update**. Turn automatic checks off, or check now, under **Settings → Updates**.

- **Only signed releases are offered.** Each release's `SHA256SUMS.txt` is signed in CI with an Ed25519 key. The app verifies that signature against the public key in [`electron/update-key.mjs`](electron/update-key.mjs), then checks the download against its signed checksum. On macOS it also checks the new app's identifier, version and code signature before installing. A tampered or unsigned release is never installed.
- **macOS:** DropoVPN quits, replaces itself in place, and reopens. If it runs from its disk image or macOS doesn't allow the swap, the previous version stays and Finder shows the new one to drag into Applications.
- **Windows:** the DropoVPN installer runs, asks for administrator permission, and reopens DropoVPN.
- If the VPN is connected, DropoVPN asks before restarting, because the tunnel disconnects while it updates.

Versions before 0.4.0 don't include the updater; install 0.4.0 once by hand.

## Security boundaries

The Electron renderer is sandboxed, with context isolation, no Node.js integration, a restrictive Content Security Policy, no remote content, denied permissions, and a narrow validated IPC API. It never receives a saved password or a decrypted profile. Browser previews cannot connect to VPNs.

The device mesh, public URLs and relay run without network drivers, and without administrator permission unless you turn on **Open addresses at their own IP**. When the mesh is on, the main process listens on TCP 47820 and UDP 47821 on your local networks and forwards shared addresses on `127.0.0.1`. A device answers only shared addresses, never arbitrary ports, and peers must prove they hold the mesh key before any data or device list is exchanged.

**Open addresses at their own IP** is off by default. When it is on, an elevated helper does one job: it reads a list from DropoVPN's data folder, accepts only private IPv4 addresses, at most 64, and adds those to the loopback interface. That folder belongs to your user account, so the helper checks each list against a key that exists only in DropoVPN's memory and is made new for each helper, and it never goes back to an older list. Other programs running as you can't make it add anything DropoVPN didn't ask for. They can hold back a new list, which can keep an address you removed in place until DropoVPN quits. It stops when DropoVPN does and removes what it added. On macOS, an address on the loopback interface can also receive traffic from the local network, so these listeners close any connection that doesn't come from the device itself. A device's own mesh IP opens by itself because it exists only for this. If anything answers there, even with a refusal, or a VPN or other network here has its own route to it, that's your choice instead. A shared IP opens by itself too, so any mesh member can point a private IP at something it shares, on devices where that IP doesn't answer the shared port. An IP that answers is used as it is, and addresses on your own networks and those this device needs for its connections are never replaced. A member could still take an IP that a device reaches on other ports but not the shared one. **Use localhost** sends any of these back, and the device keeps that choice. Choices belong to the device they were made for, and that device has to prove who it is, so another member can't take them over. A member can still generate keys until one lands on a mesh IP it wants. The first device your device saw at that IP keeps it, so a member can't take one from a device you already know, and can only take an unused address where nothing suggests it leads anywhere. Treat every member as able to reach what you open through it.

Apart from that helper, only the OpenVPN process is elevated. macOS uses the system authorization dialog; Windows uses UAC. Imported profiles use a directive allowlist, reject scripts/plugins/includes, constrain external certificates to the profile folder, and require server verification. The launcher copies validated profile bytes and the trusted DNS helper into a private administrator-owned runtime directory and verifies SHA-256 hashes before execution. Only the application-owned DNS helper is executable.

The management socket binds to loopback on an ephemeral port and uses a random management password. An independent configuration secret proves the engine's identity before VPN credentials are sent. The engine connects to the application using `management-client`, so loss of the control connection causes OpenVPN to exit. VPN passwords are sent through this socket, never through process arguments or auth files. All secrets are excluded from snapshots and authentication log messages are suppressed.

The engine necessarily uses temporary decrypted certificate material in its protected runtime directory. User-owned staging files are removed once the engine proves its identity, and the elevated launcher removes its runtime directory when OpenVPN exits. A hard system crash can leave temporary files that need cleanup.

There is **no kill switch**. Traffic follows the profile's routes; split-tunnel profiles do not protect every destination. During reconnection, do not assume traffic is blocked. Servers that require OTP, browser SSO, proxy authentication or hardware-token interaction are not supported by this version. TAP profiles and `<connection>` blocks are not currently supported. Modern `dns` directives/split DNS and platform-specific profile options may need a compatible exported profile.

## Checks and installers

```sh
npm run check          # TypeScript, production UI build, unit/integration tests
npm run test:electron  # Real Electron windows: IPC, navigation, settings, a two-device mesh through a local relay, a public URL, screenshots
node scripts/address-check.mjs # Opens addresses at their own IP for real: asks for administrator permission, adds three unused addresses, removes them
node scripts/check-profile.mjs /path/to/profile.ovpn # Private profile validation against loopback only
npm run dist:mac       # DMG and ZIP on macOS
npm run dist:win       # NSIS installer on Windows
```

The mesh tests run real devices, a real relay and real UDP discovery over loopback: direct and relayed connections, switching to a direct path, reconnects, wrong mesh keys and relay tokens, flow control, large transfers, WebSockets through a mesh and through a public URL, and readable errors for stopped addresses. Provider tests use stand-in `cloudflared` and `ngrok` processes, so they never create real public URLs. Adding a loopback address takes administrator permission, so tests listen on the machine's own network address in its place and run the helpers against a stand-in `ifconfig` or `netsh`; `scripts/address-check.mjs` covers the real thing. Isolated Electron test sessions keep the mesh on loopback, never broadcast on your network, and never ask for administrator permission.

The test suite includes a real OpenVPN management handshake when the executable is installed. That test uses `dev null` and loopback, with no elevation, tunnel, route changes or external VPN server. It skips if the engine is unavailable. The protocol tests cover credential replay, rejection, engine crashes, explicit disconnect, wake from sleep, and peer impersonation. Store tests exercise encryption through an injected cipher; the desktop application uses the operating system's provider.

GitHub Actions builds on native macOS and Windows runners and uploads installers. Until Developer ID signing is configured, the Mac app is ad-hoc signed as a whole and CI verifies that signature; an unsigned bundle would run locally but be reported as damaged once downloaded. The macOS app bundles a static OpenVPN runtime, with no Homebrew library dependencies. Windows setup embeds the official, checksum-pinned OpenVPN MSI and verifies its Authenticode publisher signature before installing the engine and TAP driver. The installer handles restart-required results and stops with a clear error if dependency setup fails. Existing compatible engine/driver installations are reused; a newer incompatible installation is never silently downgraded. Uninstalling DropoVPN leaves shared OpenVPN components installed; remove those through Windows Installed Apps only if no other VPN client uses them. Installers are unsigned until release signing credentials are supplied. For distribution, configure Electron Builder's macOS Developer ID/notarization and Windows signing; consistent macOS signing also avoids unnecessary Keychain prompts across updates. The development toolchain currently has transitive moderate `sprintf-js` advisories through Electron Builder; `npm audit --omit=dev` reports no production dependency advisories at the time of implementation.

A real VPN profile/server is required to validate end-to-end routing, DNS and reconnect behavior for your environment. CI tests the dependency setup and complete DropoVPN installer on a Windows runner. That checks installation, executable startup, and driver registration; it does not validate routing through a live server.

## Implementation references

- [OpenVPN management interface](https://openvpn.net/community-docs/management-interface.html)
- [OpenVPN 2.7 manual](https://openvpn.net/community-docs/community-articles/openvpn-2-7-manual.html)
- [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)

Application source is MIT licensed. OpenVPN and its runtime dependencies retain their own licenses. See [third-party notices](THIRD-PARTY-NOTICES.txt). Each release includes [corresponding runtime sources and build recipes](https://github.com/samnimoh/dropovpn/releases/download/v0.5.0/DropoVPN-0.5.0-runtime-sources.tar.gz).

The pinned downloads are recorded in `build/runtime-lock.json` and `build/windows-runtime.json`. `npm run runtime:mac` builds the engine from source using Xcode command line tools and pkg-config. `npm run runtime:win` prepares the signed upstream MSI. Run `node scripts/package-runtime-sources.mjs` before publishing installers to produce the matching source archive.

## Download website

The static website lives in `website/` and is served at https://vpn.samuelnimoh.com by Cloudflare Workers static assets as the Worker `dropovpn`, with no Worker code. Installed apps up to 0.5.0 open `https://dropovpn.vercel.app/#setup` for Help, so that address must keep redirecting to the website. Its settings are in `website/cloudflare.config.ts`, `website/_headers` sets the security headers, and `website/.assetsignore` keeps `.env*`, `.vercel`, `vercel.json` and other local files out of the upload. Installer files are served from the versioned GitHub Release, keeping large binaries out of Git and website deployments.

```sh
python3 -m http.server 4178 --directory website
# Publish with the Cloudflare CLI (cf), signed in to the account that owns the Worker:
cd website && cf deploy .
```

To refresh the public screenshots, run `npm run build && node scripts/screenshots.mjs` on macOS. The script launches isolated desktop sessions with synthetic profiles, a mesh on loopback through a local relay, and a stand-in `cloudflared`. It never starts a VPN connection, contacts the shared relay, or creates a public URL.

For a new release, bump the version, push to `main`, create a draft release for the verified commit, and run **Stage verified installers in a draft release** with the build's run ID. It uploads the installers, the runtime sources and `SHA256SUMS.txt`, signed with the `UPDATE_SIGNING_KEY` repository secret as `SHA256SUMS.txt.sig`; the in-app updater only offers releases that carry it. Publish the release, then update the versioned links in `website/index.html` and this README before redeploying. Keep a backup of the signing key: without it, future releases need a new public key, shipped in a version installed by hand.
