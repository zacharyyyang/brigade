# Mobile Device Simulators

Behind the `devices` feature flag (`packages/contracts/src/features.ts`, default `false`), a
teammate working in a thread on a member's local computer (Mac or PC) can discover, boot,
inspect and drive iOS Simulators and Android Emulators, while the member watches and controls
the live screen from any browser — including from another computer or a phone — inside the
thread's Preview panel.

## Phase 1 scope

- **Local computers only.** Simulators run on the member's own computer (`Computer.kind ===
'member_machine'`) and are accessible only to that computer's owner (`Computer.memberId`).
  On a cloud computer (`Computer.kind === 'cloud'`), `device_list` and `GET
/threads/:id/device/list` return an explicit notice pointing to Phase 2 (Expo Simulators).
  No native Android emulator runs on Boat in Phase 1.
- **Single transport: WebRTC everywhere.** Video streams over H.264 WebRTC directly from
  `expo-device-hub` (`serve-sim` on macOS for iOS, `serve-emu` for Android) to the browser.
  When the browser is on the same machine or LAN, ICE connects locally; across networks or
  from a phone over cellular, ICE relays through Cloudflare Realtime TURN when configured.
  Video frames never pass through `WorkspaceHub` or the API Worker.
- **Signaling and input over existing channels.** SDP offer/answer exchange runs over
  authenticated thread HTTP routes (`POST /threads/:id/device/webrtc/offer`, `close`);
  normalized touch, keyboard, rotate and hardware-button events flow over `WorkspaceHub`
  (`device.input.open`, `device.input.send`, `device.input.close`, `device.screen`,
  `device.input.closed`), keeping every WebSocket payload well under Cloudflare's 32 MiB
  message limit.

## Architecture & key decisions

### On-demand, lockfile-pinned toolchain (`apps/runner/devices/`)

`expo-device-hub` (with native `sharp` and `node-datachannel` addons) weighs ~38 MiB
unpacked, which would exceed the 24 MiB cap on the runner bundle (`apps/runner/scripts/bundle.sh`,
served as a Cloudflare Worker asset capped at 25 MiB).

Following `apps/runner/src/pi-package.ts`, the runner ships only `apps/runner/devices/package.json`
and `apps/runner/devices/pnpm-lock.yaml` pinning `expo-device-hub@0.26.1` and
`agent-device@0.21.41` with SHA-512 integrity hashes for every transitive dependency. On first
device use, `apps/runner/src/devices/toolchain.ts` installs into a content-addressed directory
beside the runner using `pnpm install --frozen-lockfile --prod --ignore-workspace --ignore-scripts`,
verifies the `.install-complete` sentinel and `serve-sim`'s Apache-2.0 `NOTICE` file, and reuses
the install across restarts.

### Licensing

- `expo-device-hub` and `agent-device`: MIT.
- `serve-sim` and `serve-emu` (vendored inside `expo-device-hub`): **Apache-2.0**. `serve-sim`'s
  `NOTICE` file (`vendor/serve-sim/NOTICE`) is verified at install time and preserved alongside
  the vendored `LICENSE` files; `serve-emu` does not ship an upstream `NOTICE` file.

### Android prerequisites

`LocalDeviceHost.platformAvailability()` offers Android only when the SDK has, besides Platform-Tools:

- the **Command-line Tools** (`cmdline-tools/latest/bin/avdmanager`): expo-device-hub lists AVDs with it, and
  without it every listing fails, so an emulator it boots never shows as online ("Failed while waiting for
  … to come online");
- an **Emulator** that takes `-camera-back imagefile:` (asked with `emulator -help-camera-back`, once per
  emulator revision): the hub passes it, and an older one (35.2.10) exits at once with code 1.

Otherwise Android is unavailable with the reason and the Android Studio setting that fixes it, its stopped
AVDs are not listed, and `device_open` refuses to boot one with that reason.

### TURN credentials (`apps/api/src/devices-turn.ts`)

- Cloudflare Realtime TURN secrets (`CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN`)
  live strictly on the API Worker as secrets and are never written to or stored on the runner.
- When unset (Phase 1 development / STUN-only mode), the API returns Cloudflare's public STUN
  server (`stun:stun.cloudflare.com:3478`).
- When set, the API mints short-lived (4-hour TTL) ICE credentials via
  `POST https://rtc.live.cloudflare.com/v1/turn/keys/{keyId}/credentials/generate-ice-servers`
  (reused for 15 minutes per Worker isolate with in-flight deduplication, and cached per thread in
  the browser / prefetched while a device starts so `/device/ice` and `/device/webrtc/offer` do not
  make back-to-back round-trips) and passes the short-lived `--turn-url` / `--turn-username` /
  `--turn-credential` values to `LocalDeviceHost`. Because `expo-device-hub` takes TURN flags at
  process start and each peer authenticates to TURN independently, `LocalDeviceHost` keeps the hub
  running across multiple viewers and restarts it only when idle and either upgrading from STUN-only
  or approaching credential expiry (simulators themselves remain booted). `listDevices()` probes
  `simctl` and bounded `adb` / `emulator` calls directly without starting the hub, so listing and
  startup restore never spawn a STUN-only hub before the first viewer arrives with TURN. It also
  deduplicates `serve-sim` helper start calls per hub instance (self-healing once if an offer fails
  against a dead helper). It remembers the last viewer's TURN credentials in memory and starts a hub
  with them when a call without TURN starts it (the agent's `device_open`, an input channel), so the
  next offer does not restart it. The dashboard opens its input channel only once its first offer is
  answered, so that offer starts the hub with TURN rather than restarting one started without it
  (which cut the input channel with "Server stopping"). The browser sends its offer as soon as it
  holds a relay candidate (with TURN) or a server-reflexive one (STUN only), rather than waiting for
  ICE gathering to complete, which often took the full 2–4 s wait.

  The input channel recovers from a runner that drops its connection to the API (a `1006`, a
  deploy) while the WebRTC video goes on: the API forgets the streams relayed to that runner and
  tells their dashboards (`device.input.closed`), also when it forgets a runner itself
  (`WorkspaceHub.dropRunner`) or when the runner's new connection says hello before the old one's
  close reached the hub (`takeOver`); the runner closes its own sockets to the hub
  (`DeviceManager.connectionLost`), else they pile up to `serve-sim`'s limit of HID clients per
  simulator. The dashboard opens a new channel again and again with a capped backoff (2 s doubling
  to 30 s, `apps/web/lib/device-input-reconnect.ts`), none while the computer is offline, and at
  once when it is back online; its error bar also offers **Reconnect**. The hub's stderr goes to the
  runner's log (`[device-hub] …`, at most 30 lines a minute), leaving out any line that holds its
  session token or TURN credentials or names a token, credential or password.

### Per-session `agent-device` launcher (`apps/runner/src/devices/agent-shim.ts`)

When a teammate calls `device_open`, `DeviceManager` writes a `0600` per-session config pointing
at the local `agent-device` HTTP daemon and an executable launcher script pre-bound to
`--config`, `--session`, `--platform`, and `--udid` / `--serial`. The launcher strips ambient
`AGENT_DEVICE_*` variables and blocks daemon/session/host management subcommands (`connect`,
`disconnect`, `auth`, `daemon`, `device`) so the teammate interacts only with the thread's
bound device. Launchers are removed when the device closes and pruned on runner startup.

### macOS sleep lock & orphan cleanup

- `apps/runner/src/devices/caffeinate.ts` holds a reference-counted `caffeinate -di` process on
  macOS while at least one device session is active in any thread, so the Mac stays awake while
  the member watches its iOS Simulator from another computer or a phone. The lock is released
  as soon as the last device closes.
- PIDs for `expo-device-hub`, `agent-device` daemon, and `caffeinate` are persisted under
  `<state>/devices/`. On runner startup (`DeviceManager.reapOrphans()`), after verifying each
  recorded PID's command matches Brigade's helper, any stale `brigade-*` sessions on the old
  daemon are closed cleanly over its RPC before stopping the daemon and stale helpers (external
  `xcodebuild` processes are never swept by command line). On graceful shutdown or runner
  auto-update (`updater.handOver`), `DeviceManager.stopAll()` stops helpers and `caffeinate`
  while leaving simulators booted.
- The devices open in each thread are kept in `<state>/devices/open.json`, written on each open
  and close. On startup, `DeviceManager.start()` reaps orphans, then restores them **per platform**
  (probing only platforms present in `open.json` via direct `simctl` / bounded `adb`, so one frozen
  Android emulator never blocks iOS simulators): a device still booted is open again in its thread
  (its sleep lock taken again, the dashboard's stream reconnects), one shut down meanwhile is
  reported `stopped`. When a platform probe fails transiently (for example right after wake from
  sleep), `DeviceManager` does not drop the devices or falsely report them stopped: iOS simulators
  (globally unique UDID) restore optimistically and verify in the background with exponential
  backoff, while Android devices stay pending in `open.json` and retry until `adb` confirms the AVD
  name (only reporting `stopped` if retries exhaust). Calls that ask whether a device is open wait
  for the initial restore pass, so a stream reconnecting right after an update is not refused. The
  agent's launcher is not rebound: the teammate calls `device_open` again, which attaches to the
  booted device. A device is restored only when the same id, platform and name are booted (an
  emulator named by its serial is not: the next one on that serial could not be told apart). A
  restored device of a thread the API deleted meanwhile (410 from `/runner/folders/<thread>/-`,
  asked again while offline) closes; one no viewer's offer nor `device_open` takes up within 15
  minutes closes too, so a thread moved or deleted unseen keeps no device or sleep lock for good.
- The Device view stays connected while its thread is hidden (`components/kept-previews.tsx`
  keeps the panel mounted, as for web previews), so coming back to the thread finds it live.

## Agent tools (`apps/runner/src/harness/tools.ts`)

Registered only when `ThreadSpec.devices` is true (deferred under the `devices` namespace on
Codex):

| Tool                | Purpose                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `device_list`       | Lists available iOS Simulators and Android Emulators/devices, platform readiness, and devices currently open in the thread. Returns the Phase 2 notice on cloud computers.                                                            |
| `device_open`       | Boots/attaches a device, emits `device.changed` (auto-opening the Device view in the thread's Preview panel), and returns a pre-bound `agent-device` launcher path plus quick-start commands.                                         |
| `device_screenshot` | Captures a PNG screenshot directly to `<workDir>/images/device-*.png` (never over WebSocket) and returns its path and dimensions. Falls back to `xcrun simctl io screenshot` on Xcode 26+ if the hub screenshot endpoint returns 500. |
| `device_close`      | Closes the thread's device session, removes its launcher, releases the sleep lock, and optionally shuts down the simulator (`shutdown: true`).                                                                                        |

## Dashboard UI (`apps/web/components/device-view.tsx`, `preview-panel.tsx`)

- Lives inside the existing Preview side panel behind a compact **Web | Device** switch — no
  extra button is added to the thread header.
- Auto-opens switched to **Device** when a teammate opens a device (`device.changed` →
  `starting` / `running`).
- Clean 2D viewport with letterbox-aware normalized pointer/touch capture, desktop keyboard and
  paste forwarding, mobile/tablet on-screen keyboard toggle, Home, Back (Android), Rotate,
  PNG Screenshot download, Close (keep simulator running) and Shut down controls.
- iOS touches (`DeviceInputBridge`): the view shows serve-sim's frames as they come, never
  turned, so a point on the video goes to serve-sim as is, whatever orientation it reports (an
  iPhone turned sideways keeps a portrait Home Screen while serve-sim says `landscape_left`;
  turning touches by it sent every tap and swipe 90° off). A touch that starts in the bottom 7%
  of the screen carries serve-sim's bottom edge flag (`edge: 3`) on each of its events, as
  serve-sim's own client does: iOS starts the swipe up to Home or the App Switcher only for a
  touch so flagged.
- The device picker lists **Running** devices, then **Recently used** ones, then folds every
  other simulator under **All simulators**, one row per model with a runtime picker. Xcode makes
  a simulator for every model of every installed runtime (65 on a Mac with five runtimes); the
  runner marks as `recent` the ones running, listed by the hub, or holding more than 100 MB of
  data (a never-started simulator is a ~17 MB template), and every Android AVD. A runner too old
  to send `recent` gets the whole list unfolded, as before.

## A mobile app's preview: Run on device (`apps/runner/src/preview-device.ts`)

A React Native or Expo app is tried on a simulator, in dev mode: its dev server (Metro) runs as
the thread's preview, kept by the runner across turns, and the app's development build on the
device loads its JavaScript from it, so a saved change shows there at once (Fast Refresh). The
preview's recipe (`PreviewRecipe.device`, `[preview.device]` in `.brigade/settings.toml`) says
which app and how to open it:

```toml
[preview]
cwd = "apps/mobile"
command = "npx expo start --dev-client --localhost --port $PORT"
port = 8081
pages = ["/status"]

[preview.device]
platform = "ios"                      # or "android"
app = "com.example.app"               # bundle identifier / package name
url = "exp+example://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A${PORT}"
install = "npx expo run:ios --no-bundler --device $BRIGADE_DEVICE_ID"
os = "26"                             # optional: only iOS 26.x simulators
# name = "iPhone 17 Pro"              # optional: this device

[preview.env]
# Metro on 127.0.0.1, which an Android device reaches through adb reverse (else ::1 only).
NODE_OPTIONS = "--dns-result-order=ipv4first"
```

Once the server answers, the runner (`Previews.toDevice`, then `openOnDevice`):

1. opens a device in the thread's Device view (`DeviceManager.openForPreview`): one the thread
   has open that fits `name` and `os`, else the first that fits on the computer, a booted one
   first (booted when it is not). `device.changed` opens the Device view as `device_open` does,
   and is sent again for a device the thread had open, which the view then shows. A physical
   device (a phone on USB) is taken only when `name` names it: a development build and port
   mappings go on a phone only when asked. `os` needs the device's version known: an Android
   emulator never booted lists as `Android`, with no version, and fits no `os`;
2. installs the app when the device does not have it (`xcrun simctl get_app_container`,
   `adb shell pm path`), with `install`, run in the preview's `cwd` with its environment and
   the preview's credentials (its vault env files, sourced first as for its command),
   `BRIGADE_DEVICE_ID`, `BRIGADE_DEVICE_NAME`, `BRIGADE_DEVICE_PLATFORM`, and `LANG` set to
   `en_US.UTF-8` when unset (CocoaPods fails without a UTF-8 locale, which an app started from
   the Dock may lack). The step ends once the device has the app: `expo run:*` goes on to open
   it, and with Xcode 27 hangs there (`Connecting to: <sim>`), so the command is stopped then.
   It may take 30 minutes (`BRIGADE_PREVIEW_INSTALL_MS`). An app it installed is then closed
   (`simctl terminate`, `am force-stop`) before its link opens: `expo run:android` opens it on
   the computer's LAN address and port 8081 before it ends, and the app, starting with that
   link, dropped the preview's opened 360 ms after (tested on a Pixel 9 Pro emulator,
   Android 16): it stayed on "There was a problem loading the project";
3. on Android, has the device reach the preview's ports at its own `localhost` (`adb reverse`):
   the app does not depend on the computer's LAN address, which `expo run:android` would use;
4. opens `url`, `${PORT}` being the preview's port. On Android with `am start -a VIEW`. iOS
   asks "Open in “App”?" of a link opened from outside the app, and on iOS 27 `simctl openurl`
   waits for the answer: the runner opens it with the thread's `agent-device` launcher (its
   first use on a Mac builds its XCTest runner, about 2 minutes, once), which answers that
   confirmation only once it read it as the one for this app's link, never an alert of the
   app's own (a permission prompt). The link goes as is, as the launch URL:
   `open <app> --launch-url <url> --json`, the one form in which agent-device 0.21.41 both
   opens a given link and looks for that prompt. As a positional argument (`open <app> <url>`)
   it opens the link and never looks: on a Mac's iOS 26.3 Simulator it said the app opened
   while "Open in “NoCo AI”?" stayed up. From Metro's address (`--metro-host`) it makes the
   link itself, but only from an app's single `exp+` scheme: an app declaring two (an old and a
   new slug) opens on no server. A link of another app's scheme
   fails the step. When agent-device cannot open it, or leaves the confirmation unanswered,
   the preview's output says to tap Open (with `simctl openurl` then). Not
   answered: what an app asks on its first launch (App Tracking Transparency, the Expo dev
   menu's introduction), which the person closes in the Device view.

Where it stands is `PreviewInfo.device` (`waiting`, `opening`, `installing`, `open`, `failed`
with its `reason`), shown above the device in the Preview panel, which opens on **Device** for
such a preview. The step runs again each time the server answers after a restart, which points
the app at it again, and one at a time; it stops with the preview (`ended` aborts it, and the
device command under way with it: the install, `adb reverse`, the link; a simulator still
booting comes up but is not taken for the thread, nor said to run there), and a preview that
takes its place waits for it to be over before acting on the device, so an old step never
opens its stopped server's link after the new one.

- **One click for a person.** Preview starts the saved recipe without a turn (`preview.start`):
  the API says whether whoever starts it may drive the computer's simulators (`devices` in the
  message): they have the `devices` feature and the computer is their own, as for
  `/device/open`; only then does the app open on a device. Someone else who may write in a
  shared thread starts its server alone. Restart says it again (`preview.control`'s
  `devices`), for whoever restarts it: it is not carried over from the start. A teammate's
  `start_preview` takes `device` too (for a thread whose starter has the feature), waits up to
  10 minutes for the app to open (`BRIGADE_PREVIEW_DEVICE_WAIT_MS`), and leaves a longer first
  build going on.
