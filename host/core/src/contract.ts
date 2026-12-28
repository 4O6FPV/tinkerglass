// The device contract (contract/*.json), typed for TypeScript.
import device from "../../../contract/device.json" with { type: "json" };
import firmware from "../../../contract/firmware.json" with { type: "json" };

export { device, firmware };

export type FirmwareStatus = "supported" | "untested" | "unknown";

interface FirmwareEntry {
  status: string;
  build?: string;
  incremental?: string;
  boot_start?: boolean;
  boot_start_note?: string;
  service_channel?: "blackbox" | "sys_perf";
  policy_load?: boolean;
}

/** N3 root-ADB dji_services service through the stock sys_perf_monitor hook filenames. */
export interface SysPerfConfig {
  hook_dir: string;
  hook_dirs: string[];
  hook_indices: string[];
  hook_prefix: string;
  hook_suffix: string;
  max_filename_bytes: number;
  /** the root CPU group's task list: the service leaves the monitor's capped group through it */
  cpu_tasks: string;
}

/** Stock N3 DCS tar import used to enable ADB when dji_blackbox rejects commands. */
export interface DcsConfig {
  export_dir: string;
  exist_dir: string;
  adb_script: string;
}

export type ServiceChannelKind = "blackbox" | "sys_perf";

export interface FlatInstallConfig {
  vendor_prefix: string;
  loader: string;
  boot_so: string;
  boot_rc: string;
  /** the permissive copy of the unit's own policy, a versioned file under data_current that the
   *  boot policy rc copies into selinuxfs: the N3's permissive-at-boot, where the Goggles 3 write
   *  the enforce byte through /dev/mem */
  policy?: string;
  /** the rc (under data_current, so init parses it in its own context rather than the vendor_init
   *  subcontext) whose action loads the policy */
  boot_policy_rc?: string;
  /** the property that starts that action; tgd sets it once every boot gate has passed */
  policy_property?: string;
  stage_dir: string;
  data_current: string;
}

interface PlatformFirmware {
  name?: string;
  /** the badge of the mods page, e.g. "G3" */
  short?: string;
  latest: string | null;
  install?: string;
  install_flat?: FlatInstallConfig;
  selinux_state?: string[];
  adb_cmd_id: number | null;
  scan_cmd_ids?: number[];
  blackbox?: {
    sender: number;
    target: number;
    cmd_set: number;
    cmd_id: number;
    cmd_type: number;
    seq: number;
    payload_prefix: number[];
    command_prefix: string;
    max_client_bytes: number;
    adb_command: string;
    allowed_commands: string[];
  };
  sys_perf?: SysPerfConfig;
  dcs?: DcsConfig;
  firmware: Record<string, FirmwareEntry>;
}

/** A platform's dji_blackbox ADB command (Goggles N3: no WMS ADB command). */
export type BlackboxConfig = NonNullable<PlatformFirmware["blackbox"]>;

const platforms = firmware.platforms as Record<string, PlatformFirmware>;

/** Platform IDs declared in contract/firmware.json (e.g. "zv902", "zv300"). */
export const KNOWN_PLATFORMS: readonly string[] = Object.keys(platforms);

/** The platform this build targets: TG_PLATFORM when set (a build for another platform), else
 *  contract/device.json's platform. The host still detects the connected device's platform; this is
 *  the fallback and what generated C contracts and per-platform mod contract values compile for. */
export function targetPlatform(): string {
  const env = typeof process !== "undefined" ? process.env?.TG_PLATFORM : undefined;
  const id = env || device.platform;
  if (!platforms[id]) throw new Error(`unknown target platform ${JSON.stringify(id)}; known: ${KNOWN_PLATFORMS.join(", ")}`);
  return id;
}

/** "DJI Goggles 3" for "zv902"; the id itself when the contract has no name. */
export const platformName = (id: string): string => platforms[id]?.name ?? id;

export const platformShortName = (id: string): string => platforms[id]?.short ?? id;

const platformPatterns = KNOWN_PLATFORMS.map((id) => ({
  id,
  re: new RegExp(`(?:^|[^a-z0-9])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`),
}));

/** Match a known platform ID from a DUML handshake device string or Android product property
 *  (e.g. "zv300", "e3t_zv300", "e3t_zv902"). First matching candidate wins; null when none match. */
export function detectPlatform(...candidates: (string | null | undefined)[]): string | null {
  for (const raw of candidates) {
    const s = raw?.trim().toLowerCase();
    if (!s) continue;
    for (const { id, re } of platformPatterns) if (s === id || re.test(s)) return id;
  }
  return null;
}

export interface FirmwareInfo {
  platform: string;              // DJI internal platform id, e.g. "zv902", "zv300"
  version: string | null;        // formal version from the DUML handshake, e.g. "01.00.1600"
  status: FirmwareStatus;
  latest: string | null;         // recommended/latest supported formal version on this platform (null when none yet)
  /** Every formal version with status "supported" in the contract, oldest first. */
  supported: string[];
  adbCmdId: number | null;
  scanCmdIds: number[];
  /** dji_blackbox ADB command config when the platform has one (zv300), else null */
  blackbox: BlackboxConfig | null;
  /** the host's dji_services channel for this firmware: blackbox (N3 through 0900) or sys_perf (1000+) */
  serviceChannel: ServiceChannelKind | null;
  sysPerf: SysPerfConfig | null;
  dcs: DcsConfig | null;
  selinuxState: string[];
  selinuxEnforceOffset: number;
  /** "versioned" = tgd swaps /vendor/tinkerglass/v<version>-<id> (zv902); "vendor_flat" = flat /vendor files on enforcing goggles (zv300) */
  installLayout: "versioned" | "vendor_flat";
  /** permissive through a patched copy of the unit's own policy (permissive.ts); false: a flat layout runs enforcing */
  policyLoad: boolean;
  flat: FlatInstallConfig | null;
  /** whether init on this firmware reads our .rc (boot start possible) */
  bootStart: boolean;
  bootStartNote?: string;
}

