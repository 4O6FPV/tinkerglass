# Desktop App (Electron)

The desktop app packages the full `tinkerglass` web UI, the `tg` CLI, and the mod host runtime into
one installable app with **zero duplicated dependencies** from the root package.

## How it reuses the normal package

`host/desktop/build.mjs` (or `pnpm tg dev desktop`) builds `out/desktop/` by copying the normal
`tinkerglass` npm package (`out/npm`, produced by `host/release/pack-npm.mjs`) verbatim into
`out/desktop/app/` and adding only:

- `dist/desktop-main.js` — thin Electron main process (`host/desktop/electron/main.ts`)
- `dist/desktop-preload.cjs` — minimal `window.tgDesktop` IPC preload (`host/desktop/electron/preload.ts`)
- `bin/tg` and `bin/tg.cmd` — shims invoking the same Electron binary with `ELECTRON_RUN_AS_NODE=1`
  against `resources/app/dist/tg.js`

`host/desktop/package.json` holds only Electron-specific devDependencies (`electron`,
`electron-builder`). `host/desktop/src/` contains zero Electron imports, so it is typechecked and
tested alongside `host/core` and `host/cli`.

## Decoupled updates

Updates are handled independently across all three layers:

1. **Mod host binaries & ESM modules (`host.bin` / `host.module`):** cached per `<modId>/<version>` in
   the host cache; updating a mod fetches the matching release artifact, verifies its Sigstore
   attestation, and prunes older cached versions.
2. **Web UI + core goggles bundle (`tinkerglass-site.zip`):** `release.yml` publishes and attests
   `tinkerglass-site.zip` alongside the npm package. In the background,
   `host/desktop/src/site-cache.ts` checks GitHub Releases, verifies Sigstore provenance from
   `tinkerglass-org`, stages the update under `<userData>/site-cache/`, and shows the `UpdateNotice`
   banner (or promotes it automatically on the next app launch) without reinstalling Electron.
3. **Electron shell (`electron-updater`):** `release.yml`'s `desktop` matrix builds and publishes
   installers (`AppImage`/`deb`, `nsis`, `dmg`) with GitHub auto-update metadata. Packaged builds
   download updates in the background and prompt in `UpdateNotice` ("Restart & update"), or apply
   them automatically on quit.

## Mod host binaries and CLI modules

Mods declare optional PC-side artifacts in `mod.json` under `host`, attached to the **same** GitHub
Release tag as `tinkerglass-mod.zip` and verified with the same Sigstore trust policy:

```json
"host": {
  "bin": {
    "name": "eyepiece-pc",
    "assets": {
      "win32-x64":    { "file": "eyepiece-pc-win32-x64.zip",       "exe": "eyepiece-pc.exe" },
      "linux-x64":    { "file": "eyepiece-pc-linux-x64.tar.gz",    "exe": "eyepiece-pc" },
      "darwin-arm64": { "file": "eyepiece-pc-macos-arm64.tar.gz",  "exe": "eyepiece-pc" }
    },
    "ui": {
      "args": ["--port", "{port}", "--no-tray", "--no-open-web"],
      "health": "/api/hello",
      "embed_path": "/?embed=1"
    }
  },
  "module": {
    "file": "tinkerglass-host.mjs"
  }
}
```

- `host/cli/src/host-runtime.ts` downloads, Sigstore-verifies, safely extracts (`.zip` / `.tar.gz`),
  caches, and executes both types identically for `tg` CLI and the desktop UI.
- `tg host list | clean | run <mod>` inspects or runs cached artifacts; unknown `tg <mod-id> ...`
  commands automatically dispatch to a cached mod's `host.module` (`cli()`) or `host.bin`.
- Sandboxed panels access host capabilities through `client.host` (`device/sdk/panel.ts`), only
  exposed when running inside the desktop app.

## Windows USB drivers

Both `tg` CLI and the desktop app share the same `koffi`-based Win32 transports:

- `host/cli/src/winusb-pipe.ts` — per-interface WinUSB for tinkerglass link interfaces (leaves ADB
  and the second link interface untouched).
- `host/cli/src/libusb0-pipe.ts` — direct `kernel32.dll` `DeviceIoControl` client for
  `libusb0.sys`, the driver DJI Assistant 2 binds to interface 4 (DUML), with no Zadig step and no
  extra DLLs.
