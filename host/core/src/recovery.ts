// Read-only recovery collector: gathers broad system info, recursive directory listings,
// tinkerglass logs/state/configs/metadata, other-mod & Android crash artifacts, and broad
// /blackbox logs into a single ZIP archive. Never writes to the goggles or changes SELinux.
// The archive may contain device identifiers (serial numbers, full getprop) and config files
// (including Wi-Fi passwords) and is intended to be shared only privately with developers.
import { strToU8, zipSync } from "fflate";
import {
  detectPlatform,
  device,
  devPath,
  firmwareFromBuild,
  firmwareFromIncremental,
  firmwareInfo,
} from "./contract.ts";
import { shq, type Device } from "./device.ts";
import { detectOtherMods, type OtherModsReport } from "./other-mods.ts";

export interface TinkerglassCheck {
  installed: boolean;
  layout: "versioned" | "flat" | "legacy" | "none";
  vendorPaths: string[];
  dataPaths: string[];
  currentTarget: string | null;
  version: string | null;
  armed: boolean;
  disabled: boolean;
  attempts: string | null;
  lastBoot: string | null;
  lastCrash: string | null;
  bootTrigger: "tinkerglass" | "foreign" | "none" | "unreadable";
  runningProcesses: string[];
}

export interface CollectedFile {
  archivePath: string;
  devicePath: string;
  bytes: number;
  truncated: boolean;
  totalBytes?: number;
}

export interface RecoveryDeviceInfo {
  platform: string | null;
  firmware: string | null;
  firmwareStatus: string | null;
  buildVersion: string | null;
  incremental: string | null;
  fingerprint: string | null;
  slotSuffix: string | null;
  bootJson: string | null;
  bootInitRc: string | null;
  selinux: string;
  uname: string | null;
  uptime: string | null;
}

export interface RecoverySummary {
  recovery: 1;
  created: string;
  client: string;
  platform?: string;
  device: RecoveryDeviceInfo;
  tinkerglass: TinkerglassCheck;
  otherMods: OtherModsReport;
  collected: CollectedFile[];
  skipped: { path: string; reason: string }[];
  host?: string[];
}

export interface RecoveryResult {
  summary: RecoverySummary;
  zip: Uint8Array;
  filename: string;
}

export interface RecoveryProgress {
  step: string;
  detail?: string;
  done?: number;
  total?: number;
}

const KIB = 1024;
const MIB = 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 48 * MIB;
const DMESG_MAX = 1 * MIB;
const LOGCAT_MAX = 2 * MIB;

const TG_PROC_RE = /\b(tgd|tg_tgd|tinkerglass_link|tinkerglass_hub|tg-usbd)\b/;
const RUN_BINARY_EXT_RE = /\.(bgra|raw|yuv|bin)$/i;

const SYSTEM_PULL_TARGETS: readonly { devicePath: string; archivePath: string; maxBytes: number }[] = [
  { devicePath: "/vendor/default.prop", archivePath: "system/vendor-default.prop", maxBytes: 128 * KIB },
  { devicePath: "/vendor/build.prop", archivePath: "system/vendor-build.prop", maxBytes: 128 * KIB },
  { devicePath: "/system/build.prop", archivePath: "system/build.prop", maxBytes: 256 * KIB },
  { devicePath: "/vendor/etc/fstab.e3t", archivePath: "system/fstab.e3t", maxBytes: 128 * KIB },
  { devicePath: "/data/dji/amt/state", archivePath: "system/dji-amt-state", maxBytes: 64 * KIB },
  { devicePath: "/data/dji/tg-adb.sh", archivePath: "system/tg-adb.sh", maxBytes: 64 * KIB },
  { devicePath: "/data/dji/boot-adb.sh", archivePath: "system/boot-adb.sh", maxBytes: 64 * KIB },
];

