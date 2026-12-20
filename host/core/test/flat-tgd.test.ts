// The Goggles N3 from the host's side, with the real tgd: install, start, settings, start at
// power-on, a version that does not start, uninstall. The install's own steps: flatinstall.test.ts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostTgd, fakeEnv, makeFakeRoot } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { tmpDir } from "../../leftovers.ts";
import { linuxC } from "../../testing.ts";
import { backendOf } from "../src/backend.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { sessionView, watchTiming } from "../src/session.ts";
import { FakeFlatGoggles } from "./fake.ts";

const { test, before, after } = linuxC;
const TMP = tmpDir("flat-tgd-"), TGD = join(TMP, "tgd"), roots: string[] = [];
before(() => buildHostTgd(resolve(fileURLToPath(import.meta.url), "../../../.."), TGD, "zv300"));
after(() => {
  for (const r of roots) spawnSync(TGD, ["stop"], { env: fakeEnv(r) });
  rmSync(TMP, { recursive: true, force: true });
});
watchTiming.pollMs = 100;

const N3 = backendOf(firmwareInfo("01.00.0900", "zv300"));

async function bundle(version: string) {
  const files = new Map<string, Uint8Array>(), txt = (s: string) => new TextEncoder().encode(`${s} ${version}`);
  const entry = async (path: string, data: Uint8Array, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, data);
    return { path, sha256: await sha256Hex(data), size: data.length, mode, label } satisfies FileEntry;
  };
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: { files: [await entry("bin/tgd", new Uint8Array(readFileSync(TGD)), "exec", "0755"), await entry("lib/loader.so", txt("loader"), "lib"),
      await entry("lib/bootstrap.so", txt("bootstrap"), "lib"), await entry("boot.rc", txt("rc"), "file")] },
    mods: [{
      manifest: validateManifest({ schema: 2, id: "demo", name: "Demo", version, summary: "s", default: true, build: { preload: { src: ["d.c"] } },
        config: { colour: { type: "enum", label: "Colour", default: "teal", options: ["teal", "amber"], live: true } } }),
      files: [await entry("mods/demo/demo.so", txt("demo"), "lib")],
    }],
  };
  return readBundle(writeBundle(meta, files), "official");
}

