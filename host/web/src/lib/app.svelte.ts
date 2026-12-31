// App state: one connection, one flow. Screens read from `app`, actions are
// methods. Everything device-related goes through the host core.
//
// Two ways to the goggles, one at a time, both speaking the control protocol for everything a
// user sees and changes, installs and updates included: the control link (the first link
// interface of the tinkerglass USB mode, served by core.link while the mods run), or ADB, where the page starts its
// bundle's own server (`tinkerglass_link --socket`); ADB's shell only starts that server (and the
// developer tools use it). Connect uses the link when the goggles are in the tinkerglass mode and
// the mods run. What the link cannot do (start stopped mods, update a tinkerglass whose session cannot switch in place) closes the link, connects ADB and
// goes back to the link afterwards. Never both at once: ya-webadb takes the whole USB device.
// A working transport is never switched. On a failure the page connects again in the default
// order — the link once, then ADB — and keeps whatever answers; Reconnect does the same.
import { asset } from "$app/paths";
import { bootStartState, type BootStartState } from "#core/bootstart.ts";
import { requireBundleFor, readBundle, sha256Hex, type Bundle } from "#core/bundle.ts";
import { platformName, detectPlatform, device, firmwareFromBuild, firmwareInfo, targetPlatform, type FirmwareInfo } from "#core/contract.ts";
import { sleep } from "#core/device.ts";
import type { GitHubRelease } from "#core/github-mod.ts";
import { isHealthy, suspect, type TgdStatus } from "#core/tgd.ts";
import { backendOf, type HostOpts, type ServiceChannel } from "#core/backend.ts";
import { canSwitch, enterUsbMode, maybeEnterUsbMode, type SessionOpts, type SessionResult } from "#core/install.ts";
import { StaysEnforcing } from "#core/selinux.ts";
import { connectAdb, serverOf } from "#core/adblink.ts";
import { LinkGoggles, dataPath } from "#core/goggles.ts";
import type { UsbHolders } from "#core/desktop.ts";
import { CommitUnconfirmed, InterfaceBusy, OutdatedGoggles, Role, Topic, connectLink, hasLink, type ControlLink, type LinkEvent } from "#core/link.ts";
import { isCore } from "#core/mod/manifest.ts";
import { installedFrom, readInstalledLocalMod, readInstalledMods, readInstalledPanel, type InstalledMod, type InstalledMods } from "#core/mod/installed.ts";
import {
  localBuildReleases, localPlatformBundle, planMarketplace,
  type MarketplaceModSelection, type MarketplacePlan,
} from "#core/mod/plan.ts";
import { readLocalModRelease } from "#core/mod/compose.ts";
import { defaultSelection, downgradeFor, platformDowngradeFor, platformUpdateFor, updateFor, type Update } from "#core/plan.ts";
import { isRunning, sessionView, waitHealthy } from "#core/session.ts";
import { collectReport } from "#core/report.ts";
import { reportEnvironment } from "#core/report-environment.ts";
import { blackboxLinkOn, enableAdb, openBlackboxLink, NoDeviceChosenError, UnknownDeviceError, UsbClaimError, UsbHeld, type UnknownDevice } from "#core/usb.ts";
import { makeBlackboxServiceRunner } from "#core/blackbox.ts";
import { setClock, type ClockReading } from "#core/clock.ts";
import { readUnitPolicy } from "#core/permissive.ts";
import { connection } from "./connection.svelte.ts";
import { draft } from "./mod-draft.svelte.ts";
import type { NamedMod } from "./mod-review.ts";
import { canLeaveOut } from "./without.ts";
import { keptLog, keepLog, LINES, maskDeviceLabel, stamped } from "./keptlog.ts";
import { LiveBundleLoader, type LiveBundleState } from "./live-bundle.ts";
import { linkCanTakeOver } from "./transport.ts";
import { timeline, updateConnectWait, type ConnectWait, type Timeline } from "./progress.ts";
import { desktopBridge, dumlUsb } from "./desktop.ts";
import { BUNDLES, PREVIEW_PR, SOURCE } from "./site.ts";
import { BUSY_LOCK } from "./update.svelte.ts";
import { WebAdbDevice, grantedAdbDevice, sameGoggles, sameUsbDevice } from "./webadb.ts";
import { downloadBrowserMod, downloadSelectedMod, trustedMod } from "./mod-proxy.ts";

export type MarketplacePreview = { snapshot: InstalledMods | null; prepared: MarketplacePlan; bootStart: boolean;
  downgrade: Update | null; localBuild: boolean; trustedIds: string[]; bundleRevision?: string };
/** mod checkouts of the `tg web` dev server */
export const localMods: { id: string; directory: string }[] =
  import.meta.env?.DEV ? JSON.parse(import.meta.env.VITE_TG_LOCAL_MODS ?? "[]") : [];
export const localModIds = localMods.map(({ id }) => id);

export type Screen = "start" | "connecting" | "install" | "marketplace" | "working" | "overview";
/** where a connect is: enabling ADB over DUML, waiting for the goggles to come back, reading */
export type ConnectStage = "usb" | "waiting" | "reading";
/** Shown while `writeUnknown`: a commit ended without its answer. */
export const WRITE_UNKNOWN = "The install's write to /vendor was not confirmed, so the goggles may still be writing. Do not switch them off or unplug them; check the status before anything else (this note goes once it shows /vendor read-only).";

/** set once the user accepted the risk dialog in this browser; a new key asks everyone again */
const RISKS_KEY = "tg.risks.v1";

export type OpKind = "install" | "update" | "downgrade" | "restart" | "save";

function stored(key: string, dflt: boolean): boolean {
  try { return localStorage.getItem(key) === null ? dflt : localStorage.getItem(key) === "1"; } catch { return dflt; }
}
function store(key: string, v: boolean | string) {
  try { localStorage.setItem(key, typeof v === "string" ? v : v ? "1" : "0"); } catch { /* private mode */ }
}
function storedNumber(key: string): number | null {
  try { const n = Number(localStorage.getItem(key)); return Number.isFinite(n) && n > 0 ? n : null; } catch { return null; }
}

/** The status is read again this often while connected, so a pulled cable, an adb server that
 *  went away or a session that died shows up without the user having to click something. */
const HEALTH_MS = 5000;
/** The operations (`busy`) that put an install on the goggles or take it off. */
const WRITES = new Set(["Installing", "Updating", "Downgrading", "Uninstalling"]);

class App {
  screen = $state<Screen>("start");
  /** the user disconnected this page (the start screen says what that did and didn't do) */
  disconnected = $state(false);
  stage = $state<ConnectStage>("usb");
  /** live progress while a slow ADB-enable path runs (e.g. N3 DCS/sys_perf wait) */
  connectWait = $state<ConnectWait | null>(null);
  /** ADB, while connected without the control link (never with it) */
  dev = $state<WebAdbDevice | null>(null);
  /** the control link on a link interface, while the mods run in the tinkerglass USB mode */
  link = $state<ControlLink | null>(null);
  /** the goggles' link speaks an older control protocol than this app: until an update has
   *  installed a newer tinkerglass, the app stays on ADB and offers nothing but the update */
  outdated = $state<{ version: string; protocol: number } | null>(null);
  /** the goggles' USBDevice (the link, a stream's own link connection and ADB share it) */
  usb = $state<USBDevice | null>(null);
  /** status, settings, files, logs: over the link, or over ADB through the page's own server */
  g = $state<LinkGoggles | null>(null);
  /** counts settings changes from anywhere (the goggles' menu, another client): cards re-read */
  configTick = $state(0);
  fw = $state<FirmwareInfo | null>(null);
  status = $state<TgdStatus | null>(null);
  bundle = $state<Bundle | null>(null);
  /** The dev server's checkouts: kept apart from `bundle`, which is the build paired with this page. */
  live = $state<LiveBundleState>({ bundle: null, revision: null, error: null });
  private liveLoader = new LiveBundleLoader(this.live, (method) => this.liveBundle(method),
    (zip) => readBundle(zip, SOURCE));
  get localBundle(): Bundle | null { return this.live.bundle; }
  lines = $state<string[]>(keptLog());
  error = $state<string | null>(null);
  /** the install that `error` is about: the mods it was to bring, and the one that most likely crashed it */
  failed = $state.raw<{ mods: NamedMod[]; suspect: NamedMod | null } | null>(null);
  /** set when WebUSB cannot claim the DUML interface (Connect shows the combined driver/udev help box) */
  claimError = $state<string | null>(null);
  /** who has the goggles instead, when that is why the last operation failed (only the desktop app knows) */
  held = $state<UsbHolders | null>(null);
  private heldRetry: () => Promise<unknown> = () => this.connect();
  /** the first link interface is held (another tab, browser or program): this page uses ADB and
   *  does not try the link again until Reconnect */
  linkBusy = $state<string | null>(null);
  /** the session is ending because this page asked (stop, pause): the link will not answer */
  private ended = false;
  /** the browser's device list was closed without a choice: a hint, not an error */
  noneChosen = $state(false);
  busy = $state<string | null>(null);
  /** the mod that was saved last: its card shows "Saved" in place of "Auto-saves" for a moment
   *  (the pill keeps its width, so nothing moves) */
  savedFor = $state<string | null>(null);
  private savedTimer: ReturnType<typeof setTimeout> | undefined;
  /** An operation runs that the Mods page would get in the way of; a short save of a setting does not count. */
  get occupied() { return !!this.op || (!!this.busy && this.busy !== "Saving"); }
  /** progress of the operation that is running (install, update, restart, save) */
  progress = $state<Timeline | null>(null);
  /** what that operation is, for the progress view */
  op = $state<{ kind: OpKind; title: string } | null>(null);
  /** the mods run (the loader's early report), tgd's full check is still to come */
  finalCheck = $state(false);
  /** a commit ended without its answer: tgd may still be writing /vendor; the warning stays until
   *  a status shows /vendor read-only again */
  writeUnknown = $state(false);
  /** why the last "Check status" did not lift `writeUnknown` */
  writeCheckError = $state<string | null>(null);
  /** counts presses on controls the running operation disabled: the progress flashes */
  nudges = $state(0);
  devMode = $state(stored("tg.dev", false));
  /** Allow untrusted mods for this page session only. */
  allowUntrusted = $state(false);
  needClick = $state(false);
  /** the page lost the goggles (unplugged, adb gone, two status reads in a row failed): what
   *  `status` says is the last sighting, not what the goggles do now */
  lost = $state(false);
  /** pending firmware question: the flow waits for the user's answer */
  fwQuestion = $state<{ fw: FirmwareInfo; when: "connect" | "install"; answer: (ok: boolean) => void } | null>(null);
  /** the /app page is open: the only page that shows the device question (Connect is only there) */
  appOpen = false;
  /** pending question about a device the handshake did not identify */
  deviceQuestion = $state<{ id: UnknownDevice; device: USBDevice; answer: (ok: boolean) => void } | null>(null);
  /** the user said yes to this untested firmware (asked once per connection) */
  fwAccepted = $state(false);
  /** pending risk question: the flow waits for the user's answer */
  riskQuestion = $state<{ answer: (ok: boolean) => void } | null>(null);

