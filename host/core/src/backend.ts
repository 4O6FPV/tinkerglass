// How tinkerglass is installed, started and removed on the connected goggles: requests of the
// control protocol (install.ts); tgd swaps /vendor/tinkerglass/v<version>-<id>. Kept as a single
// boundary so hosts (`tg`, the web app) go through backendOf() instead of calling install.ts or
// control link mutators directly (host/core/test/backend.test.ts checks that).
import type { Bundle } from "./bundle.ts";
import { device, platformName, type FirmwareInfo } from "./contract.ts";
import type { LinkGoggles } from "./goggles.ts";
import { install, reloadSession, setBootMode, startSession, uninstall, type BootMode, type InstallOpts, type InstallResult, type SessionOpts, type SessionResult } from "./install.ts";
import type { Plan, Selection } from "./plan.ts";
import type { TgdStatus } from "./tgd.ts";

/** What only some goggles have. */
export interface BackendParts {
  /** the tinkerglass USB mode (link interfaces, streams) */
  readonly usbMode: boolean;
  /** the version before, to swap back to */
  readonly rollback: boolean;
}

/** The UTC time and zone to set the clock to, asked right before it goes. */
export type ClockTime = () => { utcMs: number; zoneMin: number };

export interface Backend extends BackendParts {
  /** everything of ours on the goggles, as shell words (may hold a glob) */
  readonly ownPaths: readonly string[];
  installBytes(plan: Plan, fw: FirmwareInfo): Promise<{ vendor: number; data: number }>;
  install(g: LinkGoggles, bundle: Bundle, sel: Selection, opts: InstallOpts): Promise<InstallResult>;
  uninstall(g: LinkGoggles, purge: boolean, o: SessionOpts): Promise<{ left: number | null; status: TgdStatus | null }>;
  start(g: LinkGoggles, o: SessionOpts): Promise<SessionResult>;
  /** apply changed settings: the running UI again, without more of a restart than needed */
  reload(g: LinkGoggles, o: SessionOpts): Promise<SessionResult>;
  /** what happened, as a line for people */
  setBootMode(g: LinkGoggles, mode: BootMode, o: Pick<SessionOpts, "detail">): Promise<string>;
  /** `tgd clock` (core.hub's program) in a domain that may send DJI's message; throws with its line */
  setClock(g: LinkGoggles, time: ClockTime, o: Pick<SessionOpts, "reconnect" | "reconnected">): Promise<string>;
}

const versionedBackend: Backend = {
  ownPaths: [device.paths.vendor_root, device.paths.data_root],
  async installBytes(plan) {
    const index = new TextEncoder().encode(plan.index).length;
    return { vendor: plan.files.reduce((sum, f) => sum + f.data.length, index), data: 0 };
  },
  usbMode: true, rollback: true,
  install, uninstall,
  start: startSession,
  reload: (g, o) => reloadSession(g, o),
  setBootMode: (g, mode, o) => setBootMode(g, mode, o.detail),
  setClock: async (g, time) => { const t = time(); return g.link.setClock(t.utcMs, t.zoneMin); },
};

/** The backend for this firmware. */
export const backendOf = (_fw: FirmwareInfo | null | undefined): Backend => versionedBackend;

/** Throws, naming the goggles, when they do not have what a command is about. */
export function requirePart(fw: FirmwareInfo | null | undefined, part: keyof BackendParts, what: string): void {
  if (!backendOf(fw)[part]) throw new Error(`${what} is not available on the ${platformName(fw?.platform ?? "")}`);
}
