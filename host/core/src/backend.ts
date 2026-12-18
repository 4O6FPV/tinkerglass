// How tinkerglass is installed, started and read back on the connected goggles. The two layouts
// differ in all of it, so each has a backend, picked here once from the firmware contract:
//   versioned (Goggles 3)  install.ts: tgd swaps /vendor/tinkerglass/v<version>-<id>
//   flat (Goggles N3)      flatbackend.ts: flat files in /vendor, SELinux stays enforcing
// Hosts (`tg`, the web app) call these operations and ask what a backend `can` do; only backends
// look at the layout (host/core/test/backend.test.ts checks that).
import type { BootRules } from "./bootstart.ts";
import type { Bundle } from "./bundle.ts";
import type { FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";
import { flatBackend } from "./flatbackend.ts";
import { enterUsbMode, getConfig, install, maybeEnterUsbMode, reloadSession, setBootMode, setBootStart, setConfig, setSafeMode, startSession, uninstall,
  type BootMode, type ConfigResult, type InstallOpts, type InstallResult, type SessionOpts, type SessionResult } from "./install.ts";
import { readInstalledMods, type InstalledMods } from "./mod/installed.ts";
import type { Plan, Selection } from "./plan.ts";
import { log, status, tgd, type TgdResult, type TgdStatus } from "./tgd.ts";
import type { ServiceRunner } from "./vendorpush.ts";

/** The goggles' dji_services command channel, open for one operation. */
export interface ServiceChannel {
  run: ServiceRunner;
  close: () => Promise<void>;
}

export interface HostOpts {
  /** opens the service channel; called only by a backend that writes through it */
  service?: () => Promise<ServiceChannel>;
}

export type BootOpts = { log: (s: string) => void } & HostOpts;
export type UsbModeOpts = SessionOpts & { reconnect: () => Promise<Device>; release?: () => Promise<void> };

export interface Backend {
  readonly can: {
    /** install into RAM: a try that a restart undoes */
    readonly ramInstall: boolean;
    /** the tinkerglass USB mode (control link, video) */
    readonly usbMode: boolean;
  };
  /** Payload bytes by destination for a permanent install, including the generated index. */
  installBytes(plan: Plan, fw: FirmwareInfo): Promise<{ vendor: number; data: number }>;
  /** when start at power-on skips a boot or turns itself off */
  readonly bootRules: BootRules;
  /** null when tinkerglass is not installed */
  status(dev: Device): Promise<TgdStatus | null>;
  installedMods(dev: Device): Promise<InstalledMods | null>;
  /** the last `lines` lines of tinkerglass' log, "" when there is none */
  log(dev: Device, lines?: number): Promise<string>;
  install(dev: Device, bundle: Bundle, sel: Selection, opts: InstallOpts & HostOpts): Promise<InstallResult>;
  uninstall(dev: Device, purge: boolean, opts: { log: (s: string) => void } & HostOpts): Promise<{ left: number | null }>;
  start(dev: Device, o: SessionOpts & HostOpts): Promise<SessionResult>;
  /** apply changed settings: the running UI again, without more of a restart than needed */
  reload(dev: Device, o: SessionOpts & HostOpts): Promise<SessionResult>;
  /** `stopped: false` when nothing ran, where the backend can tell */
  stop(dev: Device, log: (s: string) => void): Promise<TgdResult>;
  enterUsbMode(dev: Device, o: UsbModeOpts): Promise<Device>;
  maybeEnterUsbMode(dev: Device, o: UsbModeOpts): Promise<Device>;
  setBootStart(dev: Device, on: boolean, o: BootOpts): Promise<Record<string, unknown>>;
  setBootMode(dev: Device, mode: BootMode, o: BootOpts): Promise<Record<string, unknown>>;
  setSafeMode(dev: Device, on: boolean): Promise<Record<string, unknown>>;
  getConfig(dev: Device, mod: string): Promise<Record<string, string>>;
  setConfig(dev: Device, mod: string, values: Record<string, string>): Promise<ConfigResult>;
}

const versionedBackend: Backend = {
  can: { ramInstall: true, usbMode: true },
  bootRules: "tgd",
  async installBytes(plan) {
    const index = new TextEncoder().encode(plan.index).length;
    return { vendor: plan.files.reduce((sum, f) => sum + f.data.length, index), data: 0 };
  },
  status,
  installedMods: readInstalledMods,
  log,
  install,
  uninstall: (dev, purge, { log }) => uninstall(dev, purge, log),
  start: startSession,
  reload: reloadSession,
  stop: (dev) => tgd(dev, "stop"),
  setBootStart: (dev, on) => setBootStart(dev, on),
  setBootMode: (dev, mode) => setBootMode(dev, mode),
  enterUsbMode, maybeEnterUsbMode, setSafeMode, getConfig, setConfig,
};

/** The backend for this firmware; the versioned one while the firmware is not known. */
export const backendOf = (fw: FirmwareInfo | null | undefined): Backend =>
  fw?.installLayout === "vendor_flat" ? flatBackend : versionedBackend;

export const statusOf = (dev: Device) => backendOf(dev.firmware).status(dev);
export const logOf = (dev: Device, lines?: number) => backendOf(dev.firmware).log(dev, lines);
export const installedModsOf = (dev: Device) => backendOf(dev.firmware).installedMods(dev);
