// Made-up state for looking at every screen without goggles (screenshots, design work).
// Loaded only by the dev server (`tg web`, `?demo=<name>` on /app/); builds strip it.
import { formatWall, hostWall } from "#core/clock.ts";
import { BUNDLE_SCHEMA, sha256Hex, type Bundle, type FileEntry } from "#core/bundle.ts";
import { device, firmwareInfo } from "#core/contract.ts";
import type { InstalledMod } from "#core/mod/installed.ts";
import { isCore, type Manifest } from "#core/mod/manifest.ts";
import type { NetworkState } from "#core/network-state.ts";
import { SessionMode, type ControlLink } from "#core/link.ts";
import { formatOtherModsError, type ModFinding } from "#core/other-mods.ts";
import { formatDiagnosticsFilename, type DiagnosticsSummary } from "#core/diagnostics.ts";
import type { TgdStatus } from "#core/tgd.ts";
import { strToU8, zipSync } from "fflate";
import { app } from "./app.svelte.ts";
import { LinkGoggles } from "#core/goggles.ts";
import { draft } from "./mod-draft.svelte.ts";
import { connection } from "./connection.svelte.ts";
import { timeline } from "./progress.ts";
import { diagnostics } from "./diagnostics.svelte.ts";
import type { WebAdbDevice } from "./webadb.ts";

// memory and storage for the overview (an SD card with some recordings on it)
const SYSINFO = `MemTotal: 459856 kB\nMemAvailable: 201344 kB\n@@df
Filesystem              1K-blocks    Used Available Use% Mounted on
/dev/block/dm-0            607576  559772     47804  93% /system
/dev/block/mmcblk0p16      141024   56308     84716  40% /vendor
/dev/block/mmcblk0p22      499656   33724    465932   7% /data
/dev/block/mmcblk0p20      316888    2884    314004   1% /cache
/dev/block/vold/sdcard0  15564032 4121600  11442432  27% /mnt/media_rw/sdcard0
`;

// a clock 33 days behind, in another time zone than most
const clockLine = () => {
  const wall = hostWall() - 33 * 86_400_000;
  return `${Math.floor(wall / 1000) - 7200} ${formatWall(wall)}\n`;
};

const fakeDev = {
  label: "USB demo",
  sh: async () => ({ out: "", code: 0 }),
  push: async () => {},
  pull: async () => new Uint8Array(),
  close: async () => {},
  reconnect: async () => {},
} as unknown as WebAdbDevice;

// what the goggles have installed: the checkouts in ./mods, without the panels (their built files are not here), so each
// mod shows its plain settings; where there are none, two made-up ones
const manifests = (files: Record<string, unknown>) => (Object.values(files) as Manifest[]).map(({ web: _, ...m }) => m as Manifest);
const CORE = manifests(import.meta.glob("../../../../device/core/*/mod.json", { eager: true, import: "default" }));
const sample = (id: string, name: string, summary: string, more: Partial<Manifest> = {}): Manifest =>
  ({ schema: 3, id, name, version: "1.0.0", summary, sdk: "^1.0.0", platforms: { zv902: "1.0.1600" }, authors: [{ name: "Demo" }], build: { preload: { src: ["main.c"] } }, ...more }) as Manifest;
const CHECKOUTS = manifests(import.meta.glob("../../../../mods/*/mod.json", { eager: true, import: "default" }));
const MODS = CHECKOUTS.length ? CHECKOUTS : [
  sample("sounds", "Sounds", "Choose how the button clicks sound.", {
    config: { volume: { type: "int", label: "Volume", default: 60, min: 0, max: 100 } } } as Partial<Manifest>),
  sample("pcdisplay", "PC Display", "Shows a computer's screen in the goggles."),
];
// the Network mod as it was before it became core.network
const NETWORK = CORE.filter(({ id }) => id === "core.network").map((m) => ({ ...m, id: device.network.mod, version: "0.3.0", provides: undefined, conflicts: undefined }) as Manifest);

