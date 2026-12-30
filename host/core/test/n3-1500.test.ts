// The Goggles N3 on 01.00.1500 from the host's side, with the real N3 tgd and the host's own
// server: the versioned layout, the unit's patched policy installed as a file, and boot start.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHostLink, buildHostTgd, fakeEnv, makeFakeRoot } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { killAll, tmpDir } from "../../leftovers.ts";
import { linuxC } from "../../testing.ts";
import { serverOf, connectAdb } from "../src/adblink.ts";
import { backendOf } from "../src/backend.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { LinkGoggles } from "../src/goggles.ts";
import { Role } from "../src/link.ts";
import { flatInstallWarning } from "../src/mod/installed.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { patchPolicyPermissive } from "../src/policydb.ts";
import { connected } from "../src/selinux.ts";
import { FakeGoggles } from "./fake.ts";
import { syntheticPolicy } from "./policy.fixture.ts";

const { test, before, after } = linuxC;
const TMP = tmpDir("n3-1500-"), TGD = join(TMP, "tgd"), LINK = join(TMP, "link");
const FWS = firmwareInfo("01.00.1500", "zv300"), N3 = backendOf(FWS);
const roots: string[] = [], fakes: FakeGoggles[] = [];

before(() => {
  const repo = resolve(fileURLToPath(import.meta.url), "../../../..");
  buildHostTgd(repo, TGD, "zv300");
  buildHostLink(repo, LINK, "zv300");
});
after(async () => {
  await killAll(fakes.flatMap((f) => f.servers));
  for (const r of roots) rmSync(r, { recursive: true, force: true });
  rmSync(TMP, { recursive: true, force: true });
});

async function bundle(version: string) {
  const files = new Map<string, Uint8Array>(), txt = (s: string) => new TextEncoder().encode(`${s} ${version}`);
  const entry = async (path: string, data: Uint8Array, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, data);
    return { path, sha256: await sha256Hex(data), size: data.length, mode, label } satisfies FileEntry;
  };
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: { files: [await entry("bin/tgd", new Uint8Array(readFileSync(TGD)), "exec", "0755"), await entry("lib/loader.so", txt("loader"), "lib"),
      await entry("boot.rc", txt("rc"), "file")] },
    mods: [{
      manifest: validateManifest({ schema: 2, id: "core.link", name: "Link", version, summary: "s", build: { bins: { tinkerglass_link: { src: ["link.c"] } } } }),
      files: [await entry(device.files.link, new Uint8Array(readFileSync(LINK)), "exec", "0755")],
    }, {
      manifest: validateManifest({ schema: 2, id: "demo", name: "Demo", version, summary: "s", default: true, build: { preload: { src: ["d.c"] } } }),
      files: [await entry("mods/demo/demo.so", txt("demo"), "lib")],
    }],
  };
  return readBundle(writeBundle(meta, files), "official");
}

function rootWith(permissive: boolean): string {
  const root = mkdtempSync(join(TMP, "root-"));
  roots.push(root);
  makeFakeRoot(root);
  writeFileSync(join(root, "stock_age"), "60000\n");
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "vendor/etc/selinux"), { recursive: true });
  writeFileSync(join(root, "vendor/etc/selinux/precompiled_sepolicy"), syntheticPolicy());
  writeFileSync(join(root, "sys/fs/selinux/enforce"), permissive ? "0" : "1");
  if (permissive) {
    writeFileSync(join(root, "bin/getenforce"), "#!/bin/sh\necho Permissive\n", { mode: 0o755 });
  } else {
    writeFileSync(join(root, "bin/getenforce"), "#!/bin/sh\nv=$(cat \"$TG_ROOT/sys/fs/selinux/enforce\" 2>/dev/null)\nif [ \"$v\" = 0 ]; then echo Permissive; else echo 'sh: getenforce: Permission denied' >&2; exit 1; fi\n", { mode: 0o755 });
    writeFileSync(join(root, "bin/setenforce"), "#!/bin/sh\n[ \"$1\" = 0 ] && echo 0 > \"$TG_ROOT/sys/fs/selinux/enforce\"\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(root, "bin/setprop"), "#!/bin/sh\nif [ \"$1\" = debug.tg.sepolicy ] && [ \"$2\" = 1 ] && [ -f \"$TG_ROOT/data/tinkerglass/tmp/selinux/permissive.rc\" ]; then echo 0 > \"$TG_ROOT/sys/fs/selinux/enforce\"; fi\nexit 0\n", { mode: 0o755 });
  }
  return root;
}