  /** the status poll (see HEALTH_MS); runs while a connection is open */
  private healthTimer: ReturnType<typeof setInterval> | undefined;
  private healthFails = 0;
  /** restore() is picking the goggles up: findLink waits, no two hellos on one interface */
  private restoring = false;
  /** the server over ADB, started once per ADB connection (it ends with the connection) */
  private adbG: { dev: WebAdbDevice; p: Promise<LinkGoggles> } | null = null;

  constructor() {
    // WebUSB says when the cable goes: an ADB-only connection (or one whose transport died
    // silently) would otherwise look connected until the next click
    if (typeof navigator === "undefined" || !navigator.usb) return;
    navigator.usb.addEventListener("disconnect", (e) => this.usbGone(e.device));
    navigator.usb.addEventListener("connect", (e) => void this.usbBack(e.device));
  }

  /** WebUSB's connect while the goggles are lost: the same ones are picked up again; other goggles
   *  are a new Connect that forgets the lost ones, as Reconnect does. Others that offer neither the
   *  link nor ADB need a click to connect: until then the page keeps waiting for the lost ones. */
  private async usbBack(d: USBDevice) {
    if (!this.lost || this.busy) return;
    if (!this.usb || sameUsbDevice(d, this.usb)) { await this.restore(); return; }
    if (!hasLink(d) && !(await grantedAdbDevice(d).catch(() => undefined))) return;
    if (this.lost && !this.busy) await this.reconnect();
  }

  /** the page's own log, kept across a reload of the page (sessionStorage, bounded) */
  log = (s: string) => { this.lines = [...this.lines.slice(1 - LINES), stamped(s)]; keepLog(this.lines); };

  /** What the browser did (USB, ADB, check steps) for the report. The report must stay free of
   *  serial numbers, so the device label of the "connected" line is masked; the Logs tab shows
   *  `lines` (the label included). */
  get hostLog(): string[] { return this.lines.map(maskDeviceLabel); }

  get healthy() { return isHealthy(this.status); }
  /** running for display: healthy, or the early report says so */
  get running() { return isRunning(this.status); }
  get suspect() { return suspect(this.status); }
  /** Whether going on without this mod can be offered; not while it is unknown what is on the goggles. */
  canLeaveOut(id: string | null | undefined): boolean {
    const pending = draft.fits(this.status) ? [...draft.selectedMods.map((mod) => mod.id), ...draft.selectedLocal, ...this.failed?.mods.map((mod) => mod.id) ?? []] : [];
    return !this.writeUnknown && canLeaveOut(id, this.status?.mods?.map((mod) => mod.id) ?? [], pending);
  }
  /** what this site's bundle would change on the goggles (a new version, a changed mod), or null */
  get update(): Update | null {
    if (!this.status?.installed || !this.bundle) return null;
    return this.status.mods?.some((mod) => mod.kind !== "core")
      ? platformUpdateFor(this.status, this.bundle)
      : updateFor(this.status, this.bundle);
  }
  /** What this site's bundle would change when it is older than what the goggles run (developer
   *  mode only: the normal install never goes back) */
  get downgrade(): Update | null {
    if (!this.devMode || !this.status?.installed || !this.bundle) return null;
    return this.status.mods?.some((mod) => mod.kind !== "core")
      ? platformDowngradeFor(this.status, this.bundle)
      : downgradeFor(this.status, this.bundle);
  }
  /** Reachable, but in DJI's own USB mode: the control interfaces (PC apps, the PC Display panel)
   *  need the tinkerglass mode, which only a power-on start enters by itself. */
  get usbStock(): boolean {
    const u = this.status?.usb;
    return !!u && u.enabled && !u.active && !u.restart && !this.link && !!this.status?.installed;
  }
  /** A boot.rc with another USB layout still loaded (an update without a restart): the switch
   *  waits for the next restart. Shown with the control link up too: the previous layout's mode
   *  can carry it. */
  get usbRestart(): boolean {
    const u = this.status?.usb;
    return !!u?.restart && u.enabled && !u.active && !!this.status?.installed;
  }
  get bootState(): BootStartState { return bootStartState(this.status, !!this.fw?.bootStart); }

  /** Developer tools (terminal, remote screen, file pull) run over the control link too, so
   *  toggling developer mode does not switch transports. */
  setDevMode(on: boolean) {
    this.devMode = on;
    if (!on) this.allowUntrusted = false;
    store("tg.dev", on);
  }

  /** The connected goggles; the Goggles 3 while none are. */
  private get platform(): string { return this.dev?.firmware?.platform ?? this.fw?.platform ?? targetPlatform(); }

  /** How these goggles are installed and started. */
  get backend() { return backendOf(this.fw); }

  /** Opens the goggles' dji_services channel, for the backend that works through it. */
  private serviceChannel = async (): Promise<ServiceChannel> => {
    if (!this.fw?.blackbox) throw new Error(`${this.fw?.platform ?? "this platform"} has no dji_services channel`);
    const usb = this.dev?.usb ?? this.usb;
    if (!usb) throw new Error("the dji_services channel needs the goggles on USB");
    const duml = await dumlUsb();
    const h = duml === navigator.usb ? await blackboxLinkOn(usb, this.log) : await openBlackboxLink(duml, { log: this.log, pick: async () => sameGoggles(await duml.getDevices(), usb) });
    return { run: makeBlackboxServiceRunner(this.fw.blackbox, h.link), close: h.close };
  };

  /** Sessions run as at boot, exactly as from tg (same core code). */
  private session(): SessionOpts & HostOpts {
    return {
      log: this.log,
      service: this.serviceChannel,
      session: (p) => { if (this.progress) { this.progress.session = p; this.progress.sessionAt = Date.now(); } },
      running: (s) => { this.status = s; },
      // tgd's lines while it works; `writing`: the dangerous write (no power-off now)
      detail: (line, writing) => {
        this.log(`  ${writing ? "[writing] " : ""}${line}`);
        if (this.progress) { this.progress.writing = writing; this.progress.detail = line; this.progress.detailAt = Date.now(); }
      },
      reconnect: this.relink,
    };
  }

  /** A new link after the one in use went during an operation: the same USB interface first
   *  (a session switch restarts core.link: no re-enumeration), else ADB with the page's server.
   *  `ended`: this page stopped the session, and core.link with it: nothing answers on the link
   *  until the next start, so straight to ADB. */
  private relink = async (o?: { ended?: boolean }): Promise<LinkGoggles> => {
    // the device granted now: a USB-mode switch re-enumerates the goggles, so `this.usb` may be gone
    // the same goggles: an operation must not move to another pair granted to this page
    const d = this.outdated || o?.ended ? undefined : await this.tinkerglassDevice(this.usb ?? undefined);
    if (d) {
      for (let i = 0; i < 3; i++) {
        try {
          await this.closeLink();
          await this.openLink(d);
          this.log("the control link is back");
          return this.g!;
        } catch (e) {
          if (e instanceof InterfaceBusy) { this.linkBusy = e.message; break; }
          await sleep(1000);
        }
      }
    }
    await this.closeLink();
    this.log(o?.ended ? "the session stopped, and the control link with it: using ADB" : "the control link did not come back: using ADB");
    // the caller closed the link it had (Conn.relink): a server cached for ADB is that one
    this.dropServer();
    if (!this.dev) this.adopt(await this.connectAdb());
    return this.overAdb(this.dev!);
  };

