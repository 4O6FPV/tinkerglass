// Read-only recovery collector: gathers system info, directory listings, tinkerglass
// logs/state, curated /blackbox/system logs, and checks for other mods or leftover shims
// into a single ZIP archive. Never writes to the goggles or changes SELinux state.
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
const DMESG_MAX = 512 * KIB;
const DYNAMIC_MAX = 256 * KIB;
const DYNAMIC_LIMIT = 10;

const SAFE_PROP_PREFIXES = [
  "ro.product.",
  "ro.build.",
  "ro.dji.",
  "ro.boot.",
  "init.svc.",
  "sys.usb.",
  "persist.sys.usb.",
  "dji.",
];
const SECRET_PROP_RE = /serial|mac|imei|meid|key|token|secret|pass|psk|uid|uuid/i;

const TG_PROC_RE = /\b(tgd|tg_tgd|tinkerglass_link|tinkerglass_hub|tg-usbd)\b/;

const BLACKBOX_TARGETS: readonly { devicePath: string; archivePath: string; maxBytes: number }[] = [
  { devicePath: "/blackbox/system/lk_log_0.log", archivePath: "blackbox/lk_log_0.log", maxBytes: 64 * KIB },
  { devicePath: "/blackbox/system/lk_log_1.log", archivePath: "blackbox/lk_log_1.log", maxBytes: 64 * KIB },
  { devicePath: "/blackbox/system/kmsg.log", archivePath: "blackbox/kmsg.log", maxBytes: 1 * MIB },
  { devicePath: "/blackbox/system/kmsg.log.1", archivePath: "blackbox/kmsg.log.1", maxBytes: 1 * MIB },
  { devicePath: "/blackbox/system/kmsg.log.2", archivePath: "blackbox/kmsg.log.2", maxBytes: 1 * MIB },
  { devicePath: "/blackbox/system/system.log", archivePath: "blackbox/system.log", maxBytes: 2 * MIB },
  { devicePath: "/blackbox/system/system.log.1", archivePath: "blackbox/system.log.1", maxBytes: 512 * KIB },
  { devicePath: "/blackbox/system/upgrade.log", archivePath: "blackbox/upgrade.log", maxBytes: 512 * KIB },
  { devicePath: "/blackbox/system/upgrade_report", archivePath: "blackbox/upgrade_report", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/upgrade_report_tmp", archivePath: "blackbox/upgrade_report_tmp", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/teec.log", archivePath: "blackbox/teec.log", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/teec.log.1", archivePath: "blackbox/teec.log.1", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/clean.log", archivePath: "blackbox/clean.log", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/clear_log.txt", archivePath: "blackbox/clear_log.txt", maxBytes: 128 * KIB },
  { devicePath: "/blackbox/system/time_record_history", archivePath: "blackbox/time_record_history", maxBytes: 128 * KIB },
];

const LISTING_GROUPS: readonly { archivePath: string; dirs: readonly string[] }[] = [
  {
    archivePath: "listings/vendor.txt",
    dirs: [
      "/vendor",
      "/vendor/lib64",
      "/vendor/lib",
      "/vendor/etc",
      "/vendor/etc/init",
      device.paths.vendor_root,
      "/vendor/natartos",
      "/vendor/custom",
    ],
  },
  {
    archivePath: "listings/data.txt",
    dirs: [
      "/data",
      device.paths.data_root,
      device.paths.state,
      device.paths.log,
      device.paths.run,
      device.paths.config,
      device.paths.legacy_data_root,
      "/data/dji",
      device.paths.shell_tmp,
      "/data/helmi",
      "/data/thirdparty",
      "/data/wtfos",
      "/data/opendji",
    ],
  },
  {
    archivePath: "listings/blackbox.txt",
    dirs: [
      "/blackbox",
      "/blackbox/system",
      "/blackbox/system/crash_log",
      "/blackbox/system/tombstones",
      "/blackbox/system/dontpanic",
      "/blackbox/system/pstore",
      "/blackbox/system/coredump",
    ],
  },
  {
    archivePath: "listings/cache.txt",
    dirs: ["/cache", device.paths.cache_dir],
  },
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

function filterProps(raw: string): string {
  const kept: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\[([^\]]+)\]:\s*\[(.*)\]\s*$/.exec(line.trim());
    if (!m) continue;
    const key = m[1];
    if (!SAFE_PROP_PREFIXES.some((p) => key.startsWith(p))) continue;
    if (SECRET_PROP_RE.test(key)) continue;
    kept.push(`[${key}]: [${m[2]}]`);
  }
  return kept.join("\n") + (kept.length ? "\n" : "");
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

function formatListingScript(dirs: readonly string[]): string {
  const parts = ['R="${TG_ROOT:-}"'];
  for (const d of dirs) {
    const rel = d.replace(/^\/+/, "");
    parts.push(`printf '=== /%s ===\\n' ${shq(rel)}`);
    parts.push(`if [ -e "\${R}/${rel}" ]; then ls -la "\${R}/${rel}" 2>&1; else echo "(absent)"; fi`);
  }
  return parts.join("\n");
}

type PullOutcome =
  | { kind: "ok"; data: Uint8Array; truncated: boolean; totalBytes?: number }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string };