// the installed version's index and mod metadata, as readInstalledMods checks them
const files = new Map<string, Uint8Array>();
const configs: Record<string, Record<string, string>> = {};

// the goggles' server: memory, storage, the installed metadata
const [MEMINFO, DF] = SYSINFO.split("@@df\n");
const fakeLink = {
  readWhole: async (path: string) => (path === "/proc/meminfo" ? strToU8(MEMINFO) : files.get(path) ?? null),
  readFile: async () => ({ exists: false, offset: 0, data: new Uint8Array() }),
  diskUsage: async () => DF.trim().split("\n").slice(1).map((l) => {
    const [device, total, used, avail, , path] = l.split(/\s+/);
    return { device, path, totalKb: Number(total), usedKb: Number(used), availKb: Number(avail) };
  }),
  shellExec: async (command: string) => ({
    out: command.startsWith("date ") ? clockLine() : command.startsWith("du ") ? "18544\t/vendor/tinkerglass\n300\t/data/tinkerglass\n" : "",
    code: 0,
  }),
  close: async () => {},
} as unknown as ControlLink;

/** The dev server may have no bundle: then one of the core modules, enough to compare versions with. */
const coreBundle = (): Bundle => ({
  meta: { schema: BUNDLE_SCHEMA, name: "tinkerglass", version: "0.1.0", sdk: device.sdk, runtime: { files: [] },
    mods: CORE.map((manifest) => ({ manifest, files: [] })) },
  files: new Map(), source: "local",
});

/** Goggles with `mods` installed; the files behind the status say the same. */
async function status(p: Partial<TgdStatus> = {}, running = true, healthy = true, mods = MODS): Promise<TgdStatus> {
  const version = p.version ?? app.bundle?.meta.version ?? "0.1.0";
  const core = (app.bundle?.meta.mods ?? []).map((m) => m.manifest).filter((m) => isCore(m.id));
  const installed = [...core, ...mods].map((m) => ({ id: m.id, version: m.version, kind: isCore(m.id) ? "core" as const : "mod" as const }));
  const entries: FileEntry[] = [];
  const contents: Uint8Array[] = [];
  for (const manifest of mods) {
    if (NETWORK.includes(manifest)) continue;   // no release metadata: installed before the marketplace
    const data = strToU8(JSON.stringify({
      schema: 1, source: `https://github.com/tinkerglass-org/tinkerglass-mod-${manifest.id.replaceAll("_", "-")}`,
      tag: `v${manifest.version}`, releaseId: 1, assetId: 1, sha256: await sha256Hex(strToU8(manifest.id)),
      mod: { schema: 1, sdk: device.sdk, manifest, files: [] },
    }));
    entries.push({ path: `mods/${manifest.id}/${device.files.mod_release}`, mode: "0644", label: "file", sha256: await sha256Hex(data), size: data.length });
    contents.push(data);
  }
  const id = (await sha256Hex(strToU8(entries.map((e) => `${e.path} ${e.sha256}\n`).join("")))).slice(0, 8);
  const dir = `v${version}-${id}`, root = `${device.paths.vendor_root}/${dir}`;
  files.clear();
  entries.forEach((e, i) => files.set(`${root}/${e.path}`, contents[i]));
  files.set(`${root}/${device.files.index}`, strToU8([
    `tinkerglass-index ${device.index_format}`, `version ${version}`, `id ${id}`,
    ...entries.map((e) => `file ${e.path} ${e.mode} ${e.label} ${e.sha256} ${e.size}`),
    ...installed.map((m) => `mod ${m.id} ${m.version} ${m.kind}`),
  ].join("\n")));
  return {
    ok: true, tgd: "0.1.0", installed: true, version, dir, mods: installed, other_versions: [],
    boot_start_installed: true, boot_trigger: false, armed: false, attempts: 0, attempts_max: 2,
    build: { current: "10.00.67.17", installed: "10.00.67.17" }, last_boot: null, last_crash: null,
    session: running ? {
      running: true, info: { mode: SessionMode.START, tgdPid: 100, uiPid: 200, startedMs: Date.now() - 40000, healthy, dir, tgdVersion: "0.1.0" },
      health: { pid: 200, loaded: 4, expected: 4, frames: 310, seconds: 30 },
    }
      : { running: false, info: null, health: null },
    stock_ui: running ? "stopped" : "running", vendor_ro: true, tree: null,
    battery: { soc: 82, charging: true, temp_c10: 275 }, usb: { enabled: true, active: true, restart: false }, ...p,
  };
}

