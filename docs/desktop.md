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
  command, updates, and what the menu asks for. In the app the page has a slim header
  of its own (`+layout.svelte`): Goggles, Settings, buttons for GitHub, Discord, the website and the theme, and ⋯ with a native menu for the rest (Mods, updates, help). The menu bar is hidden on Windows
  and Linux (Alt shows it, its shortcuts work) and stays on macOS.
- The first unlock of the goggles' USB access asks for the risks, and only a click on Connect starts it; after that the app
  does it by itself.
- When another program has the goggles' USB, the page names it (`host/desktop/src/usb-holders.ts`: Linux only) and offers to
  stop an adb server, which takes every device in ADB mode, unless only other programs have the goggles.
- Closing the window disconnects the goggles and quits the app. With **Keep running when the window is closed** in the
  settings (off by default) it leaves a tray icon, whose menu shows the goggles' state while the window is open. Closing
  asks first only while something is installed on the goggles or uninstalled.

## Windows: DJI Assistant's USB driver

DJI Assistant 2 binds the goggles' DUML interface, over which ADB is turned on, to libusb-win32 (`libusb0.sys`). A page's
WebUSB opens only WinUSB, so there the main process makes the driver's calls (`host/cli/src/libusb0.ts`, which `tg adb` uses
too) and the page gets them as `tgDesktop.usb0`; `host/core/src/usb0.ts` makes a WebUSB device of them for `enableAdb`.

## Mods' programs

A mod may have a program for the PC, which its panel starts ([mods.md](mods.md#programs-for-the-pc)). The page only passes the
panel's requests on (`tgDesktop.programs`); `src/programs.ts` asks the user the first time a repository's program is to run,
gets it (`host/cli/src/mod-program.ts`, shared with `tg run`, checks its SHA-256) and ends it when the page goes:
minimize the window to keep one running. The settings list the allowed ones and forget them.

## The `tg` command

The app's executable also runs as Node (`ELECTRON_RUN_AS_NODE`). **Settings** installs a small script that runs the
CLI in the app with it: `~/.local/bin/tg`, on Windows `%LOCALAPPDATA%\tinkerglass\bin\tg.cmd` and an entry in the user's
PATH. An update of the app updates the command too. After moving the app (or the AppImage) the same place offers a repair.

## Updates and releases

`release.yml` publishes a release with the installers in it, under names without a version, so that
`releases/latest/download/<name>` always works. The app checks at start and every six hours, and installs only on a click. **Check for Updates…** in the menu always says what it found.
macOS replaces only signed apps: there the button opens the download page. Development builds (`-dev-`, `-pr-`) have no
updates; their installers are artifacts of the CI run.

The macOS app is signed ad hoc and not notarized: the first start needs System Settings → Privacy & Security → Open Anyway.
Windows shows a SmartScreen warning (More info → Run anyway).

## Building

```sh
pnpm tg desktop                    # build the app from this checkout and start it, as `pnpm tg web` does for the web app
pnpm tg dev desktop                # the installers, in out/desktop/dist
pnpm tg dev desktop --dir          # only the unpacked app: faster
```

The first run installs Electron and electron-builder (`host/desktop` has its own dependencies). An app that already runs is
shown instead of a second one: quit it first (⋯ → Quit).

`--bundle=<zips>` takes built core-only device bundles instead of the NDK, `--no-site` the site already in `host/web/build`.
An app is built only for the system and processor it is built on.
