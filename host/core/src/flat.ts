// Flat /vendor install plan for firmware whose selinux policy stays enforcing (Goggles N3, zv300):
// preload libraries and the boot launcher live as flat files in /vendor (existing files only, no new
// dirs), everything else under /data/tinkerglass/current. Pure (no device access). See docs/t1-enforcing.md.
import { sha256Hex } from "./bundle.ts";
import type { FlatInstallConfig, FirmwareInfo } from "./contract.ts";
import type { Plan } from "./plan.ts";

const VENDOR_ROOT = "/vendor/";

export interface FlatStageFile {
  /** path inside the bundle/version (as in Plan.files) */
  path: string;
  /** device path: /vendor/<file> for preload libraries, <data_current>/<path> otherwise */
  dest: string;
  data: Uint8Array;
  mode: string;
  sha256: string;
  kind: "vendor" | "data";
}

export interface FlatPlan {
  version: string;
  id: string;
  /** data directory on the device: <data_current> */
  dir: string;
  files: FlatStageFile[];
  /** preload libraries in load order: source path in the bundle and flat /vendor path */
  preload: { src: string; dest: string }[];
  /** manifest written to <data_current>/flat.index */
  index: string;
  mods: Plan["mods"];
  warnings: string[];
  bootStart: boolean;
  /** files written by the two-domain push (kind === "vendor") */
  vendor: FlatStageFile[];
  /** files written as su under /data (kind === "data") */
  data: FlatStageFile[];
}

/** Preload path in Plan.index (`preload <path>` lines, loader first). */
function preloadPaths(index: string): string[] {
  const out: string[] = [];
  for (const line of index.split("\n")) {
    if (line.startsWith("preload ")) out.push(line.slice("preload ".length).trim());
  }
  return out;
}

/** Flat name in /vendor for a preload library: core/<name>.so -> tg_core_<name>.so,
 *  mods/<id>/<id>.so -> tg_<id>.so, anything else tg_<sanitised stem>.so. */
export function flatLibName(path: string, cfg: Pick<FlatInstallConfig, "vendor_prefix" | "loader">): string {
  if (path === "lib/loader.so") return cfg.loader;
  const core = /^core\/([A-Za-z0-9_.-]+)\.so$/.exec(path);
  if (core) return `${cfg.vendor_prefix}core_${core[1].replace(/[^A-Za-z0-9_]/g, "_")}.so`;
  const mod = /^mods\/([A-Za-z0-9_.-]+)\/[^/]+\.so$/.exec(path);
  if (mod) return `${cfg.vendor_prefix}${mod[1].replace(/[^A-Za-z0-9_]/g, "_")}.so`;
  const stem = path.replace(/^.*\//, "").replace(/\.so$/, "").replace(/[^A-Za-z0-9_]/g, "_");
  return `${cfg.vendor_prefix}${stem}.so`;
}

/** Build the flat plan from a normal (versioned) Plan. Requires a firmware with `install_flat`. */
/** Flat /vendor device path for a non-preload bundle asset: boot starter and boot script. */
export function flatAssetDest(path: string, cfg: Pick<FlatInstallConfig, "boot_so" | "boot_script">): string | null {
  if (path === "lib/b.so") return cfg.boot_so;
  if (path === "boot.sh") return cfg.boot_script;
  return null;
}

export async function makeFlatPlan(plan: Plan, fw: FirmwareInfo): Promise<FlatPlan> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg)
    throw new Error(`${fw.platform} firmware ${fw.version ?? "unknown"} does not use the flat /vendor layout`);
  if (!cfg.vendor_prefix.startsWith("/vendor/") || cfg.vendor_prefix.slice("/vendor/".length).includes("/"))
    throw new Error(`flat vendor_prefix must name files directly in /vendor: ${cfg.vendor_prefix}`);
  const preloadSrc = preloadPaths(plan.index);
  if (preloadSrc[0] !== "lib/loader.so") throw new Error("plan index does not start its preload list with lib/loader.so");
  const preload = preloadSrc.map((src) => ({ src, dest: flatLibName(src, cfg) }));
  const seen = new Map<string, string>();
  for (const p of preload) {
    if (!p.dest.startsWith(cfg.vendor_prefix) || p.dest.slice(cfg.vendor_prefix.length).includes("/"))
      throw new Error(`flat preload name is not a flat /vendor file: ${p.dest}`);
    const other = seen.get(p.dest);
    if (other) throw new Error(`flat /vendor name collision: ${p.dest} (${other} and ${p.src})`);
    seen.set(p.dest, p.src);
  }
  const vendorBySrc = new Map(preload.map((p) => [p.src, p.dest]));
  for (const f of plan.files) {
    const adest = flatAssetDest(f.path, cfg);
    if (!adest) continue;
    if (!adest.startsWith(VENDOR_ROOT) || adest.slice(VENDOR_ROOT.length).includes("/") || adest.slice(VENDOR_ROOT.length).startsWith("."))
      throw new Error(`flat boot asset is not a flat /vendor file: ${adest}`);
    const other = seen.get(adest);
    if (other) throw new Error(`flat /vendor name collision: ${adest} (${other} and ${f.path})`);
    seen.set(adest, f.path);
    vendorBySrc.set(f.path, adest);
  }
  const files: FlatStageFile[] = [];
  for (const f of plan.files) {
    const vdest = vendorBySrc.get(f.path);
    const dest = vdest ?? `${cfg.data_current}/${f.path}`;
    files.push({ path: f.path, dest, data: f.data, mode: f.entry.mode, sha256: f.entry.sha256, kind: vdest ? "vendor" : "data" });
  }
  for (const p of preload) {
    if (!plan.files.some((f) => f.path === p.src)) throw new Error(`plan has no file for preload ${p.src}`);
  }
  const index = new TextEncoder().encode(flatIndex(plan, cfg, files, preload));
  const indexPath = "flat.index";
  const indexPathDest = `${cfg.data_current}/${indexPath}`;
  files.push({
    path: indexPath, dest: indexPathDest, data: index, mode: "0644",
    sha256: await sha256Hex(index), kind: "data",
  });
  const text = new TextDecoder().decode(index);
  return {
    version: plan.version, id: plan.id, dir: cfg.data_current, files, preload,
    index: text, mods: plan.mods, warnings: plan.warnings, bootStart: plan.bootStart,
    vendor: files.filter((f) => f.kind === "vendor"),
    data: files.filter((f) => f.kind === "data"),
  };
}

function flatIndex(plan: Plan, cfg: FlatInstallConfig, files: FlatStageFile[], preload: { src: string; dest: string }[]): string {
  const lines = ["tinkerglass-flat 1", `version ${plan.version}`, `id ${plan.id}`, "layout vendor_flat",
    `data ${cfg.data_current}`, `boot_so ${cfg.boot_so}`, `boot_script ${cfg.boot_script}`, `gps_lib ${cfg.gps_lib}`];
  for (const f of files) lines.push(`file ${f.kind} ${f.dest} ${f.mode} ${f.sha256} ${f.data.length}`);
  for (const p of preload) lines.push(`preload ${p.dest} ${p.src}`);
  for (const m of plan.mods) lines.push(`mod ${m.manifest.id} ${m.manifest.version}`);
  return lines.join("\n") + "\n";
}