const BLACKBOX_FIXED_TARGETS: readonly { devicePath: string; archivePath: string; maxBytes: number }[] = [
  { devicePath: "/blackbox/flight_latest", archivePath: "blackbox/flight_latest", maxBytes: 64 * KIB },
  { devicePath: "/blackbox/flight_oldest", archivePath: "blackbox/flight_oldest", maxBytes: 64 * KIB },
  { devicePath: "/blackbox/last_drone_info", archivePath: "blackbox/last_drone_info", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/system.log", archivePath: "blackbox/system/system.log", maxBytes: 4 * MIB },
  { devicePath: "/blackbox/system/system.log.1", archivePath: "blackbox/system/system.log.1", maxBytes: 2 * MIB },
  { devicePath: "/blackbox/system/system.log.2", archivePath: "blackbox/system/system.log.2", maxBytes: 1 * MIB },
  { devicePath: "/blackbox/system/upgrade.log", archivePath: "blackbox/system/upgrade.log", maxBytes: 1 * MIB },
  { devicePath: "/blackbox/system/upgrade.log.1", archivePath: "blackbox/system/upgrade.log.1", maxBytes: 512 * KIB },
  { devicePath: "/blackbox/system/df00.log", archivePath: "blackbox/system/df00.log", maxBytes: 512 * KIB },
  { devicePath: "/blackbox/system/dfall00.log", archivePath: "blackbox/system/dfall00.log", maxBytes: 512 * KIB },
  { devicePath: "/blackbox/system/clean.log", archivePath: "blackbox/system/clean.log", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/clear_log.txt", archivePath: "blackbox/system/clear_log.txt", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/clear_factory_log.txt", archivePath: "blackbox/system/clear_factory_log.txt", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/alps_adjust.log", archivePath: "blackbox/system/alps_adjust.log", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/time_record_history", archivePath: "blackbox/system/time_record_history", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/agent_pub_sub.json", archivePath: "blackbox/system/agent_pub_sub.json", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/hms/hms_hist.json", archivePath: "blackbox/system/hms/hms_hist.json", maxBytes: 256 * KIB },
  { devicePath: "/blackbox/system/hms/hms_alarm_hist.json", archivePath: "blackbox/system/hms/hms_alarm_hist.json", maxBytes: 256 * KIB },
];

const DATA_LISTING_DIRS: readonly string[] = [
  "/data",
  "/data/dji",
  device.paths.shell_tmp,
  "/data/tombstones",
  "/data/anr",
  "/data/misc/wifi",
  "/data/helmi",
  "/data/thirdparty",
  "/data/wtfos",
  "/data/opendji",
  "/data/analog_n3",
  "/data/natartos",
];

const BLACKBOX_LISTING_DIRS: readonly string[] = [
  "/blackbox",
  "/blackbox/info",
  "/blackbox/system",
  "/blackbox/system/crash_log",
  "/blackbox/system/tombstones",
  "/blackbox/system/dontpanic",
  "/blackbox/system/pstore",
  "/blackbox/system/coredump",
  "/blackbox/system/hms",
  "/blackbox/system/event_track",
  "/blackbox/system/info",
  "/blackbox/system/sys_perf",
  "/blackbox/camera/log",
];

function splitSections(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  let cur: string | null = null;
  let buf: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      if (cur !== null) out[cur] = buf.join("\n");
      cur = line.slice(2).trim();
      buf = [];
    } else if (cur !== null) {
      buf.push(line);
    }
  }
  if (cur !== null) out[cur] = buf.join("\n");
  return out;
}

function nonEmpty(s: string | undefined): string | null {
  const t = (s ?? "").trim();
  return t.length > 0 ? t : null;
}

function formatArchiveName(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `tinkerglass-recovery-${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}` +
    `-${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}.zip`
  );
}

function extractVersion(indexText: string | null, currentTarget: string | null): string | null {
  if (indexText) {
    for (const line of indexText.split(/\r?\n/)) {
      const m = /^version[ \t=]+(\S+)/.exec(line.trim());
      if (m) return m[1];
    }
  }
  if (currentTarget) {
    const base = currentTarget.split("/").filter(Boolean).at(-1) ?? "";
    const m = /^v(\d+\.\d+\.\d+(?:[-+.\w]*)?)/.exec(base);
    if (m) return m[1];
  }
  return null;
}

function formatListingScript(dirs: readonly string[], recursive = false): string {
  const flag = recursive ? "-laR" : "-la";
  const parts = ['R="${TG_ROOT:-}"'];
  for (const d of dirs) {
    const rel = d.replace(/^\/+/, "");
    parts.push(`printf '=== /%s ===\\n' ${shq(rel)}`);
    parts.push(`if [ -e "\${R}/${rel}" ]; then ls ${flag} "\${R}/${rel}" 2>&1; else echo "(absent)"; fi`);
  }
  return parts.join("\n");
}

function relPath(devicePath: string): string {
  return devicePath.replace(/^\/+/, "");
}

function stripPrefix(path: string, prefix: string): string {
  return path.startsWith(prefix) ? path.slice(prefix.length) : path.replace(/^\/+/, "");
}

type PullOutcome =
  | { kind: "ok"; data: Uint8Array; truncated: boolean; totalBytes?: number }
  | { kind: "missing" }
  | { kind: "skipped"; reason: string }
  | { kind: "unreadable"; reason: string };

async function pullCapped(
  dev: Device,
  devicePath: string,
  maxBytes: number,
  skipIfLargerThan?: number,
): Promise<PullOutcome> {
  const rel = relPath(devicePath);
  const q = shq(rel);
  const probe = await dev.sh(
    `R="\${TG_ROOT:-}"; p="\${R}/"${q}; ` +
      'if [ ! -e "$p" ]; then echo MISSING; ' +
      'elif [ -d "$p" ]; then echo DIR; ' +
      'elif [ ! -r "$p" ]; then echo UNREADABLE; ' +
      'else stat -c \'%s\' "$p" 2>/dev/null || wc -c < "$p" 2>/dev/null || echo UNKNOWN; fi',
  );
  const status = probe.out.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
  if (status === "MISSING" || status === "DIR" || status === "") {
    return { kind: "missing" };
  }
  if (status === "UNREADABLE") {
    return { kind: "unreadable", reason: "permission denied" };
  }
  const parsed = Number.parseInt(status, 10);
  const size = Number.isFinite(parsed) && parsed >= 0 ? parsed : null;

  if (skipIfLargerThan !== undefined && size !== null && size > skipIfLargerThan) {
    return { kind: "skipped", reason: `binary/large file skipped (${size} bytes)` };
  }

  if (size !== null && size > maxBytes) {
    const r = await dev.sh(
      `R="\${TG_ROOT:-}"; p="\${R}/"${q}; tail -c ${maxBytes} "$p" 2>/dev/null || tail -n 4000 "$p" 2>/dev/null`,
    );
    if (r.code !== 0) {
      return { kind: "unreadable", reason: `tail failed (${r.code})` };
    }
    const tailBytes = strToU8(r.out);
    const header = strToU8(`[truncated: last ${tailBytes.length} of ${size} bytes]\n`);
    const out = new Uint8Array(header.length + tailBytes.length);
    out.set(header, 0);
    out.set(tailBytes, header.length);
    return { kind: "ok", data: out, truncated: true, totalBytes: size };
  }

  let data: Uint8Array | null = null;
  try {
    data = await dev.pull(devicePath, maxBytes + 1);
  } catch {
    const r = await dev.sh(`R="\${TG_ROOT:-}"; cat "\${R}/"${q} 2>/dev/null`);
    if (r.code !== 0) {
      return { kind: "unreadable", reason: r.out.trim() || `read failed (${r.code})` };
    }
    data = strToU8(r.out);
  }

  if (data.length > maxBytes) {
    const tail = data.subarray(data.length - maxBytes);
    const header = strToU8(`[truncated: last ${tail.length} of ${data.length} bytes]\n`);
    const out = new Uint8Array(header.length + tail.length);
    out.set(header, 0);
    out.set(tail, header.length);
    return { kind: "ok", data: out, truncated: true, totalBytes: data.length };
  }

  return { kind: "ok", data, truncated: false, totalBytes: size ?? data.length };
}