  /** The goggles for a change: the USB link when it can do it (`linkOk`), else ADB with the
   *  page's server for the step (and back to the link afterwards). */
  private async changing<T>(linkOk: boolean, fn: (g: LinkGoggles) => Promise<T>): Promise<T> {
    if (linkOk && this.link && this.g?.via === "usb") return fn(this.g);
    return this.withAdb(async (dev) => fn(await this.overAdb(dev)));
  }

  private sessionFailed(r: SessionResult): never {
    throw new Error(r.status?.session.running
      ? "The mods did not pass their health check (see Logs)."
      : `The mods stopped${r.status?.last_crash ? `: ${r.status.last_crash}` : " (see Logs)."}`);
  }

  /** A session operation (restart, applying settings) with the progress view's timeline. */
  private async watched(kind: "restart" | "save", title: string, fn: () => Promise<SessionResult>) {
    this.op = { kind, title };
    // a restart of a running session reloads its UI (no stock UI, nothing to settle); a stopped
    // one starts, and tgd logs a settle wait if the stock UI is young (the view picks it up)
    this.progress = timeline(["start", "health"], Date.now(), { step: "start" });
    try {
      const r = await fn();
      this.status = r.status;
      if (!r.ok) this.sessionFailed(r);
    } finally {
      this.progress = null;
      this.op = null;
      await this.refresh().catch(() => {});
    }
  }

  private bundlePlatform: string | null = null;

  /** This site's build for the connected goggles (the Goggles 3's while none are connected). */
  async loadBundle(): Promise<Bundle> {
    const platform = this.platform;
    if (this.bundle && this.bundlePlatform === platform) return this.bundle;
    this.bundle = null;
    // the bundles are copied into static/ at build time (tg web, CI), so they are not typed assets
    const site = BUNDLES[platform];
    const r = site && await fetch((asset as (p: string) => string)(site.path));
    if (!r?.ok) throw new Error(`this site has no tinkerglass build for ${platformName(platform)} (run tg web --platform=${platform}, or use the release build)`);
    const zip = new Uint8Array(await r.arrayBuffer());
    // app and bundle are one pair: never install a bundle of another deploy with this code
    if (site.sha256 && (await sha256Hex(zip)) !== site.sha256)
      throw new Error("this page and the mod bundle on the server are from different versions of the site (it was just updated): reload the page");
    const bundle = await readBundle(zip, SOURCE);
    requireBundleFor(bundle, platform);
    if (platform !== this.platform) return this.loadBundle();   // other goggles meanwhile
    this.bundlePlatform = platform;
    return this.bundle = bundle;
  }

  /** `ifChanged`: download only when the dev server has rebuilt since the last load. */
  async loadLiveBundle(ifChanged = false): Promise<Bundle | null> {
    if (!import.meta.env.DEV || !import.meta.env.VITE_TG_LIVE_BUNDLE) return null;
    return (await this.liveLoader.load(ifChanged)).bundle;
  }

  /** The running operation when it writes an install to the goggles: the one not to break off. */
  get writing(): string | null { return this.busy && WRITES.has(this.busy) ? this.busy : null; }

