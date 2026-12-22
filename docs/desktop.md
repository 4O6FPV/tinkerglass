# The desktop app

`host/desktop` packs the web app, the device bundles and the `tg` CLI into one Electron app for Windows (x64), macOS
(Apple silicon) and Linux (x64). It adds no features for the goggles: the page in its window is the web app of the same
version and talks to them itself, over WebUSB.

## How it works

- `host/desktop/build.mjs` takes the npm package (`out/npm`, `host/release/pack-npm.mjs`: `dist/tg.js` and `site/`), adds
  `src/` as `dist/main.cjs` and `dist/preload.cjs`, and runs electron-builder.
- The site is served from `app://tinkerglass`, a scheme of the app: one origin for good, so the page's settings stay, and no
  local port. There is no service worker, which would keep an old site after an update.
- DJI's USB devices are granted to that origin, so the page connects by itself when it opens and when goggles are plugged in
  (`autoConnect` in `host/web/src/lib/app.svelte.ts`). Mod panels are sandboxed frames of another origin and get nothing.
- `window.tgDesktop` (`DesktopBridge` in `host/core/src/desktop.ts`) is all the page sees of the app: its settings, the `tg`
  command, updates, and what the menu asks for. `<html data-desktop>` hides the header and footer (`app.css`).
- Closing the window disconnects the goggles and leaves the tray icon; its menu shows the goggles' state only while the
  window is open. While an operation runs, closing asks first.

## The `tg` command

The app's executable also runs as Node (`ELECTRON_RUN_AS_NODE`). **App** (or Settings) installs a small script that runs the
CLI in the app with it: `~/.local/bin/tg`, on Windows `%LOCALAPPDATA%\tinkerglass\bin\tg.cmd` and an entry in the user's
PATH. An update of the app updates the command too. After moving the app (or the AppImage) the same place offers a repair.

## Updates and releases

`release.yml` publishes a release with the installers in it, under names without a version, so that
`releases/latest/download/<name>` always works. The app checks at start and every six hours, and installs only on a click.
macOS replaces only signed apps: there the button opens the download page. Development builds (`-dev-`, `-pr-`) have no
updates; their installers are artifacts of the CI run.

The macOS app is signed ad hoc and not notarized: the first start needs System Settings → Privacy & Security → Open Anyway.
Windows shows a SmartScreen warning (More info → Run anyway).

## Building

```sh
pnpm --dir host/desktop install    # Electron and electron-builder, once
pnpm tg dev desktop                # the site with its device bundles, then the installers in out/desktop/dist
pnpm tg dev desktop --dir          # only the unpacked app: faster
```

`--bundle=<zips>` takes built core-only device bundles instead of the NDK, `--no-site` the site already in `host/web/build`.
An app is built only for the system and processor it is built on.
