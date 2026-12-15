# Brigade.app

The desktop app, built with Electron for macOS, Windows and Linux. A regular app in the Dock on
macOS, which keeps running with its windows closed, with a menu in the menu bar (the system tray on
Windows and Linux); it:

- installs, links and keeps running the Brigade runner, so teammates work on this computer
  (macOS and Linux: the runner is POSIX only), for one of the workspaces linked here at a time
  (`src/runner.ts`, `src/workspaces.ts`);
- shows the dashboard in a window of its own (`src/windows.ts`), and a small new thread window,
  the dashboard's `/app/capture`, from a global shortcut (`src/capture.ts`);
- installs library apps on the computer, each opening in a window of its own from its own icon:
  an app shim on macOS, a Start menu shortcut on Windows, a launcher entry on Linux
  (`src/app-windows.ts`, docs/apps.md, Installed apps);
- finds in the dashboard's page with ⌘F (Ctrl+F on Windows and Linux), ⌘G and ⇧⌘G (F3): a bar
  over its top right, in a view of its own so it never finds its own field (`src/find.ts`,
  `page/find.html`); a code editor that has its own search keeps the key;
- shows web pages in the dashboard's Browser tabs: the dashboard draws the tab's bar and leaves
  a rectangle, which the app covers with a Chromium page of its own (`src/browser.ts`, its rules
  in `src/browser-rules.ts`, the bridge's `browser`). The pages share one session apart from the
  dashboard's, load only http(s), open other apps' links only as the person allows, ask before
  using the camera, microphone or location, take ⌘L, ⌘R, ⌘[ / ⌘] and ⌘F, and let the person pick
  an element for the composer; past six live tabs, the one shown longest ago is let go and loads
  again when shown;
- on macOS, takes screenshots for that window and lets teammates use the Mac's apps through
  Brigade Computer Use.app (`apps/computer-use-macos`), which it ships inside; on Linux, it answers
  those requests itself (`src/linux`, `docs/development.md`);
- walks a new member through what is missing (`src/setup.ts`, `page/setup.html`), opens at login
  (`src/autostart.ts`) and updates itself (`src/updates.ts`);
- shows the person's notifications itself once turned on in Settings, Notifications: Electron has
  no web push, so it fetches what the API queues for it (`src/notifications.ts`,
  `docs/notifications.md`).

The dashboard window has no title bar on macOS (traffic lights over the sidebar's first row) and
Windows (the system's buttons over the top right); Linux keeps the desktop's own
(`src/windows.ts`). The dashboard lays itself out for it from the bridge's `frame`
(`apps/web/lib/desktop-frame.ts`): it keeps room for the buttons and marks the empty space that
moves the window (`data-window-drag`).

Its windows load the live dashboard (www.brigade.lol, or the dashboard the last link named): the
UI is the web app's, not a copy. Their pages reach the app through a bridge,
`window.brigadeDesktop` (`src/preload.ts`, `src/ipc.ts`), given only to the dashboard's own site
in Brigade's windows; `apps/web/lib/brigade-app.ts` uses it. Anything off the dashboard's site
opens in the browser, where providers' sign-ins work, and windows sign in through the browser too
(`/app/desktop-sign-in`, then `brigade://sign-in`).

## Develop

```bash
pnpm --filter @brigade/desktop dev:app   # bundle, fetch Electron, start it
pnpm --filter @brigade/desktop test      # unit tests
pnpm --filter @brigade/desktop build:app # package for this platform into release/out
pnpm --filter @brigade/desktop smoke     # start the packaged app against a stand-in dashboard
```

Point it at a local dashboard with `"dashboardUrl": "http://localhost:3000/app"` in
`~/.brigade/desktop.json`, or `BRIGADE_HOME` for a home of its own. Releases: `release/README.md`.

`dev:app` runs beside an installed Brigade.app: its Electron data (single-instance lock, cookies,
storage) is in `Brigade Dev` next to the installed app's, or in `$BRIGADE_HOME/electron`, and
`brigade://` links stay the installed app's. `BRIGADE_DEV_LINKS=1` brings them to the development
app, to try a sign-in through the browser; on macOS they then stay with it until another app
takes them (`LSSetDefaultHandlerForURLScheme` with `ai.brigade.desktop` gives them back).