/** Discover regular files via a shell snippet, rank newest-first with stat, and normalize to anchorPrefix. */
async function discoverFiles(
  dev: Device,
  script: string,
  anchorPrefix: string,
  limit: number,
): Promise<string[]> {
  const res = await dev.sh(`R="\${TG_ROOT:-}"\n${script}`);
  const candidates = res.out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (candidates.length === 0) return [];

  const statRes = await dev.sh(
    candidates.map((p) => `stat -c '%Y %n' ${shq(p)} 2>/dev/null || printf '0 %s\\n' ${shq(p)}`).join("\n"),
  );
  const seen = new Set<string>();
  const ranked: { mtime: number; path: string }[] = [];
  for (const line of statRes.out.split(/\r?\n/)) {
    const sp = line.indexOf(" ");
    if (sp <= 0) continue;
    const rawPath = line.slice(sp + 1).trim();
    const idx = rawPath.indexOf(anchorPrefix);
    if (idx < 0) continue;
    const norm = rawPath.slice(idx);
    if (seen.has(norm)) continue;
    seen.add(norm);
    ranked.push({ mtime: Number.parseInt(line.slice(0, sp), 10) || 0, path: norm });
  }
  return ranked
    .sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map((x) => x.path);
}

function resolveFlightDirName(rawLatest: string | null, flightListing: string): string | null {
  const trimmed = (rawLatest ?? "").trim();
  if (/^\d+$/.test(trimmed)) {
    return `flight${trimmed.padStart(4, "0")}`;
  }
  if (/^flight\d+$/i.test(trimmed)) {
    return trimmed;
  }
  const names = flightListing
    .split(/\r?\n/)
    .map((l) => l.trim().split("/").at(-1) ?? "")
    .filter((n) => /^flight\d+$/i.test(n))
    .sort();
  return names.at(-1) ?? null;
}