async function pullCapped(dev: Device, devicePath: string, maxBytes: number): Promise<PullOutcome> {
  const rel = devicePath.replace(/^\/+/, "");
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

export async function collectRecovery(
  dev: Device,
  opts: {
    client: string;
    platform?: string;
    host?: string[];
    onProgress?: (p: RecoveryProgress) => void;
  },
): Promise<RecoveryResult> {
  const now = new Date();
  const report = (p: RecoveryProgress) => opts.onProgress?.(p);
  const files: Record<string, Uint8Array> = {};
  const collected: CollectedFile[] = [];
  const skipped: { path: string; reason: string }[] = [];

  const putText = (archivePath: string, devicePath: string, text: string) => {
    const data = strToU8(text);
    files[archivePath] = data;
    collected.push({ archivePath, devicePath, bytes: data.length, truncated: false, totalBytes: data.length });
  };

  const addFile = async (devicePath: string, archivePath: string, maxBytes: number): Promise<Uint8Array | null> => {
    const outcome = await pullCapped(dev, devicePath, maxBytes);
    if (outcome.kind === "missing") return null;
    if (outcome.kind === "unreadable") {
      skipped.push({ path: devicePath, reason: outcome.reason });
      return null;
    }
    files[archivePath] = outcome.data;
    collected.push({
      archivePath,
      devicePath,
      bytes: outcome.data.length,
      truncated: outcome.truncated,
      totalBytes: outcome.totalBytes,
    });
    return outcome.data;
  };

  // 1. System info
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
    'cat "$R/sys/fs/selinux/enforce" 2>/dev/null || true',
    'echo "@@GETPROP"',
    'getprop 2>/dev/null || true',
    'echo "@@MOUNTS"',
    'cat "$R/proc/mounts" 2>/dev/null || mount 2>/dev/null || true',
    'echo "@@DF"',
    'df -h 2>/dev/null || df 2>/dev/null || true',
    'echo "@@PS"',
    'ps -A 2>/dev/null || ps 2>/dev/null || true',
    'echo "@@DMESG"',
    `dmesg 2>/dev/null | tail -c ${DMESG_MAX} || true`,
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

  const filteredProps = filterProps(sys.GETPROP ?? "");
  if (filteredProps) putText("system/props.txt", "getprop", filteredProps);
  else skipped.push({ path: "getprop", reason: "no readable properties" });

  if (nonEmpty(sys.MOUNTS)) putText("system/mounts.txt", "/proc/mounts", (sys.MOUNTS ?? "").trim() + "\n");
  if (nonEmpty(sys.DF)) putText("system/df.txt", "df", (sys.DF ?? "").trim() + "\n");
  const psText = sys.PS ?? "";
  if (nonEmpty(psText)) putText("system/ps.txt", "ps", psText.trim() + "\n");
  if (nonEmpty(sys.DMESG)) putText("system/dmesg.txt", "dmesg", sys.DMESG ?? "");
  else skipped.push({ path: "dmesg", reason: "empty or permission denied" });

  // 2. Directory listings
  report({ step: "listings", detail: "Reading directory listings" });
  for (const group of LISTING_GROUPS) {
    const r = await dev.sh(formatListingScript(group.dirs));
    putText(group.archivePath, group.dirs.join(","), r.out);
  }

  // 3. Check tinkerglass & other mods
  report({ step: "mods", detail: "Checking tinkerglass and other mods" });
  const otherMods = await detectOtherMods(dev);

  const tgRes = await dev.sh([
    'R="${TG_ROOT:-}"',
    'echo "@@VENDOR_TG"',
    `[ -e "\${R}/${device.paths.vendor_root.slice(1)}" ] && printf '/%s\\n' '${device.paths.vendor_root.slice(1)}'`,
    `[ -e "\${R}/${device.paths.current.slice(1)}" ] && printf '/%s\\n' '${device.paths.current.slice(1)}'`,
    `[ -e "\${R}/${device.paths.boot_rc.slice(1)}" ] && printf '/%s\\n' '${device.paths.boot_rc.slice(1)}'`,
    'for f in "${R}"/vendor/tg_*; do [ -e "$f" ] && echo "${f#$R}"; done 2>/dev/null || true',
    'echo "@@DATA_TG"',
    `[ -e "\${R}/${device.paths.data_root.slice(1)}" ] && printf '/%s\\n' '${device.paths.data_root.slice(1)}'`,
    `[ -e "\${R}/${device.paths.data_root.slice(1)}/current/flat.index" ] && printf '/%s\\n' '${device.paths.data_root.slice(1)}/current/flat.index'`,
    `[ -e "\${R}/${device.paths.legacy_data_root.slice(1)}" ] && printf '/%s\\n' '${device.paths.legacy_data_root.slice(1)}'`,
    'echo "@@CURRENT_LINK"',
    `readlink "\${R}/${device.paths.current.slice(1)}" 2>/dev/null || true`,
    'echo "@@CACHE_STATUS"',
    `p="\${R}/${device.paths.cache_dir.slice(1)}/${device.files.cache_block}"; ` +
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

  // 4. Pull tinkerglass logs, state, index, boot.rc (never config/*.conf — may contain Wi-Fi PSKs)
  report({ step: "tinkerglass", detail: "Collecting tinkerglass logs and state" });
  const dec = new TextDecoder();
  const textOf = (b: Uint8Array | null) => (b ? dec.decode(b) : null);

  await addFile(`${device.paths.log}/${device.files.log}`, "tinkerglass/log/tinkerglass.log", 2 * device.limits.log_bytes);
  await addFile(`${device.paths.log}/${device.files.log}.1`, "tinkerglass/log/tinkerglass.log.1", 2 * device.limits.log_bytes);
  await addFile(`${device.paths.legacy_data_root}/log/${device.files.log}`, "tinkerglass/legacy-log/tinkerglass.log", 2 * device.limits.log_bytes);
  await addFile(`${device.paths.legacy_data_root}/log/${device.files.log}.1`, "tinkerglass/legacy-log/tinkerglass.log.1", 2 * device.limits.log_bytes);

  const stateValues = new Map<string, string | null>();
  for (const name of ["armed", "disabled", "attempts", "build", "install_id", "last_boot", "last_crash", "journal", "usb_mode"]) {
    const b = await addFile(devPath("state", name), `tinkerglass/state/${name}`, 128 * KIB);
    stateValues.set(name, b ? dec.decode(b).trim() : null);
  }

  for (const rel of [
    "session",
    "health",
    "breadcrumb",
    "crash",
    "pcdisplay/bridge.log",
    "pcdisplay/bridge.log.1",
    "screencast/bridge.log",
    "screencast/bridge.log.1",
  ]) {
    await addFile(devPath("run", rel), `tinkerglass/run/${rel}`, 1 * MIB);
  }

  const indexData =
    (await addFile(`${device.paths.current}/${device.files.index}`, "tinkerglass/index", 128 * KIB)) ??
    (await addFile(`${device.paths.data_root}/current/flat.index`, "tinkerglass/index", 128 * KIB));

  await addFile(device.paths.boot_rc, "tinkerglass/boot.rc", 64 * KIB);
  if (!files["tinkerglass/boot.rc"]) {
    await addFile("/vendor/tg_boot.rc", "tinkerglass/boot.rc", 64 * KIB);
  }

  await addFile("/vendor/default.prop", "system/vendor-default.prop", 64 * KIB);
  await addFile(`${device.paths.cache_dir}/${device.files.cache_tag}`, "system/cache-upgrade-info", 64 * KIB);
  await addFile(`${device.paths.cache_dir}/${device.files.cache_block}`, "system/cache-saved-cmd", 64 * KIB);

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
    armed: stateValues.get("armed") !== null,
    disabled: stateValues.get("disabled") !== null,
    attempts: stateValues.get("attempts") ?? null,
    lastBoot: stateValues.get("last_boot") ?? null,
    lastCrash: stateValues.get("last_crash") ?? null,
    bootTrigger,
    runningProcesses,
  };

  // 5. Pull curated /blackbox/system logs (never flight* or coredump/* binaries)
  report({ step: "blackbox", detail: "Collecting /blackbox/system logs", done: 0, total: BLACKBOX_TARGETS.length });
  for (let i = 0; i < BLACKBOX_TARGETS.length; i++) {
    const t = BLACKBOX_TARGETS[i];
    report({ step: "blackbox", detail: t.devicePath, done: i, total: BLACKBOX_TARGETS.length });
    await addFile(t.devicePath, t.archivePath, t.maxBytes);
  }

  // Dynamic discovery of recent crash logs, tombstones, dontpanic, pstore, and ANR logs.
  const dynRes = await dev.sh([
    'R="${TG_ROOT:-}"',
    'for d in /blackbox/system/crash_log /blackbox/system/tombstones /blackbox/system/dontpanic /blackbox/system/pstore; do',
    '  if [ -d "$R$d" ]; then find "$R$d" -maxdepth 2 -type f 2>/dev/null; fi',
    'done',
    'for f in "$R"/blackbox/system/ew_wdg_anr_*.log; do [ -f "$f" ] && echo "$f"; done 2>/dev/null || true',
  ].join("\n"));

  const dynCandidates = dynRes.out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (dynCandidates.length > 0) {
    const statRes = await dev.sh(
      dynCandidates.map((p) => `stat -c '%Y %n' ${shq(p)} 2>/dev/null || printf '0 %s\\n' ${shq(p)}`).join("\n"),
    );
    const ranked = statRes.out
      .split(/\r?\n/)
      .map((l) => {
        const sp = l.indexOf(" ");
        if (sp <= 0) return null;
        return { mtime: Number.parseInt(l.slice(0, sp), 10) || 0, rawPath: l.slice(sp + 1).trim() };
      })
      .filter((x): x is { mtime: number; rawPath: string } => x !== null && x.rawPath.length > 0)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, DYNAMIC_LIMIT);

    for (const item of ranked) {
      const idx = item.rawPath.indexOf("/blackbox/system/");
      if (idx < 0) continue;
      const devPathRel = item.rawPath.slice(idx);
      const archRel = `blackbox/${devPathRel.slice("/blackbox/system/".length)}`;
      await addFile(devPathRel, archRel, DYNAMIC_MAX);
    }
  }

  // 6. Build summary.json and pack ZIP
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