export async function demo(name: string) {
  await app.loadBundle().catch(() => { app.bundle = coreBundle(); });
  const fw = name.includes("untested") ? firmwareInfo("01.00.1500")
    : name.includes("oldfw") ? firmwareInfo("01.00.0900", "zv300") : firmwareInfo("01.00.1600");
  const connect = () => {
    app.dev = fakeDev;
    const g = app.g = new LinkGoggles(fakeLink, "adb");
    g.status = async () => app.status;
    g.getConfig = async (mod) => ({ ...configs[mod] });
    g.setConfig = async (mod, values) => {
      configs[mod] = { ...configs[mod], ...values };
      return { config: { ...configs[mod] }, reload: false, reloading: false };
    };
    app.fw = fw;
    connection.fw = fw;
    connection.connected = true;
  };
  app.lines = ["connected (USB demo)", "tinkerglass 0.1.0 found"];
  const now = Date.now();
  const base = name.replace(/-(untested|oldfw)$/, "");
  switch (base) {
    case "connecting": app.screen = "connecting"; app.stage = "waiting"; app.busy = "Connecting"; break;
    case "connecting-dcs": app.screen = "connecting"; app.stage = "usb"; app.busy = "Connecting"; app.connectWait = { phase: "wait", startedAt: now - 18_000, expectedMaxS: 60 }; break;
    case "nonechosen": app.noneChosen = true; break;
    case "needclick": app.needClick = true; break;
    case "install": connect(); app.status = null; app.screen = "install"; break;
    case "installed-mods": connect(); app.status = await status(); app.screen = "marketplace"; break;
    case "mods-mixed": {
      // the network mod from before the marketplace, one mod built for another tinkerglass version with a release to
      // replace it and one without, and a local build
      connect(); app.status = await status({}, true, true, [...MODS, ...NETWORK]);
      const snapshot = (await app.installedSnapshot())!;
      const incompatible = { reason: "manifest schema 1" };
      const [replaced, local] = snapshot.mods.filter((mod) => mod.release);
      const mods: InstalledMod[] = snapshot.mods.map((mod) =>
        mod === replaced ? { id: mod.id, version: mod.version, release: null, incompatible: { ...incompatible, source: mod.release!.identity.source } }
        : mod === local ? { id: mod.id, version: mod.version, release: null,
          local: { sha256: "0".repeat(64), meta: { schema: 1, sdk: device.sdk, manifest: mod.release!.manifest, files: [] } } } : mod);
      mods.push({ id: "example", version: "0.1.0", release: null, incompatible });
      app.installedSnapshot = async () => ({ ...snapshot, mods });
      app.screen = "marketplace";
      break;
    }
    case "mods-update-breaks": {
      // Network's update is not included: the installed VPN does not accept it
      connect();
      const vpn = { ...NETWORK[0], id: "vpn", name: "VPN", version: "0.1.1", requires: { network: "^0.3.0" } } as Manifest;
      app.status = await status({}, true, true, [...MODS, { ...NETWORK[0] }, vpn]);
      app.screen = "marketplace";
      break;
    }
    case "mods-conflict": {
      // a mod that cannot be with Sounds, and one that needs a mod the marketplace does not have
      connect();
      const made = (id: string, name: string, extra: object) => ({ ...NETWORK[0], id, name, ...extra }) as Manifest;
      app.status = await status({}, true, true, [...MODS, made("example", "Example mod", { conflicts: { sounds: "*" } }),
        made("example_two", "Second example", { requires: { example_missing: "^1.0.0" } })]);
      app.screen = "marketplace";
      break;
    }
    case "apply-asks": {
      // Apply stops: whatever is selected, the check finds an unlisted third-party mod, a warning and too little space
      connect(); app.status = await status(); app.screen = "marketplace";
      const added: Manifest = sample("example", "Example mod", "A mod of somebody else.");
      app.previewMarketplace = async () => {
        const snapshot = (await app.installedSnapshot())!;
        const mods = [...CORE, ...MODS, added].map((manifest) => ({ manifest, files: [] }));
        const data = { length: 200e6 } as Uint8Array;
        return {
          snapshot, bootStart: false, downgrade: null, localBuild: false, trustedIds: snapshot.mods.map((mod) => mod.id),
          prepared: {
            bundle: app.bundle!,
            plan: { version: snapshot.version, id: "demo", dir: `v${snapshot.version}-demo`, index: "", bootStart: false, mods,
              files: [{ path: "demo", data, entry: { path: "demo", sha256: "", size: data.length, mode: "0644", label: "file" } }],
              warnings: ["Example mod is end-of-life and no longer maintained"] },
            changes: [
              ...snapshot.mods.map((mod) => {
                const same = { version: mod.version, identity: mod.release?.identity ?? null };
                return { id: mod.id, action: "keep" as const, from: same, to: { ...same, capabilities: [], panel: false } };
              }),
              { id: added.id, action: "add", from: null, to: { version: added.version, identity: null, localSha256: "0".repeat(64),
                capabilities: added.capabilities ?? [], panel: false } },
            ],
          },
        };
      };
      break;
    }
    case "riskdialog": app.riskQuestion = { answer: () => {} }; break;
    case "devicedialog": {
      // a class instance, as a real USBDevice is: $state would proxy a plain object, and the
      // disconnect's device would no longer be the one asked about
      const device = new (class FakeUSBDevice {})() as unknown as USBDevice;
      app.screen = "connecting"; app.stage = "usb"; app.busy = "Connecting";
      app.deviceQuestion = { id: { raw: "xx000", assumedPlatform: "zv902" }, device, answer: () => { app.deviceQuestion = null; } };
      // U unplugs it: WebUSB's disconnect event for this device, through the app's own listener
      addEventListener("keydown", (e) => {
        if (e.key.toLowerCase() === "u") navigator.usb?.dispatchEvent(Object.assign(new Event("disconnect"), { device }));
      });
      break;
    }
    case "fwdialog": connect(); app.status = null; app.screen = "install"; app.fwQuestion = { fw: firmwareInfo("01.00.1500"), when: "install", answer: () => {} }; break;
    case "upload": {
      connect(); app.screen = "working"; app.busy = "Installing"; app.op = { kind: "install", title: "Installing tinkerglass" };
      const t = timeline(["check", "prepare", "upload", "commit", "start", "health"], now - 7000, { totalHint: 420_000 });
      t.step = "upload"; t.stepAt = now - 2500; t.upload = { done: 260_000, total: 420_000, firstAt: now - 2400, firstDone: 20_000 };
      app.progress = t;
      break;
    }
    case "writing": {
      connect(); app.screen = "working"; app.busy = "Installing"; app.op = { kind: "install", title: "Installing tinkerglass" };
      const t = timeline(["check", "prepare", "upload", "commit", "start", "health"], now - 12000, { totalHint: 420_000 });
      t.step = "commit"; t.stepAt = now - 2000; t.upload = { done: 420_000, total: 420_000, firstAt: now - 9000, firstDone: 0 };
      t.writing = true; t.detail = "tgd: writing /vendor/tinkerglass/current"; t.detailAt = now;
      app.progress = t;
      break;
    }
    case "health": {
      connect(); app.screen = "working"; app.busy = "Updating"; app.op = { kind: "update", title: "Updating to 0.2.0" };
      const t = timeline(["check", "prepare", "upload", "commit", "start", "health"], now - 16000, { stoppedAt: now - 12000 });
      t.step = "health"; t.stepAt = now - 4000; t.upload = { done: 420_000, total: 420_000, firstAt: now - 12000, firstDone: 0 };
      t.session = { phase: "starting", status: null, uiAgeMs: 4000, settleLeftMs: null }; t.sessionAt = now;
      app.progress = t;
      break;
    }
    case "settle": {
      connect(); app.screen = "working"; app.busy = "Updating"; app.op = { kind: "update", title: "Updating to 0.2.0" };
      const t = timeline(["check", "prepare", "upload", "commit", "start", "health"], now - 9000, { stoppedAt: now - 5000 });
      t.step = "health"; t.stepAt = now - 1000; t.upload = { done: 420_000, total: 420_000, firstAt: now - 5000, firstDone: 0 };
      t.session = { phase: "stopping", status: null, uiAgeMs: null, settleLeftMs: 9000 }; t.sessionAt = now;
      app.progress = t;
      break;
    }
    case "final": {
      connect(); app.screen = "overview"; app.busy = "Installing"; app.finalCheck = true; app.op = { kind: "install", title: "Installing tinkerglass" };
      app.status = await status({}, true, false);
      const t = timeline(["check", "prepare", "upload", "commit", "start", "health"], now - 24000);
      t.step = "health"; t.stepAt = now - 12000; t.upload = { done: 420_000, total: 420_000, firstAt: now - 20000, firstDone: 0 };
      t.session = { phase: "running", status: null, uiAgeMs: 12000, settleLeftMs: null }; t.sessionAt = now;
      app.progress = t;
      break;
    }
    case "overview": connect(); app.status = await status(); app.screen = "overview"; break;
    case "starting": connect(); app.status = await status({}, true, false); app.status.session.health = null; app.screen = "overview"; break;
    case "stopped": connect(); app.status = await status({}, false); app.screen = "overview"; break;
    case "lost": connect(); app.status = await status(); app.screen = "overview"; app.lost = true; break;
    case "boot-on": connect(); app.status = await status({ armed: true, boot_trigger: true, last_boot: "2026-11-23T08:12:40.000Z ok" }); app.screen = "overview"; break;
    case "boot-paused": connect(); app.status = await status({ armed: true, attempts: 2, last_boot: "2026-11-23T08:12:40.000Z failed: boot start paused until `tg arm`" }, false); app.screen = "overview"; break;
    case "crash": connect(); app.status = await status({ last_crash: "2026-11-23T08:12:40Z SIGSEGV in dji_glasses; suspect=sounds; breadcrumb init" }, false); app.screen = "overview"; break;
    case "update": connect(); app.status = await status({ version: "0.0.9", armed: true, last_boot: "2026-11-22T19:02:11.000Z bypassed: BACK at power-on" }); app.screen = "overview"; break;
    case "error": connect(); app.status = await status(); app.screen = "overview"; app.error = "tinkerglass started, but stopped before its final check (most likely pcdisplay). The previous version is back."; break;
    case "apply-failed": {
      // rolled back, with the changes kept; "Apply without" switches Sounds off, and Example mod, which needs it
      connect();
      const example = { ...NETWORK[0], id: "example", name: "Example mod", requires: { sounds: "*" } } as Manifest;
      app.status = await status({}, true, true, [...MODS, example]); app.screen = "overview";
      draft.startFrom(await app.installedSnapshot()); draft.remove = ["background"]; draft.count = 1;
      app.failed = { mods: [{ id: "sounds", name: "Sounds" }, { id: "example", name: "Example mod" }], suspect: { id: "sounds", name: "Sounds" } };
      app.error = "tinkerglass started, but stopped before its final check (most likely sounds). The previous version is back.";
      break;
    }
    case "blocked-install": connect(); app.status = null; app.screen = "install"; app.error = formatOtherModsError(DEMO_BLOCKING); break;
    case "link-busy": connect(); app.status = await status(); app.screen = "overview"; app.linkBusy = "Both link interfaces of the goggles are in use"; break;
    case "busy": app.error = "The goggles' ADB is in use by another program; close it, then Connect again:\n" +
      "- An adb server: run `adb kill-server` (Android Studio and scrcpy start one)\n- Another tab or window with tinkerglass"; app.held = { adb: true, programs: ["adb"] }; break;
    case "disconnected": app.disconnected = true; break;
    case "mod-update": {
      // the same tinkerglass version, an older mod on the goggles
      connect();
      app.status = await status({}, true, true, MODS.map((m, i) => (i ? m : { ...m, version: "0.0.1" })));
      app.screen = "overview"; break;
    }
    case "network":
    case "network-join":
    case "network-off": {
      // the Network card: a hotspot with a device, a joined network, or the link off; the switches change the status
      connect();
      const join = base === "network-join";
      const wifi = (on: boolean) => on
        ? { state: "up" as const, mode: join ? "join" as const : "hotspot" as const, ssid: join ? "home" : "tinkerglass", interface: "wlan0",
            address: join ? "192.168.68.70" : "192.168.4.1", since: 1, band: "24" }
        : { state: "down" as const, mode: "" as const, ssid: "", interface: "", address: "", since: 0, band: "" };
      const network = (link: boolean, mdns: boolean): NetworkState => ({
        wifi: wifi(link),
        mdns: { running: mdns, hostname: mdns ? "tinkerglass-ab12.local" : "" },
        addresses: [{ interface: "rndis0", address: "192.168.42.2" }, ...(link ? [{ interface: "wlan0", address: wifi(true).address }] : [])],
        devices: link && !join ? [{ address: "192.168.4.50", name: "phone" }] : [],
        failure: null,
      });
      app.status = await status({ network: network(base !== "network-off", base !== "network-off") }); app.screen = "overview";
      configs["core.network"] = join ? { mode: "join", ssid: "home", psk: "correct horse" } : { mode: "hotspot" };
      app.setNetworkSwitch = async (entry, on) => {
        await new Promise((r) => setTimeout(r, 800));
        const n = app.status!.network!;
        const link = entry === device.network.entry ? on : n.wifi.state === "up", mdns = entry === device.network.mdns_entry ? on : n.mdns.running;
        app.status = { ...app.status!, network: network(link, mdns) };
        return true;
      };
      break;
    }
    case "downgrade": connect(); app.status = await status({ version: "9.0.0" }); app.setDevMode(true); app.screen = "overview"; break;
    case "more": connect(); app.status = await status(); app.screen = "overview"; app.setDevMode(true); break;
  }
}