- **Kept while watched.** The app talks to its server directly, not through the preview's
  proxy, so a preview counts as used while someone watches the thread's device
  (`DeviceManager.watched`), and does not stop after 30 minutes meanwhile.
- **IPv4 or IPv6 loopback.** With `--localhost`, Metro on Node 17 and later listens on
  `localhost`, which may be `::1` only. The runner's probe and proxy reach the computer's
  loopback at `127.0.0.1` or `::1`, whichever answers (`LOOPBACK` in `preview-proxy.ts`;
  before, such a preview never showed as running: "Nothing answered on port 8081"). The app on
  the device needs the address it listens on, so the example has Metro on `127.0.0.1`
  (`NODE_OPTIONS=--dns-result-order=ipv4first`) and the link name it: tested so on an iOS 26
  Simulator and an Android emulator (through `adb reverse`).
- **Not done**: reusing a build across threads and checkouts (Expo's fingerprint build cache),
  so a new checkout of an app already built does not build it again; Expo Go, which needs no
  build but cannot run apps with their own native code.

## Protocol & endpoints

- `PROTOCOL_VERSION = 59` (`DEVICE_PROTOCOL = 59`).
- Thread HTTP routes (`apps/api/src/routes/threads.ts`, all gated by `requireFeature(..., 'devices')`
  and local computer ownership):
  - `GET /threads/:id/device/list`
  - `GET /threads/:id/device/ice`
  - `POST /threads/:id/device/open`
  - `POST /threads/:id/device/close`
  - `POST /threads/:id/device/webrtc/offer`
  - `POST /threads/:id/device/webrtc/close`
  - `POST /threads/:id/device/screenshot` (returns `image/png`)
- WebSocket messages (`packages/contracts/src/{api,runner}.ts`):
  - Browser ↔ API: `device.input.open`, `device.input.send`, `device.input.close`,
    `device.peer.heartbeat` (sent every ~30 s while a WebRTC viewer is connected; viewers silent
    for 90 s are pruned, closed on the hub via `/webrtc/close`, and notified via
    `device.peer.expired` so the browser reconnects cleanly with a fresh peer session and TURN
    credentials can renew without interrupting active viewers), `device.screen`,
    `device.input.closed`, `device.peer.expired`.
  - API ↔ Runner: `device.list`, `device.open`, `device.close`, `device.screenshot`,
    `device.webrtc.offer`, `device.webrtc.close`, `device.input.open/send/close`,
    `device.peer.heartbeat`, and their matching `*.result` / `device.webrtc.answer` /
    `device.screen` / `device.input.closed` / `device.peer.expired`.
- Thread event: `device.changed` (`packages/contracts/src/events.ts`, included in
  `apps/api/src/thread-history.ts` context).
