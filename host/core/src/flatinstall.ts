// Flat install pipeline for enforcing firmware (Goggles N3, zv300): plan -> data files as su ->
// flat /vendor preloads via the two-domain push -> optional gps.default.so boot hook (patched copy
// of the user's own stock file, original kept under backup_dir). Start/stop via the vendor launcher
// and uninstall/restore are not wired yet (docs/t1-enforcing.md).
import type { Bundle } from "./bundle.ts";
import type { FirmwareInfo } from "./contract.ts";
import { shOk, shq, type Device } from "./device.ts";
import { makeFlatPlan, type FlatPlan } from "./flat.ts";
import { md5Hex, patchGpsHook } from "./gpshook.ts";
import { makePlan, type Plan, type Selection } from "./plan.ts";
import { pushVendorFiles, type ServiceRunner } from "./vendorpush.ts";

export interface FlatInstallOpts {
  /** patch /vendor/lib64/gps.default.so and install the original under backup_dir (default true) */
  bootHook?: boolean;
  log?: (s: string) => void;
}

export interface FlatInstallResult {
  plan: Plan;
  flat: FlatPlan;
  /** true when the boot hook was already present or has just been installed */
  gpsPatched: boolean;
}

export async function installFlat(
  dev: Device,
  bundle: Bundle,
  sel: Selection,
  fw: FirmwareInfo,
  runService: ServiceRunner,
  opts: FlatInstallOpts = {},
): Promise<FlatInstallResult> {
  const log = opts.log ?? (() => {});
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg)
    throw new Error(`${fw.platform} firmware ${fw.version ?? "unknown"} does not use the flat /vendor layout`);
  const plan = await makePlan(bundle, sel, fw.version, fw.platform);
  const flat = await makeFlatPlan(plan, fw);

  // 1. data files under data_current as su (adb push into /data)
  const dirs = new Set<string>();
  for (const f of flat.data) dirs.add(f.dest.replace(/\/[^/]+$/, ""));
  log(`creating data directories under ${cfg.data_current}…`);
  await shOk(dev, `umask 022; mkdir -p ${[...dirs].map(shq).join(" ")}`);
  for (const f of flat.data) await dev.push(f.dest, f.data, Number.parseInt(f.mode, 8));

  // 2. preload libraries flat in /vendor through the two-domain push
  await pushVendorFiles(dev, fw, flat.vendor.map((f) => ({ dest: f.dest, data: f.data, mode: f.mode })), runService, log);

  // 3. boot hook in the user's own gps.default.so
  let gpsPatched = false;
  if (opts.bootHook !== false) {
    const cur = await dev.pull(cfg.gps_lib);
    const md5 = md5Hex(cur);
    if (md5 === cfg.gps_md5_patched.toLowerCase()) {
      log("gps.default.so boot hook already present");
      gpsPatched = true;
    } else {
      const patched = patchGpsHook(cur, cfg, "add");
      await shOk(dev, `umask 022; mkdir -p ${shq(cfg.backup_dir)}`);
      await dev.push(`${cfg.backup_dir}/gps.default.so`, cur, 0o644);
      log("installing the gps.default.so boot hook (original kept in backup_dir)");
      await pushVendorFiles(dev, fw, [{ dest: cfg.gps_lib, data: patched, mode: "0644" }], runService, log, { existing: true });
      gpsPatched = true;
    }
  }
  return { plan, flat, gpsPatched };
}