  /** the operations (`guard` calls) that have not ended yet, the newest last */
  private labels: string[] = [];
  /** Run one operation: `busy` names it (an update waits for it, see UpdateNotice), errors
   *  end up in `error`. Of several nested or overlapping ones, `busy` names the newest that
   *  still runs. */
  private async guard(label: string, fn: () => Promise<void>): Promise<boolean> {
    if (!this.busy) { this.error = null; this.failed = null; this.claimError = null; this.noneChosen = false; this.held = null; }
    this.labels.push(label);
    this.busy = label;
    // shared locks coexist: overlapping and nested calls each hold their own
    try { await holdBusyLock(fn); return true; } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof NoDeviceChosenError) { this.noneChosen = true; this.log(msg); return false; }
      // disconnect() answered the device question: the refusal is the user's own, not an error
      if (e instanceof UnknownDeviceError && this.disconnected) { this.log(msg); return false; }
      if (e instanceof UsbClaimError) this.claimError = e.reason ?? "";
      else this.error = msg;   // also a nested step (a setting saved while a final check runs)
      this.log(`error: ${msg}`);
      if (e instanceof UsbHeld || e instanceof UsbClaimError) {
        this.heldRetry = label === "Starting" ? this.start : label === "Connecting" ? this.connect
          : async () => { await this.disconnect(); await this.connect(); };
        const held = await desktopBridge()?.usbHolders().catch(() => null) ?? null;
        // adb takes only the ADB interface: that another one could not be claimed is no sign of it
        this.held = held && e instanceof UsbClaimError ? { ...held, adb: held.adb && held.programs.includes("adb") } : held;
      }
      return false;
    } finally {
      this.labels.splice(this.labels.lastIndexOf(label), 1);
      this.busy = this.labels.at(-1) ?? null;
      // a link that could not be opened while an operation ran is tried again now; one that went
      // with a session this page stopped is not tried at all (ADB reads the stopped state)
      if (!this.busy && !this.g && !this.dev && this.usb) {
        const ended = this.ended;
        this.ended = false;
        if (ended) void this.fallBack(true);
        else void this.findLink();
      }
    }
  }

  /** End the adb server that has the goggles, and go on with what it stopped. */
  stopAdb = async () => {
    const retry = this.heldRetry;
    await this.guard("Stopping adb", async () => { await desktopBridge()!.stopAdb(); });
    if (!this.error) await retry();
  };

  /** ADB to the goggles in use (any granted ones before that). */
  private connectAdb(usb = this.usb): Promise<WebAdbDevice> {
    return WebAdbDevice.connect(false, usb ?? undefined, this.fw?.platform);
  }

  private setFw(fw: FirmwareInfo | null) {
    this.fw = fw;
    connection.fw = fw;
  }

  // ---- the control link ------------------------------------------------------------------

  /** A granted device in the tinkerglass USB mode (it has link interfaces); with `same`, only
   *  those goggles, whatever USBDevice a re-enumeration gave them. */
  private async tinkerglassDevice(same?: USBDevice): Promise<USBDevice | undefined> {
    const ds = typeof navigator !== "undefined" && navigator.usb ? await navigator.usb.getDevices() : [];
    return ds.find((d) => (!same || sameUsbDevice(d, same)) && hasLink(d));
  }

  /** ADB again after a link attempt closed it: the link is held by another program, so this page
   *  stays on ADB until the user clicks Reconnect (which clears `linkBusy`). */
  private async backOnAdb(): Promise<void> {
    if (this.dev || this.disconnected) return;
    try {
      if (!(await grantedAdbDevice().catch(() => undefined)) || this.disconnected) return;
      // a disconnect while this waits wins: nothing is adopted after it
      const d = await this.connectAdb();
      if (this.disconnected) { await d.close().catch(() => {}); return; }
      this.adopt(d);
      const status = await this.adbStatus(d);
      if (!this.disconnected) this.status = status;
    } catch (e) {
      this.log(`ADB: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Hello on the first link interface, then the status and settings events. Throws when
   *  nothing answers (the mods are not running), and InterfaceBusy when another tab, browser or
   *  program holds it (the second interface is theirs). ADB is let go first: one transport at a time. */
  /** an openLink under way: withAdb waits for it, so the link and ADB are never both set */
  private linkOpening: Promise<void> | null = null;

  private async openLink(d: USBDevice) {
    const p = this.openLinkNow(d);
    this.linkOpening = p;
    try { await p; } finally { if (this.linkOpening === p) this.linkOpening = null; }
  }

  private async openLinkNow(d: USBDevice) {
    await this.closeAdb();
    let link: ControlLink;
    try {
      link = await connectLink(d, Role.WEB_APP, CLIENT, { order: "first-only" });
    } catch (e) {
      if (e instanceof OutdatedGoggles) this.outdated = { version: e.version, protocol: e.protocol };
      throw e;
    }
    // a disconnect while this waited wins: nothing is adopted after it
    if (this.disconnected) {
      await link.close().catch(() => {});
      if (d.opened) await d.close().catch(() => {});
      throw new Error("disconnected while the control link opened");
    }
    this.outdated = null;
    this.usb = d;
    this.link = link;
    this.g = new LinkGoggles(link, "usb");
    link.onEvent((e) => this.onLinkEvent(link, e));
    await link.subscribe([Topic.STATUS, Topic.CONFIG]);
    this.linkBusy = null;
    this.ended = false;
    this.log(`control link: tinkerglass ${link.welcome?.version ?? "?"} over USB`);
  }

  private onLinkEvent(link: ControlLink, e: LinkEvent) {
    const g = this.g;
    if (link !== g?.link) return;
    if (e.$case === "status") void this.refresh().catch(() => {});
    else if (e.$case === "config") this.configTick++;
    else if (g.via === "usb") this.linkGone();
    else this.dropServer();
  }

  /** The link ended: the session stopped (or is restarting). An operation that runs reconnects
   *  itself (`relink`). Otherwise the page connects again in the default order — the link once,
   *  then ADB (which reads the status also when nothing runs); the transport that answers is
   *  kept, a working one is never switched. Without either it looks for a new session every
   *  two seconds. */
  private linkGone() {
    void this.closeLink();
    if (this.busy) return;               // the operation that ran ends in the guard's finally
    const ended = this.ended;
    this.ended = false;
    if (this.status) this.status = { ...this.status, session: { running: false, info: null, health: null } };
    void this.fallBack(ended);
  }

  /** `skipLink`: the session ended because this page stopped it — no Hello on an interface whose
   *  server is gone (it would hang for the write timeout and leave the claim behind). */
  private async fallBack(skipLink = false) {
    if (this.link || this.dev || this.busy || this.disconnected) return;
    this.log(skipLink ? "the control link went with the session: connecting ADB"
      : "the control link went: connecting again (the link first, else ADB)");
    // the default order: the link once, then ADB; restore() does exactly that
    await this.restore(skipLink);
    if (!this.link && !this.dev && !this.disconnected && this.usb) void this.findLink();
  }

  private async closeLink() {
    const link = this.link;
    this.link = null;
    if (this.g?.via === "usb") this.g = null;
    await link?.close().catch(() => {});
  }

  /** Status, settings and files over ADB: the page's bundle's server on the goggles, pushed and
   *  started once per ADB connection. */
  private overAdb(dev: WebAdbDevice): Promise<LinkGoggles> {
    if (this.adbG?.dev === dev) {
      const cached = this.adbG.p;
      return cached.then((g) => {
        if (!g.link.isClosed) return g;
        if (this.adbG?.dev === dev) this.dropServer();
        return this.overAdb(dev);
      });
    }
    const mine = { dev } as { dev: WebAdbDevice; p: Promise<LinkGoggles> };
    mine.p = (async () => {
      let link: ControlLink;
      try {
        link = await connectAdb(dev, serverOf(await this.loadBundle(), dev.firmware), Role.WEB_APP, CLIENT, this.log);
      } catch (e) {
        // goggles that stay enforcing: refused once, with why; nothing retries it (a retry
        // cannot change it), the page lets go of the goggles
        if (e instanceof StaysEnforcing) await this.refuse(e);
        throw e;
      }
      if (this.dev !== dev || this.adbG !== mine) {
        await link.close().catch(() => {});
        throw new Error("ADB was let go while its server started");
      }
      link.onEvent((e) => this.onLinkEvent(link, e));
      await link.subscribe([Topic.STATUS, Topic.CONFIG]);
      return (this.g = new LinkGoggles(link, "adb"));
    })();
    this.adbG = mine;
    mine.p.catch(() => { if (this.adbG === mine) this.adbG = null; });
    return mine.p;
  }

  /** The goggles cannot be used (SELinux stays enforcing): let go of them, say why. */
  private async refuse(e: Error) {
    this.log(`refused: ${e.message}`);
    await this.disconnect();
    this.error = e.message;
  }

  private async adbStatus(dev: WebAdbDevice) {
    return (await this.overAdb(dev)).status();
  }

  /** Stop the server over ADB (the next read starts a new one). */
  private dropServer() {
    const a = this.adbG;
    this.adbG = null;
    if (this.g?.via === "adb") this.g = null;
    void a?.p.then((g) => g.link.close(), () => {}).catch(() => {});
  }

  /** Let go of ADB and its server. */
  private async closeAdb() {
    const dev = this.dev;
    this.dropServer();
    this.dev = null;
    await dev?.close().catch(() => {});
  }

  private finding = false;
  private linkTries = 0;
  private async findLink() {
    if (this.finding || this.linkBusy) return;
    this.finding = true;
    try {
      while (!this.link && this.usb && !this.disconnected) {
        if (!this.busy && !this.dev && !this.restoring) {
          try {
            await this.openLink(this.usb);
            await this.refresh();
            this.linkTries = 0;
            break;
          } catch (e) {
            await this.closeLink();
            // the interface is held by another program: a retry cannot help, stay on ADB
            if (e instanceof InterfaceBusy) {
              this.linkBusy = e.message;
              this.log(`control link: ${e.message}; staying on ADB`);
              break;
            }
            // once: the log must say why the app is left without a way to the goggles
            if (this.linkTries++ === 0) this.log(`control link: ${e instanceof Error ? e.message : String(e)}; retrying while nothing else uses USB`);
          }
        }
        await sleep(2000);
      }
    } finally {
      this.finding = false;
      if (!this.link) this.linkTries = 0;    // the next episode logs its first failure again
    }
    if (this.linkBusy) await this.backOnAdb();
  }

  /** ADB for one operation. With the link in use, the link is closed first and ADB connected
   *  for the step; afterwards the link takes over again if it can (see backToLink). */
  private async withAdb<T>(fn: (dev: WebAdbDevice) => Promise<T>): Promise<T> {
    await this.linkOpening?.catch(() => {});
    if (!this.dev) {
      await this.closeLink();
      this.log("connecting ADB for this step…");
      this.adopt(await this.connectAdb());
    }
    try {
      return await fn(this.dev!);
    } finally {
      await this.backToLink(true);
      // staying on ADB: settings and files go through its server
      if (this.dev && !this.g) await this.overAdb(this.dev).catch(() => {});
    }
  }

  /** From ADB back to the link, if the link can take over: the tinkerglass USB mode with the
   *  mods running, a control interface granted, and nothing that keeps ADB (an install that
   *  speaks an older protocol). */
  private async backToLink(say: boolean) {
    if (this.linkBusy) return;
    const s = this.status;
    if (!this.dev || !this.usb || !linkCanTakeOver({ running: !!s?.session.running, usbActive: !!s?.usb.active, outdated: !!this.outdated })) return;
    const d = await this.tinkerglassDevice();
    if (d) await this.releaseAdb(d);
    else if (say) this.log("control link: the tinkerglass USB mode is active but no control interface is granted; staying on ADB");
  }

  /** Let go of ADB and use the link again (now, or once the mods run). `d` is the device as it is
   *  granted now: a USB-mode switch re-enumerates the goggles, so `this.usb` may be the old one. */
  private async releaseAdb(d: USBDevice) {
    this.usb = d;
    await this.closeAdb();
    try {
      await this.openLink(d);
      this.status = await this.g!.status();
    } catch (e) {
      await this.closeLink();
      if (e instanceof InterfaceBusy) {
        this.linkBusy = e.message;
        this.log(`control link: ${e.message}; staying on ADB`);
        await this.backOnAdb();
        return;
      }
      this.log(`control link: ${e instanceof Error ? e.message : String(e)}; retrying while the page is open`);
      if (this.status) this.status = { ...this.status, session: { running: false, info: null, health: null } };
      void this.findLink();
    }
  }

  /** Connect: the control link when the goggles are in the tinkerglass mode and the mods run;
   *  else a granted ADB device, else enable ADB over DUML first. */
  connect = () => this.connecting(true);

  /** `ask`: the user clicked, so the risks may be asked for; the app that connects by itself leaves them to that click. */
  private connecting = (ask: boolean) => this.guard("Connecting", async () => {
    this.screen = "connecting";
    this.stage = "usb";
    this.connectWait = null;
    // a restore that a disconnect overtook gives up only while `disconnected` is still set
    while (this.restoring) await sleep(100);
    this.linkBusy = null;
    this.ended = false;
    this.disconnected = false;
    this.lost = false;
    this.needClick = false;
    try {
      if (await this.tryLink()) return;
      let dev: WebAdbDevice | null = null;
      if (await grantedAdbDevice()) dev = await this.connectAdb(null);
      else if (!ask && !stored(RISKS_KEY, false)) { this.screen = "start"; return; }
      else {
        const usb = await dumlUsb();
        const r = await enableAdb(usb, {
          log: this.log,
          onProgress: (p) => { this.connectWait = updateConnectWait(this.connectWait, p, Date.now()); },
          // the desktop app grants DJI's devices, and its own connecting has no click, which requestDevice needs
          ...(desktopBridge() ? { pick: async () => (await usb.getDevices())[0] ?? usb.requestDevice({ filters: [{ vendorId: device.usb.vid }] }) } : {}),
          allowScan: this.devMode && stored("tg.scan", false),
          confirmEnable: () => this.acceptRisks(),
          confirmFirmware: async (fw) => fw.status === "supported" || await this.askFirmware(fw, "connect"),
          confirmUnknownDevice: (id, d) => this.askUnknownDevice(id, d),
        });
        this.connectWait = null;
        this.setFw(r.alreadyEnabled ? null : r.firmware);
        // the goggles picked just now may be in the tinkerglass mode
        if (r.alreadyEnabled && await this.tryLink()) return;
        this.stage = "waiting";
        this.log("waiting for the goggles to come back in ADB mode…");
        // they re-enumerate within a few seconds; look twice a second. The N3 runs the switch twice
        // (its service channel does that to every command): wait until they stay for two seconds
        const twice = !!this.fw?.blackbox;
        let seen: USBDevice | undefined, same = 0, held = 0;
        for (let i = 0; i < (twice ? 60 : 30) && !dev; i++) {
          await sleep(500);
          const d = (await grantedAdbDevice().catch(() => undefined))?.raw;
          same = d && d === seen ? same + 1 : 0;
          seen = d;
          try { if (d && same >= (twice ? 4 : 0)) dev = await this.connectAdb(null); }
          catch (e) { if (e instanceof UsbHeld && ++held === 2) throw e; /* else settling */ }
        }
        if (!dev) { this.needClick = true; this.screen = "start"; this.log("click Connect again to choose the goggles in ADB mode"); return; }
      }
      this.dev = dev;
      try { await this.afterConnect(); } catch (e) {
        if (this.disconnected) throw e;   // refused: a retry cannot change it
        this.log(`connecting once more after: ${e instanceof Error ? e.message : String(e)}`);
        await this.closeAdb();
        this.dev = await this.connectAdb(dev.usb);
        await this.afterConnect();
      }
    } catch (e) {
      this.screen = "start";
      // the reason the link was not used comes first: ADB was only the fallback
      if (this.linkBusy && !(e instanceof UsbClaimError || e instanceof UsbHeld))
        throw new Error(`${this.linkBusy} ADB did not answer either: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    } finally {
      this.connectWait = null;
    }
  });

  /** Connect without a click (the desktop app): when goggles are plugged in, nothing runs and the user did not disconnect. */
  async autoConnect(): Promise<void> {
    const may = () => !(this.g || this.busy || this.disconnected || this.lost || this.screen !== "start");
    if (may() && (await navigator.usb.getDevices()).length && may()) await this.connecting(false);
  }

  /** Second click after enabling (some systems need a fresh permission). */
  pickDevice = () => this.guard("Connecting", async () => {
    this.linkBusy = null;
    this.dev = await WebAdbDevice.connect(true, undefined, this.fw?.platform);
    this.needClick = false;
    this.screen = "connecting";
    try { await this.afterConnect(); } catch (e) { this.screen = "start"; throw e; }
  });

  /** The link, if a granted device is in the tinkerglass mode and the mods answer. */
  private async tryLink(): Promise<boolean> {
    const d = await this.tinkerglassDevice();
    if (!d) return false;
    this.stage = "reading";
    try {
      await this.openLink(d);
      this.status = await this.g!.status();
    } catch (e) {
      // also a link without a status: left open, its interfaces stay claimed and the next
      // Connect hangs on them
      if (e instanceof InterfaceBusy) this.linkBusy = e.message;
      this.log(`control link: ${e instanceof Error ? e.message : String(e)}; using ADB`);
      await this.closeLink();
      return false;
    }
    connection.connected = true;
    this.clock = null;   // maybe other goggles
    this.startHealth();
    if (!this.fw?.version && this.status?.build.current) {
      const platform = this.fw?.platform ?? detectPlatform(this.status.build.current) ?? targetPlatform();
      this.setFw(firmwareInfo(firmwareFromBuild(this.status.build.current, platform), platform));
    }
    await this.loadBundle();
    this.screen = this.status?.installed ? "overview" : "install";
    return true;
  }

  /** The risks, accepted once per browser before ADB is first enabled over DUML. Remembered, as
   *  DUML runs again after every restart without a running session (ADB does not persist); a
   *  connection that needs no DUML (ADB already on, the link) was modified before and is not asked. */
  private acceptRisks(): Promise<boolean> {
    if (stored(RISKS_KEY, false)) return Promise.resolve(true);
    return new Promise((resolve) => {
      this.riskQuestion = { answer: (ok) => { this.riskQuestion = null; if (ok) store(RISKS_KEY, true); resolve(ok); } };
    });
  }

  answerRisks(ok: boolean) {
    this.riskQuestion?.answer(ok);
  }

  confirmRisks = (): Promise<boolean> => this.acceptRisks();

  private askFirmware(fw: FirmwareInfo, when: "connect" | "install"): Promise<boolean> {
    return new Promise((resolve) => {
      this.fwQuestion = { fw, when, answer: (ok) => { this.fwQuestion = null; if (ok) this.fwAccepted = true; resolve(ok); } };
    });
  }

  answerFirmware(ok: boolean) {
    this.fwQuestion?.answer(ok);
  }

  private async askUnknownDevice(id: UnknownDevice, device: USBDevice): Promise<boolean> {
    // left /app during the handshake (nothing would show the question), or unplugged before the
    // question was there for usbGone to answer: refused, as "Stop here"
    if (!this.appOpen || !(await navigator.usb.getDevices()).includes(device)) return false;
    return new Promise((resolve) => {
      this.deviceQuestion = { id, device, answer: (ok) => { this.deviceQuestion = null; resolve(ok); } };
    });
  }

  answerDevice(ok: boolean) {
    this.deviceQuestion?.answer(ok);
  }

  private async afterConnect() {
    const dev = this.dev!;
    this.usb = dev.usb;
    this.stage = "reading";
    this.log(`connected (${dev.label})`);
    connection.connected = true;
    this.clock = null;   // maybe other goggles
    this.startHealth();
    this.noteFw(dev);
    const g = await this.overAdb(dev);
    this.status = await g.status();
    this.screen = this.status?.installed ? "overview" : "install";
  }

  refresh = async () => {
    if (await this.readStatus() && this.status?.vendor_ro === true) this.writeUnknown = false;
  };

  /** The warning's "Check status": only a status just read from the goggles lifts it. */
  checkWrite = async () => {
    try {
      if (!(await this.readStatus())) throw new Error("not connected to the goggles: connect them first");
      if (this.status?.vendor_ro !== true) throw new Error("/vendor is not reported read-only yet: wait a moment and check again");
      this.writeUnknown = false;
      this.writeCheckError = null;
    } catch (e) {
      this.writeCheckError = `The check did not succeed: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  /** false when there is no connection to read from */
  private readStatus = async () => {
    if (this.link && this.g) { this.status = await this.g.status(); return true; }
    const dev = this.dev;
    if (!dev) return false;
    try { this.status = await this.adbStatus(dev); } catch (e) {
      try {
        if (!(await this.reopenAdb(dev))) return false;
        this.status = await this.adbStatus(dev);
      } catch { throw e; }
    }
    return true;
  };

  private async reopenAdb(dev: WebAdbDevice) {
    if (this.dev !== dev) return false;
    if (this.adbG?.dev === dev) this.dropServer();   // it ends with the transport
    await dev.reconnect();
    if (this.dev !== dev) {
      await dev.close();
      return false;
    }
    this.usb = dev.usb;
    return true;
  }

  // ---- noticing a lost connection -----------------------------------------------------------

  /** Start (or keep) the status poll: from the moment a connection is open. */
  private startHealth() {
    this.healthFails = 0;
    if (this.healthTimer === undefined) this.healthTimer = setInterval(() => void this.healthTick(), HEALTH_MS);
  }

  /** The same status only once: every effect that watches `status` would otherwise run again
   *  with every poll (the mod cards re-read their settings, the overview the storage). */
  private putStatus(s: TgdStatus | null) {
    if (this.status === s || (this.status && s && JSON.stringify(this.status) === JSON.stringify(s))) return;
    this.status = s;
  }

  /** One read of the status, so a dead transport or a stopped session is noticed by itself.
   *  Two misses in a row (a single one is a hiccup) mark the connection lost; the goggles
   *  coming back on USB, or the Reconnect button, picks it up again. */
  private async healthTick() {
    if (this.busy || this.disconnected || this.lost || this.restoring || !this.usb) return;
    // with neither a link nor ADB there is nothing to ask: findLink is re-opening the link
    if (!this.link && !this.dev) return;
    const ask = async () => {
      if (this.link && this.g) this.putStatus(await this.g.status());
      else if (this.dev) this.putStatus(await this.adbStatus(this.dev));
    };
    try {
      await ask();
      this.healthFails = 0;
      return;
    } catch { /* counted below */ }
    if (++this.healthFails < 2) return;
    // A link that stopped answering is a session that stopped (mods stopped, crashed or
    // disabled elsewhere), or a dead transport. Drop it and let restore() try the link again,
    // then ADB, which can read the status also when nothing runs: the overview then shows the
    // stopped session instead of the last sighting. It says lost only if neither answers.
    if (this.link) {
      await this.closeLink();
      this.healthFails = 0;
      await this.restore();
      if (!this.link && !this.dev) this.markLost();
      return;
    }
    // an ADB transport often just needs a new connection (adbd restarted, the goggles
    // re-enumerated): try that before calling it lost
    if (this.dev) {
      const dev = this.dev;
      try {
        if (await this.reopenAdb(dev)) { await ask(); this.healthFails = 0; }
        return;
      } catch (e) { if (this.dev !== dev || e instanceof StaysEnforcing) return; }
    }
    this.markLost();
  }

  private markLost() {
    this.lost = true;
    this.healthFails = 0;
    this.log("the goggles stopped answering; waiting for them to come back");
  }

  /** WebUSB's disconnect: the goggles were unplugged (or their port reset). Not while an
   *  operation runs: a USB-mode switch and an install drop the transport by design. */
  private usbGone(d: USBDevice) {
    // the device asked about is gone: "Continue anyway" could only fail on it (before the busy check:
    // the connect waiting on the answer is what holds busy)
    if (d === this.deviceQuestion?.device) this.deviceQuestion.answer(false);
    const same = !!this.usb && (d === this.usb || (d.vendorId === this.usb.vendorId && d.productId === this.usb.productId
      && (!d.serialNumber || !this.usb.serialNumber || d.serialNumber === this.usb.serialNumber)));
    if (this.busy || !same) return;
    this.lost = true;
    this.healthFails = 0;
    this.outdated = null;   // other goggles may come next; these say so again at their next hello
    this.log("the goggles were unplugged");
  }

  /** The goggles are on the bus again (or the user asked): the link first, else ADB, which can
   *  read the status also when the mods are stopped. Only the same goggles: what this page knows
   *  (model, firmware, a reviewed plan) is theirs; other goggles are a new Connect (`reconnect`).
   *  Never throws: a still failing attempt is just logged and the next USB connect event or click
   *  tries again. True when the goggles answer again. */
  private async restore(skipLink = false): Promise<boolean> {
    if (this.disconnected || this.restoring) return false;
    this.restoring = true;
    this.clock = null;   // the goggles may have restarted since it was read
    const same = this.usb ?? undefined;
    try {
      const d = skipLink ? undefined : await this.tinkerglassDevice(same);
      if (d) {
        try {
          await this.openLink(d);
          const status = await this.g!.status();
          if (this.disconnected) return false;
          connection.connected = true;
          this.status = status;
          this.lost = false;
          this.healthFails = 0;
          this.log("the control link is back");
          return true;
        } catch (e) { /* the mods are not running: ADB reads the status */
          if (e instanceof InterfaceBusy) this.linkBusy = e.message;
          await this.closeLink();
        }
      }
      if (!(await grantedAdbDevice(same).catch(() => undefined)) || this.disconnected) return false;
      await this.closeAdb();
      const dev = await this.connectAdb(same ?? null);
      if (this.disconnected) { await dev.close().catch(() => {}); return false; }
      this.adopt(dev);
      const status = await this.adbStatus(dev);
      if (this.disconnected) return false;
      connection.connected = true;
      this.status = status;
      this.lost = false;
      this.healthFails = 0;
      this.log("reconnected over ADB");
      return true;
    } catch (e) {
      if (!(e instanceof StaysEnforcing)) this.log(`reconnect: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      this.restoring = false;
    }
  }

  /** The Reconnect button after a lost connection (and after another program held the link), and
   *  other goggles on the bus: the same goggles again, else a new Connect, which forgets what this
   *  page knew. Goggles that were switched off and on come back without ADB; only a click may
   *  switch it on again, so then this is a new Connect too. */
  reconnect = () => this.guard("Reconnecting", async () => {
    this.linkBusy = null;
    while (this.restoring) await sleep(100);
    if (await this.restore() || this.disconnected) return;
    await this.disconnect();
    await this.connect();
  });

  /** Bytes an install of `mods` uploads (for the time estimate before the upload starts). */
  private uploadBytes(bundle: Bundle, mods: string[]): number {
    const want = new Set(mods);
    return bundle.meta.runtime.files.reduce((s, f) => s + f.size, 0) + bundle.meta.mods
      .filter((m) => isCore(m.manifest.id) || want.has(m.manifest.id))
      .reduce((s, m) => s + m.files.reduce((t, f) => t + f.size, 0), 0);
  }

  private previewSnapshot(goggles: LinkGoggles): Promise<InstalledMods | null> {
    return readInstalledMods(goggles);
  }

  /** ADB that ensureGoggles took for the marketplace page because no way to the goggles was up. */
  private marketplaceAdb = false;
  /** the way back to the link after the page was left: who comes back meanwhile waits for it */
  private releasing: Promise<void> | undefined;

  /** The marketplace reads the installed set and prepares plans through `g`. Right after an install
   *  the control link is still being re-opened and there is none; use ADB until it is back. */
  async ensureGoggles(): Promise<void> {
    await this.releasing?.catch(() => {});
    if (this.g || this.link || this.busy || !this.usb || this.disconnected || this.lost) return;
    if (this.dev) { await this.overAdb(this.dev); return; }
    const d = await this.connectAdb();
    if (this.g || this.link || this.dev || this.disconnected) { await d.close().catch(() => {}); return; }
    this.adopt(d);
    await this.overAdb(d);
    this.marketplaceAdb = true;
    this.log("connected ADB for the marketplace (the control link is not up yet)");
  }

  /** The marketplace page was left: hand the USB device back to the control link. */
  async releaseMarketplace(): Promise<void> {
    if (!this.marketplaceAdb) return;
    this.marketplaceAdb = false;
    if (this.busy || !this.usb || !this.dev || this.link) return;
    await (this.releasing = this.backToLink(false));
  }

  async installedSnapshot(): Promise<InstalledMods | null> {
    await this.ensureGoggles();
    const goggles = this.g;
    if (!goggles) throw new Error("Connect the goggles in the app to view installed mod details.");
    const snapshot = await this.previewSnapshot(goggles);
    if (this.g !== goggles) throw new Error("goggles disconnected while reading installed mods");
    return snapshot;
  }

  async localRelease(snapshot: InstalledMods, mod: InstalledMod) {
    const goggles = this.g;
    if (!goggles) throw new Error("goggles disconnected");
    const release = await readInstalledLocalMod(snapshot, mod, (path, limit) =>
      goggles.link.readWhole(path, limit + 1));
    if (this.g !== goggles) throw new Error("goggles disconnected while reading local mod");
    return release;
  }

  async installedPanel(snapshot: InstalledMods, mod: InstalledMod) {
    const goggles = this.g;
    if (!goggles) throw new Error("goggles disconnected");
    const panel = await readInstalledPanel(snapshot, mod, (path, limit) =>
      goggles.link.readWhole(path, limit + 1));
    if (this.g !== goggles) throw new Error("goggles disconnected while reading panel");
    return panel;
  }

  private previewDowngrade(snapshot: InstalledMods | null, bundle: Bundle): Update | null {
    if (snapshot && this.status?.version !== snapshot.version)
      throw new Error("installed version changed; refresh the status and preview again");
    const downgrade = snapshot ? platformDowngradeFor({ version: snapshot.version, mods: this.status?.mods }, bundle) : null;
    if (downgrade && !this.devMode) throw new Error("platform downgrades require Developer mode");
    return downgrade;
  }

  async previewMarketplace(selections: MarketplaceModSelection[], remove: string[], files: File[] = [],
    expected?: InstalledMods | null, localIds: string[] = []): Promise<MarketplacePreview> {
    const allowUntrusted = this.allowUntrusted;
    if (new Set(localIds).size !== localIds.length || localIds.some((id) => !localModIds.includes(id)))
      throw new Error("local mods are only available from the local development server");
    await this.ensureGoggles();
    const goggles = this.g;
    if (!goggles) throw new Error("goggles disconnected");
    const snapshot = await this.previewSnapshot(goggles);
    if (expected !== undefined && snapshot?.dir !== expected?.dir)
      throw new Error("installed set changed; reopen the mod catalogue");
    let bundle: Bundle;
    let bundleRevision: string | undefined;
    if (localIds.length && import.meta.env.DEV && import.meta.env.VITE_TG_LIVE_BUNDLE) {
      ({ bundle, revision: bundleRevision } = await this.liveLoader.load());
      requireBundleFor(bundle, this.platform);
    } else {
      bundle = await this.loadBundle();
    }
    const platform = bundle.meta.mods.some((mod) => !isCore(mod.manifest.id)) ? localPlatformBundle(bundle) : bundle;
    const downgrade = this.previewDowngrade(snapshot, platform);
    const trustedIds = new Set<string>();
    // an installed mod stays and updates from its own source without the untrusted setting
    const allowed = (source: { url: string }, id?: string) => allowUntrusted || installedFrom(snapshot?.mods, source.url, id);
    const noteTrust = async (release: GitHubRelease, untrusted: boolean) => {
      const id = release.mod.meta.manifest.id;
      if (!untrusted || await trustedMod(release.source, release.tag, id, release.digest)) trustedIds.add(id);
      return release;
    };
    const exact = async (source: Parameters<typeof downloadBrowserMod>[0], identity: { tag: string; sha256: string }) =>
      noteTrust(await downloadBrowserMod(source, identity.tag, allowed(source), { sha256: identity.sha256 }), allowed(source));
    const latest = async (source: Parameters<typeof downloadBrowserMod>[0],
      selection?: Pick<MarketplaceModSelection, "id"> & Partial<Pick<MarketplaceModSelection, "tag" | "sha256">>) => {
      if (!selection?.id) throw new Error(`Select a marketplace variant for ${source.url}.`);
      if (!selection.tag || !selection.sha256) throw new Error(`Select a marketplace version for ${selection.id}.`);
      const untrusted = allowed(source, selection.id);
      return noteTrust(await downloadSelectedMod({ source, ...selection, tag: selection.tag, sha256: selection.sha256 }, untrusted), untrusted);
    };
    if (files.length && !allowUntrusted) throw new Error("mod ZIPs require the Developer setting for untrusted mods");
    const local = [];
    for (const file of files) {
      if (file.size > device.limits.archive_bytes) throw new Error(`${file.name}: mod archive exceeds size limit`);
      const archive = new Uint8Array(await file.arrayBuffer());
      local.push(await readLocalModRelease(archive));
    }
    local.push(...await localBuildReleases(bundle, localIds));
    const readLocal = (mod: InstalledMod) => {
      if (!snapshot) throw new Error("installed snapshot unavailable");
      return this.localRelease(snapshot, mod);
    };
    const policy = this.fw?.policy ? (await readUnitPolicy(goggles.device())).patched : undefined;
    const prepared = await planMarketplace(platform, snapshot, selections, remove, this.fw?.version ?? null, exact, latest, local, readLocal, this.fw?.platform, policy);
    if (this.g !== goggles) throw new Error("goggles disconnected while preparing the review");
    const bootStart = !!(await goggles.status())?.armed;
    if (this.g !== goggles) throw new Error("goggles disconnected while preparing the review");
    return { snapshot, prepared, bootStart, downgrade, localBuild: localIds.length > 0,
      trustedIds: [...trustedIds], bundleRevision };
  }

  private async liveBundle(method: "GET" | "HEAD" = "GET"): Promise<Response> {
    const response = await fetch((asset as (p: string) => string)("__tg_live/bundle"), { cache: "no-store", method });
    if (!response.ok) throw new Error((await response.text()) || `local bundle unavailable (HTTP ${response.status})`);
    return response;
  }

  private async checkLocalRevision(preview: MarketplacePreview): Promise<void> {
    if (!preview.bundleRevision) return;
    const revision = (await this.liveBundle("HEAD")).headers.get("x-tg-revision");
    if (revision !== preview.bundleRevision)
      throw new Error("local mods changed; review the changes again");
  }

  /** Install (or update) the mods to /vendor and start them. Boot start stays as it is: an armed
   *  one stays armed; it is never switched on here (that is its own switch on the overview). */
  install = (mods: string[], opts: { downgrade?: boolean; marketplace?: MarketplacePreview } = {}) => {
    const update = !!this.status?.installed;
    // over the USB link when the running session switches to the new version in place (its
    // supervisor hands over to a new tgd itself); else ADB with the page's server
    const overLink = canSwitch(this.status);
    return this.guard(opts.downgrade ? "Downgrading" : update ? "Updating" : "Installing", () => this.changing(overLink, async (g0) => {
      const fw = this.fw ?? firmwareInfo(null);
      if (fw.status !== "supported" && !this.fwAccepted && !(await this.askFirmware(fw, "install"))) return;
      const snapshot = await this.previewSnapshot(g0);
      const confirmed = opts.marketplace;
      if (confirmed?.downgrade && (!this.devMode || !opts.downgrade))
        throw new Error("platform downgrades require Developer mode and an explicit downgrade confirmation");
      if (confirmed?.localBuild) await this.checkLocalRevision(confirmed);
      if (confirmed) {
        if (JSON.stringify(snapshot) !== JSON.stringify(confirmed.snapshot))
          throw new Error("installed set changed; review the changes again");
        if (!!(await g0.status())?.armed !== confirmed.bootStart)
          throw new Error("boot start changed; review the changes again");
        const selected = confirmed.prepared.plan.mods.filter((mod) => !isCore(mod.manifest.id)).map((mod) => mod.manifest.id);
        if (JSON.stringify(mods) !== JSON.stringify(selected)) throw new Error("selection changed; review the changes again");
      } else if (snapshot?.mods.length) {
        throw new Error("installed mods require a review of the changes; open Add or remove mods");
      }
      const bundle = confirmed?.prepared.bundle ?? await this.loadBundle();
      this.op = {
        kind: opts.downgrade ? "downgrade" : update ? "update" : "install",
        title: opts.downgrade ? `Downgrading to ${bundle.meta.version}` : update ? `Updating to ${bundle.meta.version}` : "Installing tinkerglass",
      };
      this.progress = timeline(["check", "prepare", "upload", "commit", "start", "health"], Date.now(), {
        totalHint: this.uploadBytes(bundle, mods), priorRate: storedNumber("tg.rate"),
      });
      this.finalCheck = false;
      this.bootOffRequested = false;
      this.screen = "working";
      const s = this.session();
      const named = mods.map((id) => ({ id, name: bundle.meta.mods.find((mod) => mod.manifest.id === id)?.manifest.name ?? id }));
      let g = g0;
      try {
        this.log(`installing over ${g.via === "usb" ? "the USB link" : "ADB"}`);
        const res = await backendOf(fw).install(g, bundle, { mods, bootStart: confirmed?.bootStart ?? !!this.status?.armed }, {
          ...s, firmware: fw,
          reconnected: (n) => { g = n; },
          preflight: async () => {
            if (JSON.stringify(snapshot) !== JSON.stringify(await this.previewSnapshot(g)))
              throw new Error("installed set changed before installation");
            if (confirmed?.localBuild) await this.checkLocalRevision(confirmed);
            if (confirmed && !!(await g.status())?.armed !== confirmed.bootStart)
              throw new Error("boot start changed before installation");
          },
          // the session was stopped (no in-place switch): its stock UI settles from here
          stopped: () => { if (this.progress) this.progress.stoppedAt = Date.now(); },
          // the commit returned: the warning and tgd's line belong to that step, not the rest
          written: () => { if (this.progress) this.progress.writing = false; },
          step: (st) => {
            const p = this.progress!;
            p.step = st;
            p.stepAt = Date.now();
          },
          progress: (d, t) => {
            const p = this.progress!;
            if (p.upload.firstAt === null) { p.upload.firstAt = Date.now(); p.upload.firstDone = d; }
            p.upload.done = d;
            p.upload.total = t;
          },
          usbSwitch: true,
          bootStartWanted: () => !this.bootOffRequested,
          client: `web ${bundle.meta.version}${SOURCE === "preview" ? ` preview${PREVIEW_PR ? ` #${PREVIEW_PR}` : ""}` : ""}`,
          // the mods run: show the overview while tgd's check finishes in the background
          // (no longer outdated: a rollback is noticed again when the link is opened after it)
          running: (st) => { this.status = this.bootOffRequested ? { ...st, armed: false } : st; this.outdated = null; this.finalCheck = true; this.screen = "overview"; },
        });
        this.status = res.status;
        const u = this.progress!.upload;
        if (u.firstAt !== null && u.done > u.firstDone) {
          const rate = (u.done - u.firstDone) / Math.max(0.001, (Date.now() - u.firstAt) / 1000);
          if (rate > 0) store("tg.rate", String(Math.round(rate)));
        }
        // until then the changes stay, to be applied again
        if (res.ok) draft.drop();
        else {
          this.failed = { mods: named, suspect: named.find(({ id }) => id === res.suspect) ?? null };
          this.error = this.finalCheck && res.suspect !== undefined
            ? `The mods started, but stopped before their final check${res.suspect ? ` (most likely ${res.suspect})` : ""}.${res.rolledBack ? " The previous version is back." : ""}${res.rollbackError ? ` ${res.rollbackError}.` : ""}`
            : `${res.error}${res.rolledBack ? ". The previous version is back." : ""}`;
        }
      } catch (e) {
        // unconfirmed, the changes may be on the goggles already
        if (e instanceof CommitUnconfirmed) { this.writeUnknown = true; this.writeCheckError = null; draft.drop(); }
        else this.failed = { mods: named, suspect: null };
        throw e;
      } finally {
        this.progress = null;
        this.op = null;
        this.finalCheck = false;
        if (!this.status) await this.refresh().catch(() => {});
        this.screen = this.status?.installed ? "overview" : "install";
      }
    }));
  };

  /** After the goggles reloaded their UI themselves (a setting that is not live): wait until a
   *  new UI passed its health check, with the progress view's phases, like a start. */
  private async reloaded(before: number): Promise<SessionResult> {
    const s = await waitHealthy(this.g!, {
      log: this.log,
      timeoutMs: 60_000,
      notUi: before,
      progress: (p) => { if (this.progress) { this.progress.session = p; this.progress.sessionAt = Date.now(); } },
      running: (st) => { this.status = st; },
    });
    return { ok: !!s && isHealthy(s) && sessionView(s).ui !== before, status: s };
  }

  restart = () => this.guard("Restarting", () => this.watched("restart", "Restarting tinkerglass",
    () => this.changing(true, (g) => this.backend.reload(g, this.session()))));

  /** Over the USB link the link ends with the mods: the answer comes first, then the page
   *  falls back to ADB (linkGone) to show the stopped state. */
  stop = () => this.guard("Stopping", () => this.changing(true, async (g) => {
    const r = await g.link.stop();
    this.log(r.message);
    if (r.ending) this.ended = true;
    else this.status = await g.status();
  }));

  /** Change some settings of a mod. A change that is not live reloads the UI: the goggles start
   *  that themselves (on either transport), the page watches it. */
  setConfig = (mod: string, values: Record<string, string>) => this.guard("Saving", async () => {
    const before = this.status?.session.info?.uiPid ?? 0;
    const r = await this.g!.setConfig(mod, values);
    if (!r.reload || !this.status?.session.running) return;
    if (!r.reloading) throw new Error("the settings are saved, but the goggles could not start the UI reload: restart tinkerglass (under More)");
    await this.watched("save", "Applying the settings", () => this.reloaded(before));
  }).then((ok) => { if (ok) this.flashSaved(mod); });

  /** A mod's data file (the background picture): the mod sees it at once, no restart. */
  setData = (mod: string, file: string, data: Uint8Array) => this.guard("Uploading", async () => {
    await this.g!.writeFile(dataPath(mod, file), data);
  }).then((ok) => { if (ok) this.flashSaved(mod); });

  /** Say "Saved" in the mod card's pill for a moment. The card swaps the text in place, so no
   *  layout changes; there is no "saving…" line that appears and moves the page. */
  private flashSaved(mod: string) {
    this.savedFor = mod;
    clearTimeout(this.savedTimer);
    this.savedTimer = setTimeout(() => { this.savedFor = null; }, 500);
  }

  removeData = (mod: string, file: string) => this.guard("Deleting", async () => {
    await this.g!.removeFile(dataPath(mod, file));
  });

  /** A new ADB connection (connected for a step, or the same goggles after a USB switch); the
   *  server of an earlier one is let go (the caller closes that connection). */
  private adopt(d: WebAdbDevice) {
    if (this.adbG?.dev !== d) this.dropServer();
    this.dev = d;
    this.usb = d.usb;
    this.noteFw(d);
  }

  /** The firmware of the goggles on ADB, also when the last connection was to other goggles. */
  private noteFw(d: WebAdbDevice) {
    if (!this.fw?.version || (d.firmware && d.firmware.platform !== this.fw.platform)) this.setFw(d.firmware ?? this.fw);
  }

  /** the goggles' clock when it was last read or set; null: not known */
  clock = $state<ClockReading | null>(null);

  /** Set the goggles' clock to this device's time and time zone. */
  syncClock = () => this.guard("Setting the clock", async () => {
    this.clock = null;
    this.clock = await setClock(this.g!, this.fw, this.session());
  });

  /** Enter the tinkerglass USB mode now (no power-on start needed; it lasts until the goggles
   *  restart). ADB ends with the switch; the goggles come back as the same USB device, which the
   *  browser already has access to, and the page reconnects (the link once the mods run). */
  switchUsb = () => this.guard("Switching USB", async () => {
    await this.changing(false, (g) => enterUsbMode(g, this.session()));
    await this.refresh();
  });

  /** Start at power-on: plants or removes the boot trigger. Nothing restarts. */
  /** Turned off while an install's final check runs: remembered, and the install then ends with
   *  boot start off (it does not arm). Turning it on waits for the check. */
  private bootOffRequested = false;

  bootStart = (on: boolean): Promise<unknown> => {
    if (!on && this.finalCheck && this.busy) {
      this.bootOffRequested = true;
      if (this.status) this.status = { ...this.status, armed: false };
      return Promise.resolve();
    }
    return this.bootStartNow(on);
  };

  private bootStartNow = (on: boolean) => this.guard(on ? "Turning on start at power-on" : "Turning off start at power-on", async () => {
    // an install from before boot.rc was always installed: reinstall once, then arm
    if (on && !this.status?.boot_start_installed) {
      if (this.status?.mods?.some((mod) => mod.kind !== "core")) {
        this.screen = "install";
        throw new Error("review and install the current mod set before enabling boot start");
      }
      await this.install(this.selection());
      if (this.error) throw new Error(this.error);
    }
    await this.changing(true, async (g) => {
      this.log(await this.backend.setBootMode(g, on ? "on" : "off", this.session()));
      this.status = await g.status();
    });
  });

  /** The running session does it, asked through the control protocol. The page loses USB and
   *  picks the goggles up again once they are back. */
  reboot = () => this.guard("Rebooting", async () => {
    await this.g!.link.power(false);
    this.log("the goggles are rebooting");
  });

  /** They stay off until the power button. */
  powerOff = () => this.guard("Switching off", async () => {
    await this.g!.link.power(true);
    this.log("the goggles are switching off");
  });

  /** Start the mods (they are stopped: no link). */
  start = () => this.guard("Starting", () => this.watched("restart", "Starting tinkerglass",
    () => this.changing(false, async (g0) => {
      let g = g0;
      const o = { ...this.session(), reconnected: (n: LinkGoggles) => { g = n; } };
      if (this.usbStock && this.backend.usbMode) g = await maybeEnterUsbMode(g, o);
      return this.backend.start(g, o);
    })));

  remove = (purge: boolean) => this.guard("Uninstalling", () => this.changing(true, async (g) => {
    this.status = (await this.backend.uninstall(g, purge, this.session())).status;
    this.screen = "install";
  }));

  /** The support report as JSON: every log the goggles keep, whole (through the control
   *  protocol, either transport), this page's own log and the browser and OS. Without a way to
   *  the goggles it still has the page's log (what shows why there is none). */
  report = async (): Promise<string> => {
    const base = {
      client: `web ${this.bundle?.meta.version ?? "?"} (${this.bundle?.meta.git ?? "?"})`,
      // browser and OS families only: no model names or full user agents in a shared report
      platform: typeof navigator !== "undefined" ? reportEnvironment(navigator.userAgent, navigator.maxTouchPoints) : undefined,
      firmware: this.fw?.version ?? null, status: this.status, host: this.hostLog,
    };
    const g = this.g && !this.g.link.lost ? this.g : null;
    if (g) return JSON.stringify(await collectReport(g, base), null, 2);
    return JSON.stringify({ report: 2, created: new Date().toISOString(), ...base, selinux: "unknown", logs: {} }, null, 2);
  };

  /** Run a step on ADB and return to the USB control link afterwards (used by tests). */
  adb = <T>(fn: (dev: WebAdbDevice) => Promise<T>) => this.withAdb(fn);

  deviceLog = async (lines = 400) => (this.g ? this.g.log(lines) : "");

  /** Mods to preselect: what is installed, else the bundle's defaults. */
  selection(): string[] {
    const inst = (this.status?.mods ?? []).filter((m) => m.kind !== "core").map((m) => m.id);
    return inst.length ? inst : this.bundle ? defaultSelection(this.bundle, this.fw?.platform) : [];
  }

  /** Let go of the USB connection, nothing else: no command goes to the goggles, the mods and
   *  every setting stay as they are. Other programs (adb, tg, PC Display) can use the goggles
   *  afterwards. A PC Display stream from this page ends with the connection. */
  disconnect = async () => {
    this.disconnected = true;
    draft.drop();
    this.deviceQuestion?.answer(false);   // as "Stop here": the connect waiting on it ends
    this.linkBusy = null;
    clearInterval(this.healthTimer);
    this.healthTimer = undefined;
    this.healthFails = 0;
    this.lost = false;
    await this.closeLink();
    await this.closeAdb();
    try { if (this.usb?.opened) await this.usb.close(); } catch { /* gone */ }
    this.usb = null;
    this.disconnected = true;
    this.error = null;
    this.status = null;
    this.clock = null;
    this.fwAccepted = false;
    connection.connected = false;
    this.setFw(null);
    this.screen = "start";
  };
}

const CLIENT = `tinkerglass web app ${SOURCE}`;

/** Other tabs of this site see the operation through the lock (Web Locks, per origin). */
const holdBusyLock = (fn: () => Promise<void>) =>
  typeof navigator !== "undefined" && navigator.locks ? navigator.locks.request(BUSY_LOCK, { mode: "shared" }, fn) : fn();

export const app = new App();
