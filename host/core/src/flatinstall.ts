// The install of the flat layout (Goggles N3). There is one set of files, replaced in place, so:
// - flat.index goes first and comes back last. Without it the launcher leaves the stock UI alone
//   and nothing counts as installed: an install cut short never runs a mix of two versions.
// - what is replaced is read before (readFlatSnapshot) and written back when the new version fails.
// - files that belong to neither are removed only once the new version runs (sweepFlat).
// Data files are written as su, /vendor through dji_services (vendorpush.ts).
import { sha256Hex, type Bundle } from "./bundle.ts";
import { BUILD_ID_SH, device, type FirmwareInfo, type FlatInstallConfig } from "./contract.ts";
import { shOk, shq, type Device } from "./device.ts";
import { flatIndexFiles, makeFlatPlan, type FlatPlan } from "./flat.ts";
import { md5Hex, patchGpsHook } from "./gpshook.ts";
import { makePlan, type Plan, type Selection } from "./plan.ts";
import { pushVendorFiles, removeVendorFiles, type ServiceRunner } from "./vendorpush.ts";
import { BUILD_FILE, flatSessionStatus, LAST_CRASH_FILE, stopFlatSession } from "./flatsession.ts";

type Log = (s: string) => void;

export interface FlatInstallOpts {
  log?: Log;
  progress?: (done: number, total: number) => void;
}

export interface FlatInstallResult {
  plan: Plan;
  flat: FlatPlan;
}

interface FlatFile { dest: string; data: Uint8Array; mode: string; sha256: string }

/** An installed version, complete and checked. */
export interface FlatSnapshot {
  index: Uint8Array;
  files: FlatFile[];
}

const indexPath = (cfg: FlatInstallConfig) => `${cfg.data_current}/flat.index`;
const inVendor = (f: { dest: string }) => f.dest.startsWith("/vendor/");

function layout(fw: FirmwareInfo): FlatInstallConfig {
  if (fw.installLayout !== "vendor_flat" || !fw.flat)
    throw new Error(`${fw.platform} firmware ${fw.version ?? "unknown"} does not use the flat /vendor layout`);
  return fw.flat;
}

/** Read the installed version back, to be able to return to it; null when there is none, or when a
 *  file is missing or is not the one its index names. */