export async function collectRecovery(
  dev: Device,
  opts: {
    client: string;
    platform?: string;
    host?: string[];
    maxTotalBytes?: number;
    onProgress?: (p: RecoveryProgress) => void;
  },
): Promise<RecoveryResult> {
  const now = new Date();
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const report = (p: RecoveryProgress) => opts.onProgress?.(p);
  const files: Record<string, Uint8Array> = {};
  const collected: CollectedFile[] = [];
  const skipped: { path: string; reason: string }[] = [];
  let totalCollectedBytes = 0;

  const putText = (archivePath: string, devicePath: string, text: string) => {
    if (files[archivePath]) return;
    const data = strToU8(text);
    files[archivePath] = data;
    totalCollectedBytes += data.length;
    collected.push({ archivePath, devicePath, bytes: data.length, truncated: false, totalBytes: data.length });
  };

  const addFile = async (
    devicePath: string,
    archivePath: string,
    maxBytes: number,
    skipIfLargerThan?: number,
  ): Promise<Uint8Array | null> => {
    if (files[archivePath]) return null;
    if (totalCollectedBytes >= maxTotalBytes) {
      skipped.push({ path: devicePath, reason: "archive size budget reached" });
      return null;
    }
    const outcome = await pullCapped(dev, devicePath, maxBytes, skipIfLargerThan);
    if (outcome.kind === "missing") return null;
    if (outcome.kind === "skipped" || outcome.kind === "unreadable") {
      skipped.push({ path: devicePath, reason: outcome.reason });
      return null;
    }
    files[archivePath] = outcome.data;
    totalCollectedBytes += outcome.data.length;
    collected.push({
      archivePath,
      devicePath,
      bytes: outcome.data.length,
      truncated: outcome.truncated,
      totalBytes: outcome.totalBytes,
    });
    return outcome.data;
  };

  // 1. System info (broad & unfiltered)
  report({ step: "system", detail: "Collecting system properties and runtime info" });
  const sysRes = await dev.sh([
    'R="${TG_ROOT:-}"',
    'echo "@@PROD_DEVICE"',
    'getprop ro.product.device 2>/dev/null || true',
    'echo "@@PROD_NAME"',
    'getprop ro.product.name 2>/dev/null || true',
    'echo "@@BUILD_VER"',
    'getprop ro.dji.build.version 2>/dev/null || true',
    'echo "@@INCREMENTAL"',
    'getprop ro.build.version.incremental 2>/dev/null || true',
    'echo "@@FINGERPRINT"',
    'getprop ro.build.fingerprint 2>/dev/null || true',
    'echo "@@SLOT"',
    'getprop ro.boot.slot_suffix 2>/dev/null || true',
    'echo "@@BOOT_JSON"',
    'getprop ro.boot.json 2>/dev/null || true',
    'echo "@@BOOT_INIT_RC"',
    'getprop ro.boot.init_rc 2>/dev/null || true',
    'echo "@@UNAME"',
    'uname -a 2>/dev/null || true',
    'echo "@@UPTIME"',
    'uptime 2>/dev/null || true',
    'echo "@@GETENFORCE"',
    'getenforce 2>/dev/null || true',
    'echo "@@SELINUX_BYTE"',
    'cat "${R}/sys/fs/selinux/enforce" 2>/dev/null || true',
    'echo "@@GETPROP"',
    'getprop 2>/dev/null || true',
    'echo "@@MOUNTS"',
    'cat "${R}/proc/mounts" 2>/dev/null || mount 2>/dev/null || true',
    'echo "@@DF"',
    'df -h 2>/dev/null || df 2>/dev/null || true',
    'echo "@@PS"',
    'ps -A 2>/dev/null || ps 2>/dev/null || true',
    'echo "@@CMDLINE"',
    'cat "${R}/proc/cmdline" 2>/dev/null || true',
    'echo "@@MEMINFO"',
    'cat "${R}/proc/meminfo" 2>/dev/null || true',
    'echo "@@PROC_VERSION"',
    'cat "${R}/proc/version" 2>/dev/null || true',
    'echo "@@LOADAVG"',
    'cat "${R}/proc/loadavg" 2>/dev/null || true',
    'echo "@@PARTITIONS"',
    'cat "${R}/proc/partitions" 2>/dev/null || true',
    'echo "@@MODULES"',
    'cat "${R}/proc/modules" 2>/dev/null || true',
    'echo "@@BOOTMODE"',
    `cat "\${R}/${relPath(device.paths.bootmode)}" 2>/dev/null || true`,
    'echo "@@DISPLAY"',
    'for f in /proc/display/status /proc/display/plane /proc/display/regcfg; do ' +
      'if [ -r "${R}$f" ]; then printf "=== %s ===\\n" "${f}"; cat "${R}$f" 2>/dev/null; fi; done',
    'echo "@@DMESG"',
    `dmesg 2>/dev/null | tail -c ${DMESG_MAX} || true`,
    'echo "@@LOGCAT"',
    `logcat -d 2>/dev/null | tail -c ${LOGCAT_MAX} || true`,
  ].join("\n"));

  const sys = splitSections(sysRes.out);
  const prodDevice = nonEmpty(sys.PROD_DEVICE);
  const prodName = nonEmpty(sys.PROD_NAME);
  const buildVersion = nonEmpty(sys.BUILD_VER);
  const incremental = nonEmpty(sys.INCREMENTAL);
  const detectedPlatform = detectPlatform(prodDevice) ?? detectPlatform(prodName);
  const fwVer = detectedPlatform
    ? (firmwareFromBuild(buildVersion ?? "", detectedPlatform) ??
      firmwareFromIncremental(incremental ?? "", detectedPlatform))
    : null;
  const fw = detectedPlatform ? firmwareInfo(fwVer, detectedPlatform) : null;

  const enforceByte = (sys.SELINUX_BYTE ?? "").trim();
  const getenforce = (sys.GETENFORCE ?? "").trim();
  const selinux =
    enforceByte === "0" || /^permissive$/i.test(getenforce)
      ? "Permissive"
      : enforceByte === "1" || /^enforcing$/i.test(getenforce)
        ? "Enforcing"
        : getenforce || "unknown";

  const deviceInfo: RecoveryDeviceInfo = {
    platform: detectedPlatform,
    firmware: fw?.version ?? null,
    firmwareStatus: fw?.status ?? null,
    buildVersion,
    incremental,
    fingerprint: nonEmpty(sys.FINGERPRINT),
    slotSuffix: nonEmpty(sys.SLOT),
    bootJson: nonEmpty(sys.BOOT_JSON),
    bootInitRc: nonEmpty(sys.BOOT_INIT_RC),
    selinux,
    uname: nonEmpty(sys.UNAME),
    uptime: nonEmpty(sys.UPTIME),
  };

  if (nonEmpty(sys.GETPROP)) putText("system/props.txt", "getprop", (sys.GETPROP ?? "").trim() + "\n");
  else skipped.push({ path: "getprop", reason: "no readable properties" });

  const psText = sys.PS ?? "";
  for (const [key, archivePath, devicePath] of [
    ["MOUNTS", "system/mounts.txt", "/proc/mounts"],
    ["DF", "system/df.txt", "df"],
    ["PS", "system/ps.txt", "ps"],
    ["CMDLINE", "system/cmdline.txt", "/proc/cmdline"],
    ["MEMINFO", "system/meminfo.txt", "/proc/meminfo"],
    ["PROC_VERSION", "system/version.txt", "/proc/version"],
    ["LOADAVG", "system/loadavg.txt", "/proc/loadavg"],
    ["PARTITIONS", "system/partitions.txt", "/proc/partitions"],
    ["MODULES", "system/modules.txt", "/proc/modules"],
    ["BOOTMODE", "system/bootmode.txt", device.paths.bootmode],
    ["DISPLAY", "system/display.txt", "/proc/display"],
  ] as const) {
    if (nonEmpty(sys[key])) putText(archivePath, devicePath, (sys[key] ?? "").trim() + "\n");
  }
  if (nonEmpty(sys.DMESG)) putText("system/dmesg.txt", "dmesg", sys.DMESG ?? "");
  else skipped.push({ path: "dmesg", reason: "empty or permission denied" });
  if (nonEmpty(sys.LOGCAT)) putText("system/logcat.txt", "logcat", sys.LOGCAT ?? "");
  else skipped.push({ path: "logcat", reason: "empty or permission denied" });

  // 2. Check tinkerglass & other mods (so we have findings early even if later files hit budget)
  report({ step: "mods", detail: "Checking tinkerglass and other mods" });
  const otherMods = await detectOtherMods(dev);

  const tgRes = await dev.sh([
    'R="${TG_ROOT:-}"',
    'echo "@@VENDOR_TG"',
    `[ -e "\${R}/${relPath(device.paths.vendor_root)}" ] && printf '/%s\\n' '${relPath(device.paths.vendor_root)}'`,
    `[ -e "\${R}/${relPath(device.paths.current)}" ] && printf '/%s\\n' '${relPath(device.paths.current)}'`,
    `[ -e "\${R}/${relPath(device.paths.boot_rc)}" ] && printf '/%s\\n' '${relPath(device.paths.boot_rc)}'`,
    'for f in "${R}"/vendor/tg_*; do [ -e "$f" ] && echo "${f#$R}"; done 2>/dev/null || true',
    'echo "@@DATA_TG"',
    `[ -e "\${R}/${relPath(device.paths.data_root)}" ] && printf '/%s\\n' '${relPath(device.paths.data_root)}'`,
    `[ -e "\${R}/${relPath(device.paths.data_root)}/current/flat.index" ] && printf '/%s\\n' '${relPath(device.paths.data_root)}/current/flat.index'`,
    `[ -e "\${R}/${relPath(device.paths.legacy_data_root)}" ] && printf '/%s\\n' '${relPath(device.paths.legacy_data_root)}'`,
    'echo "@@CURRENT_LINK"',
    `readlink "\${R}/${relPath(device.paths.current)}" 2>/dev/null || true`,
    'echo "@@CACHE_STATUS"',
    `p="\${R}/${relPath(device.paths.cache_dir)}/${device.files.cache_block}"; ` +
      'if [ ! -e "$p" ]; then echo NONE; elif [ ! -r "$p" ]; then echo UNREADABLE; else cat "$p" 2>/dev/null; fi',
  ].join("\n"));

  const tgSec = splitSections(tgRes.out);
  const vendorPaths = (tgSec.VENDOR_TG ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const dataPaths = (tgSec.DATA_TG ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const currentTarget = nonEmpty(tgSec.CURRENT_LINK);
  const cacheStatusRaw = (tgSec.CACHE_STATUS ?? "").trim();

  let bootTrigger: TinkerglassCheck["bootTrigger"] = "none";
  if (cacheStatusRaw === "UNREADABLE") bootTrigger = "unreadable";
  else if (!cacheStatusRaw || cacheStatusRaw === "NONE") bootTrigger = "none";
  else if (cacheStatusRaw.includes(device.paths.boot_rc) || cacheStatusRaw.includes("/vendor/tg_boot.rc")) {
    bootTrigger = "tinkerglass";
  } else {
    bootTrigger = "foreign";
  }

  const hasVersioned = vendorPaths.some((p) => p === device.paths.vendor_root || p === device.paths.current);
  const hasFlat = vendorPaths.some((p) => p.startsWith("/vendor/tg_")) || dataPaths.includes(`${device.paths.data_root}/current/flat.index`);
  const hasLegacy = dataPaths.includes(device.paths.legacy_data_root);
  const layout: TinkerglassCheck["layout"] = hasVersioned
    ? "versioned"
    : hasFlat
      ? "flat"
      : hasLegacy
        ? "legacy"
        : "none";

  // 3. Broad recursive directory listings
  report({ step: "listings", detail: "Reading directory listings" });
  const vendorLs = await dev.sh(
    'R="${TG_ROOT:-}"; if [ -e "${R}/vendor" ]; then find "${R}/vendor" -maxdepth 4 -ls 2>&1 || ls -laR "${R}/vendor" 2>&1; else echo "(absent)"; fi',
  );
  putText("listings/vendor.txt", "/vendor", vendorLs.out);

  const dataTgLs = await dev.sh(formatListingScript([device.paths.data_root, device.paths.legacy_data_root], true));
  putText("listings/data-tinkerglass.txt", `${device.paths.data_root},${device.paths.legacy_data_root}`, dataTgLs.out);

  const dataLs = await dev.sh(formatListingScript(DATA_LISTING_DIRS));
  putText("listings/data.txt", DATA_LISTING_DIRS.join(","), dataLs.out);

  const flightProbe = await dev.sh(
    'R="${TG_ROOT:-}"\n' +
      `cat "\${R}/blackbox/flight_latest" 2>/dev/null || true\n` +
      'echo "@@FLIGHT_DIRS"\n' +
      'for d in "${R}"/blackbox/flight[0-9]*; do [ -d "$d" ] && echo "${d}"; done 2>/dev/null || true',
  );
  const [flightLatestRaw = "", flightDirsRaw = ""] = flightProbe.out.split("@@FLIGHT_DIRS");
  const latestFlightName = resolveFlightDirName(flightLatestRaw, flightDirsRaw);
  const bbDirs = latestFlightName
    ? [...BLACKBOX_LISTING_DIRS, `/blackbox/${latestFlightName}`]
    : [...BLACKBOX_LISTING_DIRS];
  const bbLs = await dev.sh(formatListingScript(bbDirs));
  putText("listings/blackbox.txt", bbDirs.join(","), bbLs.out);

  const cacheLs = await dev.sh(formatListingScript(["/cache"], true));
  putText("listings/cache.txt", "/cache", cacheLs.out);

  // 4. System config & /cache/upgrade_test files
  for (const t of SYSTEM_PULL_TARGETS) {
    await addFile(t.devicePath, t.archivePath, t.maxBytes);
  }
  const cacheFiles = await discoverFiles(
    dev,
    `if [ -d "\${R}/${relPath(device.paths.cache_dir)}" ]; then find "\${R}/${relPath(device.paths.cache_dir)}" -maxdepth 3 -type f 2>/dev/null; fi`,
    `${device.paths.cache_dir}/`,
    20,
  );
  for (const p of cacheFiles) {
    await addFile(p, `system/cache-upgrade-test/${stripPrefix(p, `${device.paths.cache_dir}/`)}`, 128 * KIB);
  }

  // 5. All tinkerglass files (logs, state, config, run, metadata, legacy)
  report({ step: "tinkerglass", detail: "Collecting tinkerglass logs, state, and configs" });
  const dec = new TextDecoder();
  const textOf = (b: Uint8Array | null) => (b ? dec.decode(b) : null);

  for (const group of [
    { dir: device.paths.log, prefix: `${device.paths.log}/`, arch: "tinkerglass/log", limit: 10, maxBytes: 2 * MIB },
    { dir: device.paths.state, prefix: `${device.paths.state}/`, arch: "tinkerglass/state", limit: 30, maxBytes: 256 * KIB },
    { dir: device.paths.config, prefix: `${device.paths.config}/`, arch: "tinkerglass/config", limit: 30, maxBytes: 256 * KIB },
  ] as const) {
    const found = await discoverFiles(
      dev,
      `if [ -d "\${R}/${relPath(group.dir)}" ]; then find "\${R}/${relPath(group.dir)}" -type f 2>/dev/null; fi`,
      group.prefix,
      group.limit,
    );
    for (const p of found) {
      await addFile(p, `${group.arch}/${stripPrefix(p, group.prefix)}`, group.maxBytes);
    }
  }

  const runFiles = await discoverFiles(
    dev,
    `if [ -d "\${R}/${relPath(device.paths.run)}" ]; then find "\${R}/${relPath(device.paths.run)}" -type f 2>/dev/null; fi`,
    `${device.paths.run}/`,
    30,
  );
  for (const p of runFiles) {
    const skipLarge = RUN_BINARY_EXT_RE.test(p) ? 1 * MIB : undefined;
    await addFile(p, `tinkerglass/run/${stripPrefix(p, `${device.paths.run}/`)}`, 1 * MIB, skipLarge);
  }

  const legacyFiles = await discoverFiles(
    dev,
    `for d in log state config; do if [ -d "\${R}/${relPath(device.paths.legacy_data_root)}/$d" ]; then find "\${R}/${relPath(device.paths.legacy_data_root)}/$d" -type f 2>/dev/null; fi; done`,
    `${device.paths.legacy_data_root}/`,
    20,
  );
  for (const p of legacyFiles) {
    await addFile(p, `tinkerglass/legacy/${stripPrefix(p, `${device.paths.legacy_data_root}/`)}`, 512 * KIB);
  }

  const indexData =
    (await addFile(`${device.paths.current}/${device.files.index}`, "tinkerglass/index", 128 * KIB)) ??
    (await addFile(`${device.paths.data_root}/current/flat.index`, "tinkerglass/index", 128 * KIB));

  for (const [devBase, archBase] of [
    [device.paths.current, "tinkerglass/current"],
    [`${device.paths.data_root}/current`, "tinkerglass/current"],
  ] as const) {
    for (const meta of ["menu", "settings"]) {
      await addFile(`${devBase}/${meta}`, `${archBase}/${meta}`, 128 * KIB);
    }
    const manifests = await discoverFiles(
      dev,
      `if [ -d "\${R}/${relPath(devBase)}/manifests" ]; then find "\${R}/${relPath(devBase)}/manifests" -maxdepth 1 -type f -name '*.json' 2>/dev/null; fi`,
      `${devBase}/manifests/`,
      30,
    );
    for (const p of manifests) {
      await addFile(p, `${archBase}/manifests/${stripPrefix(p, `${devBase}/manifests/`)}`, 128 * KIB);
    }
  }

  await addFile(device.paths.boot_rc, "tinkerglass/boot.rc", 64 * KIB);
  if (!files["tinkerglass/boot.rc"]) {
    await addFile("/vendor/tg_boot.rc", "tinkerglass/boot.rc", 64 * KIB);
  }

  const stateText = (name: string) => {
    const b = files[`tinkerglass/state/${name}`];
    return b ? dec.decode(b).trim() : null;
  };
  const runningProcesses = psText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => TG_PROC_RE.test(l));

  const tinkerglass: TinkerglassCheck = {
    installed: layout !== "none",
    layout,
    vendorPaths,
    dataPaths,
    currentTarget,
    version: extractVersion(textOf(indexData), currentTarget),
    armed: files["tinkerglass/state/armed"] !== undefined,
    disabled: files["tinkerglass/state/disabled"] !== undefined,
    attempts: stateText("attempts"),
    lastBoot: stateText("last_boot"),
    lastCrash: stateText("last_crash"),
    bootTrigger,
    runningProcesses,
  };

  // 6. Other-mod & Android crash artifacts
  report({ step: "other-mods", detail: "Collecting other-mod and Android crash artifacts" });
  const initFiles = await discoverFiles(
    dev,
    'if [ -d "${R}/vendor/etc/init" ]; then find "${R}/vendor/etc/init" -maxdepth 2 -type f 2>/dev/null; fi',
    "/vendor/etc/init/",
    20,
  );
  for (const p of initFiles) {
    await addFile(p, `other-mods/vendor-etc-init/${stripPrefix(p, "/vendor/etc/init/")}`, 128 * KIB);
  }

  for (const [dir, archDir] of [
    ["/vendor/lib64", "other-mods/vendor-lib64"],
    ["/vendor/lib", "other-mods/vendor-lib"],
  ] as const) {
    const jsonFiles = await discoverFiles(
      dev,
      `if [ -d "\${R}/${relPath(dir)}" ]; then find "\${R}/${relPath(dir)}" -maxdepth 1 -type f -name '*.json' 2>/dev/null; fi`,
      `${dir}/`,
      20,
    );
    for (const p of jsonFiles) {
      await addFile(p, `${archDir}/${stripPrefix(p, `${dir}/`)}`, 128 * KIB);
    }
  }

  for (const name of [".natartos_bootcount", ".natartos_status", ".natartos_disabled"]) {
    await addFile(`/data/${name}`, `other-mods/data/${name}`, 64 * KIB);
  }

  const helmiFiles = await discoverFiles(
    dev,
    'for d in state log; do if [ -d "${R}/data/helmi/$d" ]; then find "${R}/data/helmi/$d" -type f 2>/dev/null; fi; done',
    "/data/helmi/",
    10,
  );
  for (const p of helmiFiles) {
    await addFile(p, `other-mods/helmi/${stripPrefix(p, "/data/helmi/")}`, 256 * KIB);
  }

  const androidTombstones = await discoverFiles(
    dev,
    'if [ -d "${R}/data/tombstones" ]; then find "${R}/data/tombstones" -maxdepth 2 -type f 2>/dev/null; fi',
    "/data/tombstones/",
    10,
  );
  for (const p of androidTombstones) {
    await addFile(p, `android/tombstones/${stripPrefix(p, "/data/tombstones/")}`, 512 * KIB);
  }

  const androidAnr = await discoverFiles(
    dev,
    'if [ -d "${R}/data/anr" ]; then find "${R}/data/anr" -maxdepth 2 -type f 2>/dev/null; fi',
    "/data/anr/",
    5,
  );
  for (const p of androidAnr) {
    await addFile(p, `android/anr/${stripPrefix(p, "/data/anr/")}`, 512 * KIB);
  }

  // 7. Broad /blackbox collection (never flight_record/, S2Whole-*, or GFLY-*)
  report({ step: "blackbox", detail: "Collecting /blackbox logs and crash history", done: 0, total: BLACKBOX_FIXED_TARGETS.length });
  for (const dir of ["/blackbox/info", "/blackbox/tags", "/blackbox/wlm_persistent"]) {
    const found = await discoverFiles(
      dev,
      `if [ -d "\${R}/${relPath(dir)}" ]; then find "\${R}/${relPath(dir)}" -maxdepth 2 -type f 2>/dev/null; fi`,
      `${dir}/`,
      20,
    );
    for (const p of found) {
      await addFile(p, `blackbox/${stripPrefix(p, "/blackbox/")}`, 256 * KIB);
    }
  }

  for (let i = 0; i < BLACKBOX_FIXED_TARGETS.length; i++) {
    const t = BLACKBOX_FIXED_TARGETS[i];
    report({ step: "blackbox", detail: t.devicePath, done: i, total: BLACKBOX_FIXED_TARGETS.length });
    await addFile(t.devicePath, t.archivePath, t.maxBytes);
  }

  const globGroups: readonly { script: string; prefix: string; archPrefix: string; limit: number; maxBytes: number }[] = [
    {
      script: 'for f in "${R}"/blackbox/system/lk_log_*.log; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true',
      prefix: "/blackbox/system/",
      archPrefix: "blackbox/system/",
      limit: 10,
      maxBytes: 64 * KIB,
    },
    {
      script: 'for f in "${R}"/blackbox/system/kmsg.log*; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true',
      prefix: "/blackbox/system/",
      archPrefix: "blackbox/system/",
      limit: 8,
      maxBytes: 2 * MIB,
    },
    {
      script: 'for f in "${R}"/blackbox/system/upgrade_report*; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true',
      prefix: "/blackbox/system/",
      archPrefix: "blackbox/system/",
      limit: 10,
      maxBytes: 128 * KIB,
    },
    {
      script: 'for f in "${R}"/blackbox/system/teec.log*; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true',
      prefix: "/blackbox/system/",
      archPrefix: "blackbox/system/",
      limit: 10,
      maxBytes: 64 * KIB,
    },
    {
      script: 'for f in "${R}"/blackbox/system/ew_wdg_anr_*.log; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true',
      prefix: "/blackbox/system/",
      archPrefix: "blackbox/system/",
      limit: 10,
      maxBytes: 1 * MIB,
    },
    {
      script: 'if [ -d "${R}/blackbox/system/pstore" ]; then find "${R}/blackbox/system/pstore" -maxdepth 2 -type f 2>/dev/null; fi',
      prefix: "/blackbox/system/pstore/",
      archPrefix: "blackbox/system/pstore/",
      limit: 20,
      maxBytes: 512 * KIB,
    },
    {
      script: 'if [ -d "${R}/blackbox/system/tombstones" ]; then find "${R}/blackbox/system/tombstones" -maxdepth 2 -type f 2>/dev/null; fi',
      prefix: "/blackbox/system/tombstones/",
      archPrefix: "blackbox/system/tombstones/",
      limit: 15,
      maxBytes: 512 * KIB,
    },
    {
      script: 'if [ -d "${R}/blackbox/system/crash_log" ]; then find "${R}/blackbox/system/crash_log" -maxdepth 2 -type f 2>/dev/null; fi',
      prefix: "/blackbox/system/crash_log/",
      archPrefix: "blackbox/system/crash_log/",
      limit: 15,
      maxBytes: 512 * KIB,
    },
    {
      script: 'if [ -d "${R}/blackbox/system/dontpanic" ]; then find "${R}/blackbox/system/dontpanic" -maxdepth 2 -type f 2>/dev/null; fi',
      prefix: "/blackbox/system/dontpanic/",
      archPrefix: "blackbox/system/dontpanic/",
      limit: 15,
      maxBytes: 512 * KIB,
    },
    {
      script: 'if [ -d "${R}/blackbox/system/info" ]; then find "${R}/blackbox/system/info" -maxdepth 2 -type f 2>/dev/null; fi',
      prefix: "/blackbox/system/info/",
      archPrefix: "blackbox/system/info/",
      limit: 15,
      maxBytes: 256 * KIB,
    },
    {
      script: 'if [ -d "${R}/blackbox/system/event_track" ]; then find "${R}/blackbox/system/event_track" -maxdepth 2 -type f 2>/dev/null; fi',
      prefix: "/blackbox/system/event_track/",
      archPrefix: "blackbox/system/event_track/",
      limit: 15,
      maxBytes: 256 * KIB,
    },
    {
      script: 'for f in "${R}"/blackbox/system/hms/hms_*.log; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true',
      prefix: "/blackbox/system/hms/",
      archPrefix: "blackbox/system/hms/",
      limit: 2,
      maxBytes: 512 * KIB,
    },
    {
      script: 'for f in "${R}"/blackbox/camera/log/cam.log*; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true',
      prefix: "/blackbox/camera/log/",
      archPrefix: "blackbox/camera/",
      limit: 1,
      maxBytes: 1 * MIB,
    },
  ];

  for (const g of globGroups) {
    const found = await discoverFiles(dev, g.script, g.prefix, g.limit);
    for (const p of found) {
      await addFile(p, `${g.archPrefix}${stripPrefix(p, g.prefix)}`, g.maxBytes);
    }
  }

  // Latest flight folder only: diagnostic logs only (never S2Whole-*, GFLY-*, or flight_record/).
  if (latestFlightName) {
    const flightPrefix = `/blackbox/${latestFlightName}/`;
    const flightGroups: readonly { pattern: string; limit: number; maxBytes: number }[] = [
      { pattern: `for f in "\${R}"/blackbox/${latestFlightName}/dji_dsp/dsp-*.log; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true`, limit: 2, maxBytes: 512 * KIB },
      { pattern: `for f in "\${R}"/blackbox/${latestFlightName}/interconnect/INTER-*.log; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true`, limit: 2, maxBytes: 256 * KIB },
      { pattern: `for f in "\${R}"/blackbox/${latestFlightName}/sdrs/SDRUART-*.log; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true`, limit: 2, maxBytes: 512 * KIB },
      { pattern: `for f in "\${R}"/blackbox/${latestFlightName}/diag/diag-*.log; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true`, limit: 2, maxBytes: 512 * KIB },
    ];
    for (const fg of flightGroups) {
      const found = await discoverFiles(dev, fg.pattern, flightPrefix, fg.limit);
      for (const p of found) {
        await addFile(p, `blackbox/flight-latest/${stripPrefix(p, flightPrefix)}`, fg.maxBytes);
      }
    }
  }

  // 8. Build summary.json and pack ZIP
  report({ step: "zip", detail: "Building recovery archive" });
  const summary: RecoverySummary = {
    recovery: 1,
    created: now.toISOString(),
    client: opts.client,
    platform: opts.platform,
    device: deviceInfo,
    tinkerglass,
    otherMods,
    collected,
    skipped,
    host: opts.host,
  };
  files["summary.json"] = strToU8(JSON.stringify(summary, null, 2) + "\n");

  const zip = zipSync(files, { level: 6 });
  return { summary, zip, filename: formatArchiveName(now) };
}
