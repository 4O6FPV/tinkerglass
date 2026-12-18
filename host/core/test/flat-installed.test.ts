// The installed mods, their panels and settings as read back from the flat layout (Goggles N3).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildHostTgd } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { tmpDir } from "../../leftovers.ts";
import { linuxC } from "../../testing.ts";
import { backendOf, installedModsOf as readInstalledMods } from "../src/backend.ts";
import { sha256Hex, type Bundle, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Device } from "../src/device.ts";
import { makeFlatPlan, type FlatPlan } from "../src/flat.ts";
import { composeLocalMods, readLocalModRelease, type LocalModRelease } from "../src/mod/compose.ts";
import { installedPath, readInstalledLocalMod, readInstalledPanel } from "../src/mod/installed.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { planMarketplace } from "../src/mod/plan.ts";
import { writeModRelease } from "../src/mod/release.ts";
import { makePlan } from "../src/plan.ts";

const fw = firmwareInfo("01.00.0900", "zv300");
const enc = (s: string) => new TextEncoder().encode(s);
const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644"): Promise<FileEntry> =>
  ({ path, size: enc(data).length, sha256: await sha256Hex(enc(data)), mode, label });

async function platformBundle(): Promise<Bundle> {
  const data: [string, FileEntry["label"], FileEntry["mode"]][] = [
    ["bin/tgd", "exec", "0755"], ["bin/tg-usbd", "exec", "0755"], ["lib/loader.so", "lib", "0644"],
    ["lib/bootstrap.so", "lib", "0644"], ["boot.sh", "exec", "0755"], ["boot.rc", "file", "0644"],
  ];
  const files = await Promise.all(data.map(([path, label, mode]) => entry(path, path, label, mode)));
  return { source: "local", files: new Map(data.map(([path]) => [path, enc(path)])),
    meta: { schema: 2, name: "tinkerglass", version: "0.5.0", sdk: device.sdk, runtime: { files }, mods: [] } };
}

/** A mod with every kind of file: preload, executable, asset and panel. */
async function localMod(): Promise<LocalModRelease> {
  const native: [string, FileEntry["label"], FileEntry["mode"]][] = [
    ["mods/alpha/alpha.so", "lib", "0644"], ["mods/alpha/bin/view", "exec", "0755"], ["mods/alpha/assets/a.jpg", "file", "0644"],
  ];
  const html = "<!doctype html><title>alpha</title>";
  const { sha256, size } = await entry("index.html", html, "file");
  return readLocalModRelease(writeModRelease({
    schema: 1, sdk: device.sdk,
    manifest: validateManifest({
      schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test", sdk: "^1.0.0", platforms: { zv300: "1.0.900" },
      assets: ["assets/*.jpg"], web: { panel: "web/Panel.svelte" },
      build: { preload: { src: ["main.c"] }, bins: { view: { src: ["view.c"] } } },
      config: { picture: { type: "enum", label: "Picture", default: "one", options: ["one", "two"], live: true } },
    }),
    files: await Promise.all(native.map(([path, label, mode]) => entry(path, path, label, mode))),
    panel: { entry: "index.html", files: [{ path: "index.html", size, sha256 }] },
  }, new Map(native.map(([path]) => [path, enc(path)])), new Map([["index.html", enc(html)]])));
}

async function installed(): Promise<{ platform: Bundle; mod: LocalModRelease; flat: FlatPlan; files: Map<string, Uint8Array>; dev: Device }> {
  const platform = await platformBundle(), mod = await localMod();
  const bundle = await composeLocalMods(platform, [mod]);
  const flat = await makeFlatPlan(await makePlan(bundle, { mods: ["alpha"], bootStart: false }, fw.version, fw.platform), fw);
  const files = new Map(flat.files.map((f) => [f.dest, f.data]));
  const dev: Device = {
    label: "fake-n3", firmware: fw,
    async sh(cmd) {
      const head = /^head -c (\d+) '([^']+)'$/.exec(cmd);
      const data = head && files.get(head[2]);
      return data ? { out: new TextDecoder().decode(data.subarray(0, Number(head[1]))), code: 0 } : { out: "", code: 1 };
    },
    async push() {},
    async pull(path) { const d = files.get(path); if (!d) throw new Error(`no ${path}`); return d; },
  };
  return { platform, mod, flat, files, dev };
}