/** "01.00.0900 and 01.00.1300" for a list of firmware versions. */
export const firmwareListText = (versions: readonly string[]): string =>
  versions.length <= 1 ? (versions[0] ?? "") : `${versions.slice(0, -1).join(", ")} and ${versions.at(-1)}`;

export function firmwareInfo(version: string | null, platform: string = targetPlatform()): FirmwareInfo {
  const p = platforms[platform];
  const e = version ? p?.firmware[version] : undefined;
  return {
    platform,
    version,
    status: e ? (e.status === "supported" ? "supported" : "untested") : "unknown",
    latest: p?.latest ?? null,
    supported: p ? Object.entries(p.firmware).filter(([, f]) => f.status === "supported").map(([v]) => v).sort() : [],
    adbCmdId: p?.adb_cmd_id ?? null,
    scanCmdIds: p?.scan_cmd_ids ?? [],
    blackbox: p?.blackbox ?? null,
    serviceChannel: e?.service_channel ?? (p?.blackbox ? "blackbox" : null),
    sysPerf: p?.sys_perf ?? null,
    dcs: p?.dcs ?? null,
    selinuxState: p?.selinux_state ?? [],
    selinuxEnforceOffset: firmware.selinux_enforce_offset,
    installLayout: p?.install === "vendor_flat" ? "vendor_flat" : "versioned",
    policyLoad: e?.policy_load === true,
    flat: p?.install_flat ?? null,
    bootStart: e?.boot_start === true,
    bootStartNote: e ? e.boot_start_note : "untested firmware",
  };
}

/** Device path of a file in a contract dir. */
export const devPath = (dir: keyof typeof device.paths, name?: string) =>
  name ? `${device.paths[dir]}/${name}` : device.paths[dir];

/** The running firmware's identity as a shell word in double quotes, as tgd_build_id has it. An install
 *  keeps it in state/build; tgd starts nothing at power-on on another one. */
export const BUILD_ID_SH = device.init.build_properties.map((p) => `$(getprop ${p})`).join("|");

/** The flat layout whose directory this is (a status' `dir`), null for a versioned install's. */
export const flatLayoutAt = (dir: string | undefined): FlatInstallConfig | null =>
  Object.values(platforms).find((p) => p.install_flat?.data_current === dir)?.install_flat ?? null;

/** The command for an interactive root shell (web terminal, `tg dev shell` without a command).
 * DJI's /system/etc/mkshrc, which every interactive mksh runs, loops on `check_secure_debug` on
 * production units ("[sec_debug_state:206] secure debug value 0x0") and waits for a debug
 * password; ENV=/dev/null gives the shell an empty rc instead, and PS1 a prompt. */
export const INTERACTIVE_SHELL = `ENV=/dev/null PS1='tg:$PWD # ' exec ${device.paths.shell} -i`;

/** Formal versions that are the same firmware build as `version` (0112 and 0200 share build
 *  10.00.37.48 and incremental 16868; ADB cannot tell them apart). Used by mod compatibility so
 *  choosing either entry as the canonical one never excludes the other. */
export function firmwareAliases(version: string, platform: string = targetPlatform()): string[] {
  const fw = platforms[platform]?.firmware;
  const entry = fw?.[version];
  if (!fw || !entry) return [version];
  const out = new Set<string>([version]);
  for (const [v, e] of Object.entries(fw)) {
    if (v === version) continue;
    const same = entry.build && e.build
      ? entry.build === e.build
      : !!entry.incremental && entry.incremental === e.incremental;
    if (same) out.add(v);
  }
  return [...out];
}

/** Formal version from the module build (ro.dji.build.version; the control link reports it joined with
 *  ro.build.display.id as "a|b", so only the part before "|" counts), when ADB is
 *  already on and no DUML handshake told us the formal version. */
export function firmwareFromBuild(build: string, platform: string = targetPlatform()): string | null {
  const head = build.split("|")[0].trim();
  if (!head) return null;
  const fw = platforms[platform]?.firmware;
  if (!fw) return null;
  for (const [formal, e] of Object.entries(fw))
    if (e.build && e.build === head) return formal;
  return null;
}

/** Formal version from ro.build.version.incremental, used when ro.dji.build.version is not yet
 *  recorded for a platform/version in contract/firmware.json. */
export function firmwareFromIncremental(incremental: string, platform: string = targetPlatform()): string | null {
  const v = incremental.trim();
  if (!v) return null;
  const fw = platforms[platform]?.firmware;
  if (!fw) return null;
  for (const [formal, e] of Object.entries(fw))
    if (e.incremental && e.incremental === v) return formal;
  return null;
}

/** The dji_blackbox ADB command config of a platform, or null when it has none. */
export function blackboxConfig(platform: string): BlackboxConfig | null {
  return platforms[platform]?.blackbox ?? null;
}