function goggles() {
  const root = mkdtempSync(join(TMP, "n3-"));
  makeFakeRoot(root);
  roots.push(root);
  const dev = new FakeFlatGoggles(root), logs: string[] = [], o = { log: (s: string) => { logs.push(s); }, service: dev.service };
  const read = (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : "";
  return { dev, o, logs, root, read,
    install: async (version: string, bootStart = false) => N3.install(dev, await bundle(version), { mods: ["demo"], bootStart }, { ...o, firmware: dev.firmware, target: "vendor", healthTimeoutMs: 15000 }) };
}

test("install, settings, reload, start, stop and uninstall", async () => {
  const { dev, o, root, read, install } = goggles();
  assert.equal(await N3.status(dev), null);
  const res = await install("0.1.0");
  assert.equal(res.ok, true, res.error);
  assert.deepEqual([res.status?.version, res.status?.tree, res.status?.armed, res.status?.vendor_ro], ["0.1.0", null, false, true]);
  assert.deepEqual((await N3.installedMods(dev))?.mods.map((m) => m.id), ["demo"]);

  assert.deepEqual(await N3.getConfig(dev, "demo"), { colour: "teal" });
  assert.deepEqual(await N3.setConfig(dev, "demo", { colour: "amber" }), { config: { colour: "amber" }, reload: false });
  await assert.rejects(N3.setConfig(dev, "demo", { size: "1" }), /no setting/);

  const ui = sessionView(res.status).ui, served = dev.served.length;
  const reloaded = await N3.reload(dev, o);
  assert.equal(reloaded.ok, true);
  assert.notEqual(sessionView(reloaded.status).ui, ui);
  assert.equal(dev.served.length, served, "a reload needs no service channel");
  assert.equal((await N3.start(dev, o)).ok, true);
  assert.match(await N3.log(dev), /install v0\.1\.0-[0-9a-f]{8} \(demo\) by host/);

  assert.equal((await N3.stop(dev, o.log)).ok, true);
  assert.deepEqual([(await N3.status(dev))?.session.running, (await N3.status(dev))?.stock_ui], [false, "running"]);
  await N3.uninstall(dev, false, o);
  assert.equal(await N3.status(dev), null);
  assert.deepEqual(readdirSync(join(root, "vendor")), ["etc"]);
  assert.deepEqual(readdirSync(join(root, "data/tinkerglass")).sort(), ["config", "data", "log"]);
  assert.match(read("data/tinkerglass/config/demo.conf"), /colour=amber/);
});

test("start at power-on and the kill switch", async () => {
  const { dev, o, install, read } = goggles();
  assert.equal((await install("0.1.0", true)).ok, true);
  const state = async () => { const s = await N3.status(dev); return [s?.armed, s?.disabled, s?.boot_trigger, s?.session.running]; };
  assert.deepEqual(await state(), [true, false, true, true]);
  assert.match(read("cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD"), /ctl\.loadrc \/vendor\/tg_boot\.rc; .*: upgrade_test$/);
  await N3.killSwitch!.setBootMode(dev, "never", o);
  assert.deepEqual(await state(), [true, true, true, false]);
  await assert.rejects(N3.start(dev, o), /the kill switch is on/);
  await assert.rejects(install("0.2.0"), /the kill switch is on/);
  await N3.killSwitch!.setBootMode(dev, "off", o);
  assert.deepEqual(await state(), [false, false, false, false]);
  await N3.killSwitch!.setBootMode(dev, "on", o);
  assert.deepEqual(await state(), [true, false, true, false]);
  await N3.setBootStart(dev, false, o);
  assert.deepEqual(await state(), [false, false, false, false]);
  await assert.rejects(N3.setBootStart(dev, true, { log: o.log }), /needs the goggles' dji_services channel/);
});

test("a version that never becomes healthy gives way to the one before", async () => {
  const { dev, root, install } = goggles();
  assert.equal((await install("0.1.0")).ok, true);
  // this UI crashes with the new version's library only
  const ui = join(root, "system/bin/dji_glasses"), good = readFileSync(ui, "utf8");
  writeFileSync(ui, good.replace('R="$TG_ROOT"\n', () => 'R="$TG_ROOT"\nif grep -q 0.2.0 "$R/vendor/tg_demo.so"; then echo "init $R/vendor/tg_demo.so" > "$R/data/tinkerglass/run/breadcrumb"; kill -SEGV $$; fi\n'));
  const res = await install("0.2.0", true);
  assert.deepEqual([res.ok, res.rolledBack, res.suspect, res.rollbackError], [false, true, "demo", undefined]);
  assert.deepEqual([res.status?.version, res.status?.session.running, res.status?.armed], ["0.1.0", true, false]);
});

test("a test build with the shell launcher: its mods are read, an install ends it and forgets its state", async () => {
  const { dev, root, install, logs } = goggles(), old = join(root, "data/local/tmp/tg");
  mkdirSync(join(old, "launch.lock"), { recursive: true });
  writeFileSync(join(old, "BOOT"), "");
  mkdirSync(join(root, "data/tinkerglass/current"), { recursive: true });
  writeFileSync(join(root, "data/tinkerglass/current/flat.index"), "tinkerglass-flat 1\nversion 0.0.9\nid 12345678\nmod core.menu 1.0.0 core\nmod demo 1.0.0 mod\n");
  const before = await N3.status(dev);
  assert.deepEqual([before?.version, before?.armed, before?.mods?.map((m) => m.id)], ["0.0.9", true, ["core.menu", "demo"]]);
  writeFileSync(join(root, "bin/sleep"), `#!/bin/sh\n[ ! -e ${old}/stop ] || rm -rf ${old}/launch.lock\nexec /bin/sleep 0.05\n`, { mode: 0o755 });
  assert.equal((await install("0.1.0")).ok, true);
  assert.ok(logs.includes("ending the launcher of an older test build…"));
  assert.equal(existsSync(old), false);
});