const DEMO_BLOCKING: ModFinding[] = [
  { mod: "wtfosG3 / ThirdParty", severity: "blocking", kind: "prop", path: "/vendor/default.prop", detail: "ro.boot.json=/vendor/lib64/thirdparty-gui.json" },
  { mod: "natartos", severity: "blocking", kind: "dir", path: "/vendor/natartos", detail: "natartos directory on /vendor" },
  { mod: "other mod", severity: "blocking", kind: "shim", path: "/vendor/lib64/gps.default.so", detail: 'contains shim marker "LD_PRELOAD"' },
  { mod: "helmi-mod", severity: "blocking", kind: "trigger", path: "/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD", detail: "foreign boot trigger in /cache/upgrade_test" },
];

const DEMO_WARNINGS: ModFinding[] = [
  { mod: "OpenDJI / N3 ROOT", severity: "warning", kind: "file", path: "/data/dji/boot-adb.sh", detail: "existing boot-adb.sh script (not touched by tinkerglass)" },
  { mod: "natartos", severity: "warning", kind: "file", path: "/data/local/tmp/open_log.txt", detail: "leftover natartos log file in /data/local/tmp" },
];

export function diagnosticsDemo(mode: string) {
  const blocking = mode === "blocked" ? DEMO_BLOCKING : [];
  const installed = mode === "installed";
  const warnings = mode === "blocked" || mode === "warning" ? DEMO_WARNINGS : [];
  const summary: DiagnosticsSummary = {
    diagnostics: 1,
    created: new Date().toISOString(),
    client: "web demo",
    platform: "Chromium on Linux",
    fullBlackbox: false,
    device: {
      platform: "zv902",
      firmware: "01.00.1600",
      firmwareStatus: "supported",
      buildVersion: "10.00.67.17",
      incremental: "38460",
      fingerprint: "e3t/e3t_zv902/e3t_zv902:9/PD1A.180720.031/38460:userdebug/test-keys",
      slotSuffix: "2",
      bootJson: mode === "blocked" ? "/vendor/lib64/thirdparty-gui.json" : null,
      bootInitRc: null,
      selinux: "Enforcing",
      uname: "Linux localhost 5.4.86-rt48 #1 SMP PREEMPT_RT aarch64",
      uptime: "up 0:04, load average: 1.42, 1.18, 0.72",
    },
    tinkerglass: {
      installed,
      layout: installed ? "versioned" : "none",
      vendorPaths: installed ? ["/vendor/tinkerglass", "/vendor/tinkerglass/current"] : [],
      dataPaths: installed ? ["/data/tinkerglass"] : [],
      currentTarget: null,
      version: null,
      armed: false,
      attempts: null,
      lastBoot: null,
      lastCrash: null,
      bootTrigger: mode === "blocked" ? "foreign" : "none",
      runningProcesses: [],
    },
    otherMods: {
      findings: [...blocking, ...warnings],
      blocking,
      warnings,
      unreadable: [],
    },
    collected: [
      { archivePath: "system/props.txt", devicePath: "getprop", bytes: 18_420, truncated: false, totalBytes: 18_420 },
      { archivePath: "listings/vendor.txt", devicePath: "/vendor", bytes: 12_880, truncated: false, totalBytes: 12_880 },
      { archivePath: "blackbox/system/system.log", devicePath: "/blackbox/system/system.log", bytes: 12_450_112, truncated: false, totalBytes: 12_450_112 },
      { archivePath: "blackbox/system/coredump/flight0115.core.dji_camera3.1057.cam_svc.1565.1769970657S.v10.00.50.34.tar.gz", devicePath: "/blackbox/system/coredump/flight0115.core.dji_camera3.1057.cam_svc.1565.1769970657S.v10.00.50.34.tar.gz", bytes: 5_739_870, truncated: false, totalBytes: 5_739_870 },
      { archivePath: "blackbox/info/boot_list.json", devicePath: "/blackbox/info/boot_list.json", bytes: 32_302, truncated: false, totalBytes: 32_302 },
    ],
    skipped: mode === "blocked" ? [{ path: "/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD", reason: "permission denied" }] : [],
    host: ["connected (goggles)", "Collecting system properties and runtime info", "Checking tinkerglass and other mods"],
  };
  const zip = zipSync({ "summary.json": strToU8(JSON.stringify(summary, null, 2) + "\n") }, { level: 6 });
  diagnostics.reset();
  diagnostics.result = { summary, zip, archiveBytes: zip.length, filename: formatDiagnosticsFilename() };
  diagnostics.stage = "done";
  diagnostics.lines = [
    "running read-only scan (goggles)…",
    "Collecting system properties and runtime info",
    "Checking tinkerglass and other mods",
    `done: ${summary.collected.length} file(s), ${blocking.length} blocking finding(s), ${warnings.length} warning(s)`,
  ];
}