async function goggles(permissive = true, incremental = "41539", build = "10.00.69.07") {
  const root = rootWith(permissive);
  const dev = new FakeGoggles(root);
  dev.props = {
    "ro.product.device": "e3t_zv300", "ro.product.name": "e3t_zv300",
    "ro.dji.build.version": build, "ro.build.version.incremental": incremental,
  };
  fakes.push(dev);
  await connected(dev);
  const b = await bundle("0.1.0");
  const s = serverOf(b);
  const g = new LinkGoggles(await connectAdb(dev, s, Role.CLI, "test", () => {}), "adb");
  const logs: string[] = [], o = { log: (line: string) => { logs.push(line); } };
  return { dev, g, b, logs, o, root,
    install: (opts: { bootStart?: boolean; version?: string } = {}) => backendOf(dev.firmware!).install(g, b, { mods: ["demo"], bootStart: opts.bootStart ?? false },
      { ...o, firmware: dev.firmware!, healthTimeoutMs: 15000 }),
    read: (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : "",
  };
}

test("install on 01.00.1500 carries the unit's patched policy as a versioned file and arms boot start", async () => {
  const { g, dev, o, root, install, read } = await goggles();
  assert.deepEqual([dev.firmware?.version, !!dev.firmware?.policy], ["01.00.1500", true]);
  const res = await install({ bootStart: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.status?.version, "0.1.0");
  const patched = patchPolicyPermissive(syntheticPolicy());
  assert.deepEqual(new Uint8Array(readFileSync(join(root, "vendor/tinkerglass/current/sepolicy"))), patched);
  assert.match(read("cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD"), /setprop ctl\.loadrc \/data\/tinkerglass\/state\/policy\.rc;/);
  assert.match(read("data/tinkerglass/state/policy.rc"), /copy \/vendor\/tinkerglass\/current\/sepolicy \/sys\/fs\/selinux\/load/);
  assert.equal(res.status?.armed, true);
  assert.equal(res.status?.boot_trigger, true);

  const off = await N3.setBootMode(g, "off", o);
  assert.match(off, /off/);
  assert.equal(existsSync(join(root, "data/tinkerglass/state/policy.rc")), false);
  assert.equal(existsSync(join(root, "cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD")), false);
  await N3.setBootMode(g, "on", o);
  assert.equal(existsSync(join(root, "data/tinkerglass/state/policy.rc")), true);

  await g.link.stop();
  const gone = await N3.uninstall(g, false, o);
  assert.equal(gone.left, 0);
  assert.equal(await g.status(), null);
});

test("install on 01.00.0900 uses the same versioned layout and policy file", async () => {
  const { g, dev, o, root, install, read } = await goggles(true, "29024", "10.00.59.41");
  assert.deepEqual([dev.firmware?.version, dev.firmware?.policy?.file], ["01.00.0900", "sepolicy"]);
  const res = await install({ bootStart: true });
  assert.equal(res.ok, true, res.error);
  const patched = patchPolicyPermissive(syntheticPolicy());
  assert.deepEqual(new Uint8Array(readFileSync(join(root, "vendor/tinkerglass/current/sepolicy"))), patched);
  assert.match(read("data/tinkerglass/state/policy.rc"), /copy \/vendor\/tinkerglass\/current\/sepolicy \/sys\/fs\/selinux\/load/);
  await g.link.stop();
  await N3.uninstall(g, false, o);
});

test("the review of an install over a flat one names what it does not keep", async () => {
  const { g, root, install } = await goggles(true, "29024", "10.00.59.41");
  assert.equal(await flatInstallWarning(g, "zv300", []), null, "nothing installed");
  mkdirSync(join(root, "data/tinkerglass/current"), { recursive: true });
  writeFileSync(join(root, "data/tinkerglass/current/flat.index"),
    "tinkerglass-flat 1\nversion 0.1.0\nmod core.display 1.2.0 core\nmod demo 1.0.0 mod\nmod analog 0.7.0 mod\n");
  const said = await flatInstallWarning(g, "zv300", ["core.display", "demo"]);
  assert.match(said!, /settings are kept, start at power-on is turned off, and these mods are removed until you add them again: analog$/);
  assert.match((await flatInstallWarning(g, "zv300", ["demo", "analog"]))!, /is turned off$/);
  assert.equal(await flatInstallWarning(g, "zv902", []), null, "the Goggles 3 never had that layout");
  assert.equal((await install()).ok, true);
  assert.equal(await flatInstallWarning(g, "zv300", []), null, "gone with the install");
  await g.link.stop();
});

test("uninstall over a flat install alone fails and says so; an install over it cleans up", async () => {
  const { g, o, root, install, read } = await goggles(true, "29024", "10.00.59.41");
  mkdirSync(join(root, "data/tinkerglass/current"), { recursive: true });
  writeFileSync(join(root, "vendor/tg_boot.rc"), "old flat rc");
  await assert.rejects(N3.uninstall(g, false, o), /older tinkerglass install .* nothing was removed: install this version over it/);
  assert.equal(read("vendor/tg_boot.rc"), "old flat rc");
  const res = await install();
  assert.equal(res.ok, true, res.error);
  assert.equal(existsSync(join(root, "vendor/tg_boot.rc")), false);
  await g.link.stop();
  assert.equal((await N3.uninstall(g, false, o)).left, 0);
  // nothing at all left: that is the plain "nothing installed"
  assert.equal((await N3.uninstall(g, false, o)).left, null);
});

for (const [version, build, incremental] of [["01.00.0900", "10.00.59.41", "29024"], ["01.00.1500", "10.00.69.07", "41539"]])
test(`connecting over ADB makes an enforcing N3 on ${version} permissive before the server runs`, async () => {
  const root = rootWith(false);
  const dev = new FakeGoggles(root);
  dev.props = {
    "ro.product.device": "e3t_zv300", "ro.product.name": "e3t_zv300",
    "ro.dji.build.version": build, "ro.build.version.incremental": incremental,
  };
  fakes.push(dev);
  await connected(dev);
  assert.equal(dev.firmware?.version, version);
  const logs: string[] = [];
  const g = await connectAdb(dev, serverOf(await bundle("0.1.0")), Role.CLI, "test", (s) => logs.push(s));
  assert.ok(logs.some((line) => /loading the patched policy/.test(line)), logs.join("\n"));
  assert.equal(readFileSync(join(root, "sys/fs/selinux/enforce"), "utf8").trim(), "0");
  await g.close();
});