export async function readFlatSnapshot(dev: Device, fw: FirmwareInfo, log: Log = () => {}): Promise<FlatSnapshot | null> {
  const cfg = layout(fw);
  let index: Uint8Array;
  try { index = await dev.pull(indexPath(cfg)); } catch { return null; }
  try {
    const files: FlatFile[] = [];
    for (const f of flatIndexFiles(new TextDecoder().decode(index), cfg).all) {
      const data = await dev.pull(f.dest);
      if (await sha256Hex(data) !== f.hash) throw new Error(`${f.dest} is not the installed file`);
      files.push({ dest: f.dest, data, mode: f.mode, sha256: f.hash });
    }
    return { index, files };
  } catch (e) {
    log(`the installed version is damaged and can't be returned to: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** The /vendor files that already are as `files` wants them, by what is really there: an install may
 *  have been cut off anywhere, between a file and its mode too. Leaving them alone matters for b.so:
 *  dji_sys has it mapped since power-on, and while a replaced file is in use /vendor can't be made
 *  read-only again. */
async function unchangedVendorFiles(dev: Device, files: FlatFile[]): Promise<Set<string>> {
  const wanted = files.filter(inVendor), same = new Set<string>();
  if (!wanted.length) return same;
  const modes = new Map((await dev.sh(`stat -c '%a %n' ${wanted.map((f) => shq(f.dest)).join(" ")} 2>/dev/null`)).out
    .split("\n").map((l) => l.trim().split(" ")).map(([mode, path]) => [path, mode?.padStart(4, "0")]));
  for (const f of wanted)
    if (modes.get(f.dest) === f.mode && await dev.pull(f.dest).then(sha256Hex, () => "") === f.sha256) same.add(f.dest);
  return same;
}

/** Put a version in place of what is there. `same`: the /vendor files that already are as wanted. */
async function writeFlat(
  dev: Device, fw: FirmwareInfo, version: FlatSnapshot, same: Set<string>, dirs: string[], run: ServiceRunner, log: Log,
  progress: (done: number, total: number) => void = () => {},
): Promise<void> {
  const cfg = layout(fw), index = shq(indexPath(cfg));
  await shOk(dev, `rm -f ${index} ${shq(LAST_CRASH_FILE)} && sync`);
  const all = new Set(dirs);
  all.add(BUILD_FILE.replace(/\/[^/]+$/, ""));
  for (const f of version.files) if (!inVendor(f)) all.add(f.dest.replace(/\/[^/]+$/, ""));
  all.add(cfg.data_current);
  await shOk(dev, `umask 022; mkdir -p ${[...all].map(shq).join(" ")}`);
  const todo = version.files.filter((f) => !same.has(f.dest)), total = todo.reduce((n, f) => n + f.data.length, 0);
  let done = 0;
  const wrote = (f: FlatFile) => progress(done += f.data.length, total);
  log(`writing ${todo.length} file(s)${same.size ? `; ${same.size} in /vendor are unchanged` : ""}…`);
  for (const f of todo) if (!inVendor(f)) { await dev.push(f.dest, f.data, Number.parseInt(f.mode, 8)); wrote(f); }
  const vendor = todo.filter(inVendor);
  await pushVendorFiles(dev, fw, vendor, run, log, { pushed: (i) => wrote(vendor[i]) });
  await shOk(dev, `umask 022; echo "${BUILD_ID_SH}" > ${shq(BUILD_FILE)}`);
  await dev.push(`${indexPath(cfg)}.new`, version.index, 0o644);
  await shOk(dev, `sync && mv -f ${shq(`${indexPath(cfg)}.new`)} ${index} && sync`);
}

export async function installFlat(
  dev: Device,
  bundle: Bundle,
  sel: Selection,
  fw: FirmwareInfo,
  runService: ServiceRunner,
  opts: FlatInstallOpts = {},
): Promise<FlatInstallResult> {
  const log = opts.log ?? (() => {}), cfg = layout(fw);
  const plan = await makePlan(bundle, sel, fw.version, fw.platform);
  const flat = await makeFlatPlan(plan, fw);
  const index = flat.files.find((f) => f.dest === indexPath(cfg));
  if (!index) throw new Error("the flat plan has no flat.index");
  if ((await flatSessionStatus(dev)).running) {
    log("stopping the running modded UI before replacing its files…");
    await stopFlatSession(dev, { log });
  }
  const dirs: string[] = device.tree.data_dirs.map((k) => device.paths[k as keyof typeof device.paths]);
  for (const k of device.tree.mod_dirs) for (const d of flat.modDirs) dirs.push(`${device.paths[k as keyof typeof device.paths]}/${d}`);
  const version = { index: index.data, files: flat.files.filter((f) => f !== index) };
  await writeFlat(dev, fw, version, await unchangedVendorFiles(dev, version.files), dirs, runService, log, opts.progress);
  return { plan, flat };
}

/** Return to the version read before a failed install. */
export async function rollbackFlat(dev: Device, fw: FirmwareInfo, previous: FlatSnapshot, runService: ServiceRunner, log: Log = () => {}): Promise<void> {
  if ((await flatSessionStatus(dev)).running) await stopFlatSession(dev, { log });
  await writeFlat(dev, fw, previous, await unchangedVendorFiles(dev, previous.files), [], runService, log);
}

/** Our files in /vendor that `keep` does not name, a cut-off push's temporary ones included. The
 *  prefix is ours alone; /vendor/b.so is not among them, DJI's library may need it. */
async function strayVendorFiles(dev: Device, cfg: FlatInstallConfig, keep: Set<string>): Promise<string[]> {
  const prefix = cfg.vendor_prefix.slice("/vendor/".length);
  return (await shOk(dev, "ls -a /vendor")).split(/\s+/)
    .filter((n) => (n.startsWith(prefix) && /^[A-Za-z0-9._-]+$/.test(n)) || /^\.tg_[0-9a-f]+$/.test(n))
    .map((n) => `/vendor/${n}`).filter((p) => !keep.has(p));
}

/** Remove what earlier versions and mods left behind. Call it only while the installed version runs
 *  or nothing does: an old program must not be in use any more. */
export async function sweepFlat(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, log: Log = () => {}): Promise<void> {
  const cfg = layout(fw);
  const keep = new Set(flatIndexFiles(new TextDecoder().decode(await dev.pull(indexPath(cfg))), cfg).all.map((f) => f.dest));
  const vendor = await strayVendorFiles(dev, cfg, keep);
  if (vendor.length) {
    log(`removing ${vendor.length} file(s) of earlier versions from /vendor`);
    await removeVendorFiles(dev, fw, vendor, runService, log);
  }
  const data = (await shOk(dev, `find ${shq(cfg.data_current)} -type f`)).split("\n")
    .filter((p) => p.startsWith(`${cfg.data_current}/`) && p !== indexPath(cfg) && p !== `${cfg.data_current}/tgd` && !keep.has(p));
  for (let i = 0; i < data.length; i += 50) await shOk(dev, `rm -f ${data.slice(i, i + 50).map(shq).join(" ")}`);
}

/** Make DJI's gps.default.so load /vendor/b.so at boot, unless it does already. Refuses a file
 *  that is not the one known for this firmware; the original is kept in backup_dir. */
export async function installBootHook(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, log: (s: string) => void = () => {}): Promise<void> {
  const cfg = fw.flat;
  if (!cfg) throw new Error(`${fw.platform} does not use the flat /vendor layout`);
  const cur = await dev.pull(cfg.gps_lib);
  if (md5Hex(cur) === cfg.gps_md5_patched.toLowerCase()) {
    log("gps.default.so boot hook already present");
    return;
  }
  const patched = patchGpsHook(cur, cfg, "add");
  await shOk(dev, `umask 022; mkdir -p ${shq(cfg.backup_dir)}`);
  await dev.push(`${cfg.backup_dir}/gps.default.so`, cur, 0o644);
  log("installing the gps.default.so boot hook (original kept in backup_dir)");
  await pushVendorFiles(dev, fw, [{ dest: cfg.gps_lib, data: patched, mode: "0644" }], runService, log, { existing: true });
}

export interface FlatUninstallResult {
  removed: string[];
  gpsRestored: boolean;
}

/** Put DJI's own gps.default.so back, from the backup or by undoing the patch; both are checked
 *  against the stock file's md5. Throws when that can't be done: /vendor/b.so must stay then. */
async function restoreGps(dev: Device, fw: FirmwareInfo, run: ServiceRunner, log: Log): Promise<boolean> {
  const cfg = layout(fw), stock = cfg.gps_md5_stock.toLowerCase();
  const cur = await dev.pull(cfg.gps_lib), md5 = md5Hex(cur);
  if (md5 === stock) return false;
  if (md5 !== cfg.gps_md5_patched.toLowerCase())
    throw new Error(`gps.default.so on the device is neither stock nor the patched file (md5 ${md5}); not touching it`);
  const backup = await dev.pull(`${cfg.backup_dir}/gps.default.so`).catch(() => null);
  const original = backup && md5Hex(backup) === stock ? backup : patchGpsHook(cur, cfg, "remove");
  log("restoring the original gps.default.so");
  await pushVendorFiles(dev, fw, [{ dest: cfg.gps_lib, data: original, mode: "0644" }], run, log, { existing: true });
  return true;
}

/** Remove every file of ours from /vendor and the programs under /data, DJI's library first: it must
 *  never name a file that is gone. Settings and the mods' data stay. */
export async function uninstallFlat(dev: Device, fw: FirmwareInfo, runService: ServiceRunner, opts: { log?: Log } = {}): Promise<FlatUninstallResult> {
  const log = opts.log ?? (() => {}), cfg = layout(fw);
  if ((await flatSessionStatus(dev)).running) {
    log("stopping the running modded UI before uninstalling…");
    await stopFlatSession(dev, { log });
  }
  const gpsRestored = await restoreGps(dev, fw, runService, log);
  await shOk(dev, `rm -f ${shq(indexPath(cfg))} && sync`);
  const removed = await strayVendorFiles(dev, cfg, new Set());
  if ((await dev.sh(`test -e ${shq(cfg.boot_so)}`)).code === 0) removed.push(cfg.boot_so);
  await removeVendorFiles(dev, fw, removed, runService, log);
  await shOk(dev, `rm -rf ${shq(cfg.data_current)}`);
  // the UI's own files: this shell may not remove its sockets, the UI's domain may
  await runService(`rm -rf ${shq(device.paths.run)}`);
  return { removed, gpsRestored };
}