test("the installed mods, a panel and a whole local mod are read back from the flat layout", async () => {
  const { mod, files, dev } = await installed();
  const snapshot = await readInstalledMods(dev);
  assert.ok(snapshot);
  assert.equal(snapshot.dir, "/data/tinkerglass/current");
  assert.deepEqual(snapshot.mods.map((m) => [m.id, m.version, m.local?.sha256]), [["alpha", "1.0.0", mod.sha256]]);
  assert.equal(installedPath(snapshot, "mods/alpha/alpha.so"), "/vendor/tg_alpha.so");
  assert.equal(installedPath(snapshot, "mods/alpha/bin/view"), "/vendor/tg_alpha_view");
  assert.equal(installedPath(snapshot, "mods/alpha/assets/a.jpg"), "/data/tinkerglass/current/mods/alpha/assets/a.jpg");

  const read = async (path: string) => files.get(path) ?? null;
  const panel = await readInstalledPanel(snapshot, snapshot.mods[0], read);
  assert.match(new TextDecoder().decode(panel.files.get(panel.entry)), /<title>alpha/);
  assert.equal((await readInstalledLocalMod(snapshot, snapshot.mods[0], read)).sha256, mod.sha256);
});

test("an update on the flat layout keeps the installed mods, and a removal is announced", async () => {
  const { platform, files, dev } = await installed();
  const snapshot = (await readInstalledMods(dev))!;
  const unexpected = async () => { throw new Error("unexpected download"); };
  const plan = (remove: string[]) => planMarketplace(platform, snapshot, [], remove, fw.version, unexpected, unexpected, [],
    (mod) => readInstalledLocalMod(snapshot, mod, async (path) => files.get(path) ?? null), fw.platform);
  assert.deepEqual((await plan([])).changes.map((c) => [c.id, c.action]), [["alpha", "keep"]]);
  assert.deepEqual((await plan(["alpha"])).changes.map((c) => [c.id, c.action]), [["alpha", "remove"]]);
});

test("a flat index that does not match the files is refused", async () => {
  const path = "/data/tinkerglass/current/flat.index";
  const edit = async (from: RegExp, to: string) => {
    const { files, dev } = await installed();
    const text = new TextDecoder().decode(files.get(path));
    assert.match(text, from);
    files.set(path, enc(text.replace(from, to)));
    return readInstalledMods(dev);
  };
  await assert.rejects(edit(/\/vendor\/tg_alpha\.so 0644/, "/system/tg_alpha.so 0644"), /invalid installed index file/);
  await assert.rejects(edit(/current\/mods\/alpha\/assets\/a\.jpg/, "current/../a.jpg"), /invalid installed index file/);
  await assert.rejects(edit(/^file vendor \/vendor\/tg_alpha_view .*\n/m, ""), /metadata mismatch for mods\/alpha\/bin\/view/);
  assert.equal(await readInstalledMods({ ...(await installed()).dev, pull: async () => { throw new Error("none"); } }), null);
});

linuxC.test("settings go through the flat layout's own tgd and schema", async () => {
  const root = tmpDir("flat-config-");
  try {
    const built = join(root, "built"), vendor = join(root, "tg_tgd"), { flat, dev } = await installed();
    buildHostTgd(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), built);
    copyFileSync(built, vendor);
    chmodSync(vendor, 0o644);   // as on the N3: readable for the ADB shell, not executable
    for (const f of flat.data) {
      mkdirSync(dirname(join(root, f.dest)), { recursive: true });
      writeFileSync(join(root, f.dest), f.data);
    }
    execFileSync("mkdir", ["-p", join(root, device.paths.config), join(root, device.paths.log), join(root, device.paths.run)]);
    dev.sh = async (cmd) => {
      const copy = "/data/tinkerglass/current/tgd", local = cmd.replaceAll("/vendor/tg_tgd", vendor).replaceAll(copy, join(root, copy));
      const r = spawnSync("sh", ["-c", local], { env: { ...process.env, TG_ROOT: root }, encoding: "utf8" });
      return { out: r.stdout, code: r.status ?? 1 };
    };
    const { getConfig, setConfig } = backendOf(fw);
    assert.deepEqual(await getConfig(dev, "alpha"), { picture: "one" });
    assert.deepEqual(await setConfig(dev, "alpha", { picture: "two" }), { config: { picture: "two" }, reload: false });
    assert.deepEqual(await getConfig(dev, "alpha"), { picture: "two" });
    await assert.rejects(setConfig(dev, "alpha", { colour: "red" }), /no setting/);
    // an update brings another tgd: the copy follows
    writeFileSync(vendor, "#!/bin/sh\necho '{\"ok\":true,\"config\":{\"picture\":\"new\"}}'\n");
    assert.deepEqual(await getConfig(dev, "alpha"), { picture: "new" });
    assert.equal(existsSync(join(root, "data/tinkerglass/current/tgd")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
