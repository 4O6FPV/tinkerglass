// How tinkerglass is installed, started and read back on the connected goggles. The two layouts
// differ in all of it, so each has a backend, picked here once from the firmware contract:
//   versioned (Goggles 3)  install.ts: tgd swaps /vendor/tinkerglass/v<version>-<id>
//   flat (Goggles N3)      flatbackend.ts: flat files in /vendor, SELinux stays enforcing
// Hosts (`tg`, the web app) call these operations. Every backend has the core ones; the rest are
// optional parts, and a host looks whether the part is there. Only backends look at the layout
// (host/core/test/backend.test.ts checks that).
import type { BootRules } from "./bootstart.ts";
import type { Bundle } from "./bundle.ts";
import { platformName, type FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";
import { flatBackend } from "./flatbackend.ts";
import { enterUsbMode, getConfig, install, maybeEnterUsbMode, reloadSession, setBootMode, setBootStart, setConfig, setSafeMode, startSession, uninstall,
  type BootMode, type ConfigResult, type InstallOpts, type InstallResult, type SessionOpts, type SessionResult } from "./install.ts";
import { readInstalledMods, type InstalledMods } from "./mod/installed.ts";
import type { Selection } from "./plan.ts";
import { requirePermissive } from "./selinux.ts";
import { log, status, tgd, tgdOk, type TgdResult, type TgdStatus } from "./tgd.ts";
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

export type PowerAction = "reboot" | "off";
export type BootOpts = { log: (s: string) => void } & HostOpts;
export type UsbModeOpts = SessionOpts & { reconnect: () => Promise<Device>; release?: () => Promise<void> };

/** Install into RAM (`target: "ram"`): a try that a restart undoes. */
export interface RamPart {
  /** ends it now, as a restart would; `ram: false` when none was running */
  end(dev: Device): Promise<Record<string, unknown>>;
}

/** The tinkerglass USB mode (control link, video). */
export interface UsbModePart {
  enter(dev: Device, o: UsbModeOpts): Promise<Device>;
  /** enters it when a start of the mods should */
  enterIfWanted(dev: Device, o: UsbModeOpts): Promise<Device>;
  /** reads the setting for boot start, or changes it */
  setting(dev: Device, on?: boolean): Promise<Record<string, unknown>>;
}

/** No session at all, at power-on or by hand, until it is lifted. */
export interface KillSwitchPart {
  set(dev: Device, on: boolean): Promise<Record<string, unknown>>;
  /** "never" is the kill switch; "on" and "off" lift it */
  setBootMode(dev: Device, mode: BootMode, o: BootOpts): Promise<Record<string, unknown>>;
}

export interface Backend {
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
  setBootStart(dev: Device, on: boolean, o: BootOpts): Promise<Record<string, unknown>>;
  getConfig(dev: Device, mod: string): Promise<Record<string, string>>;
  setConfig(dev: Device, mod: string, values: Record<string, string>): Promise<ConfigResult>;

  readonly ram?: RamPart;
  readonly usbMode?: UsbModePart;
  readonly killSwitch?: KillSwitchPart;
  /** when start at power-on skips a boot, where that is tgd's */
  readonly bootRules?: BootRules;
  /** swaps back to the version before; running mods are not stopped */
  rollback?(dev: Device): Promise<Record<string, unknown>>;
  /** asks the running session to reboot or switch the goggles off: init refuses that to the ADB shell */
  power?(dev: Device, action: PowerAction): Promise<TgdResult>;
}

const versionedBackend: Backend = {
  status,
  installedMods: readInstalledMods,
  log,
  install,
  uninstall: (dev, purge, { log }) => uninstall(dev, purge, log),
  start: startSession,
  reload: reloadSession,
  stop: (dev) => tgd(dev, "stop"),
  setBootStart: (dev, on) => setBootStart(dev, on),
  getConfig, setConfig,

  // both change mounts
  ram: { end: async (dev) => { requirePermissive(dev); return tgdOk(dev, "leave-ram"); } },
  rollback: async (dev) => { requirePermissive(dev); return tgdOk(dev, "rollback"); },
  usbMode: {
    enter: enterUsbMode,
    enterIfWanted: maybeEnterUsbMode,
    setting: (dev, on) => tgdOk(dev, on === undefined ? "usb" : `usb ${on ? "on" : "off"}`),
  },
  killSwitch: { set: setSafeMode, setBootMode: (dev, mode) => setBootMode(dev, mode) },
  bootRules: "tgd",
  power: (dev, action) => tgd(dev, `power ${action}`),
};

/** The backend for this firmware; the versioned one while the firmware is not known. */
export const backendOf = (fw: FirmwareInfo | null | undefined): Backend =>
  fw?.installLayout === "vendor_flat" ? flatBackend : versionedBackend;

/** The optional part a command is about, or an error that says these goggles do not have it. */
export function partOf<K extends "ram" | "usbMode" | "killSwitch" | "rollback" | "power">(dev: Device, part: K, what: string): NonNullable<Backend[K]> {
  const p = backendOf(dev.firmware)[part];
  if (!p) throw new Error(`${what} is not available on the ${platformName(dev.firmware?.platform ?? "")}`);
  return p as NonNullable<Backend[K]>;
}

export const statusOf = (dev: Device) => backendOf(dev.firmware).status(dev);
export const logOf = (dev: Device, lines?: number) => backendOf(dev.firmware).log(dev, lines);
export const installedModsOf = (dev: Device) => backendOf(dev.firmware).installedMods(dev);
