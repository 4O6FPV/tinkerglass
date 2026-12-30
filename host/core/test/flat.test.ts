// Flat /vendor plan (enforcing N3 backend) tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serverOf } from "../src/adblink.ts";
import { backendOf } from "../src/backend.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { makeFlatPlan, parseFlatIndex } from "../src/flat.ts";
import { validateManifest, type Manifest } from "../src/mod/manifest.ts";
import { makePlan } from "../src/plan.ts";

const enc = (s: string) => new TextEncoder().encode(s);

async function fixture(extra: { path: string; data: string; label: FileEntry["label"]; mode?: FileEntry["mode"] }[] = []) {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, enc(data));
    return { path, sha256: await sha256Hex(enc(data)), size: enc(data).length, mode, label } satisfies FileEntry;
  };
  const core = (id: string): Manifest => validateManifest({
    schema: 2, id, name: id, version: "1.0.0", summary: "core", build: { preload: { src: ["x.c"] } },
  });
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version: "0.1.0", sdk: device.sdk,
    runtime: {
      files: [
        await entry("bin/tgd", "tgd", "exec", "0755"),
        await entry("lib/loader.so", "loader", "lib"),
        await entry("lib/bootstrap.so", "bso", "lib"),
        await entry("boot.rc", "boot rc", "file"),
        ...(await Promise.all(extra.map((e) => entry(e.path, e.data, e.label, e.mode)))),
      ],
    },
    mods: [
      { manifest: core("core.menu"), files: [await entry("core/menu.so", "menu", "lib")] },
      { manifest: core("core.display"), files: [await entry("core/display.so", "display", "lib")] },
      {
        manifest: validateManifest({
          schema: 2, id: "analog", name: "Analog", version: "0.6.0", summary: "s", default: true,
          requires: ["core.display"], build: { preload: { src: ["hook.c"] } },
          config: { bandwidth: { type: "bool", label: "bw", default: true } },
        }),
        files: [await entry("mods/analog/analog.so", "analog", "lib"), await entry("mods/analog/assets/icon.rgba", "icon", "file")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "local");
}

test("flat plan maps preload libraries to /vendor and the rest to /data", async () => {
  const bundle = await fixture();
  const plan = await makePlan(bundle, { mods: ["analog"], bootStart: false }, "01.00.0900", "zv300");
  const fw = firmwareInfo("01.00.0900", "zv300");
  assert.equal(fw.installLayout, "vendor_flat");
  assert.ok(fw.flat);
  const flat = await makeFlatPlan(plan, fw);
  const vendorDest = flat.vendor.map((f) => f.dest).sort();
  // executables as well as libraries: dji_services may only execute vendor_file files on N3
  assert.deepEqual(vendorDest, ["/vendor/tg_analog.so", "/vendor/tg_boot.rc", "/vendor/tg_bootstrap.so",
    "/vendor/tg_core_display.so", "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd"]);
  for (const f of flat.vendor) assert.equal(f.dest.split("/").length, 3, `${f.dest} must be a flat /vendor file`);
  assert.equal(new Set(vendorDest).size, vendorDest.length);
  const dataDest = flat.data.map((f) => f.dest);
  assert.ok(dataDest.includes("/data/tinkerglass/current/mods/analog/assets/icon.rgba"));
  assert.ok(dataDest.includes("/data/tinkerglass/current/flat.index"));
  assert.ok(flat.index.includes("layout vendor_flat"));
  assert.ok(flat.index.includes("preload /vendor/tg_loader.so lib/loader.so"));
  assert.ok(flat.index.includes("preload /vendor/tg_analog.so mods/analog/analog.so"));
  assert.equal(flat.dir, "/data/tinkerglass/current");
  assert.ok(flat.index.includes(`sdk ${device.sdk}\n`));
  // the ADB shell may not execute /vendor/tg_tgd
  assert.equal(flat.data.find((f) => f.dest === "/data/tinkerglass/current/bin/tgd")?.mode, "0755");
  assert.equal(flat.files.length, plan.files.length + 2); // + that copy and flat.index
});

test("permanent size estimates follow the selected backend and include each index once", async () => {
  const bundle = await fixture();
  for (const [platform, version] of [["zv902", "01.00.1600"], ["zv300", "01.00.0900"]]) {
    const fw = firmwareInfo(version, platform);
    const sizes = [];
    for (const mods of [[], ["analog"]]) {
      const plan = await makePlan(bundle, { mods, bootStart: false }, version, platform);
      const bytes = await backendOf(fw).installBytes(plan, fw);
      if (platform === "zv300") {
        const flat = await makeFlatPlan(plan, fw);
        for (const key of ["vendor", "data"] as const) {
          const files = flat.files.filter((file) => file.dest.startsWith("/" + key + "/"));
          assert.ok(files.length > 0);
          assert.equal(bytes[key], files.reduce((total, file) => total + file.data.length, 0));
        }
      } else {
        assert.equal(bytes.vendor, plan.files.reduce((total, f) => total + f.data.length, enc(plan.index).length));
        assert.equal(bytes.data, 0);
      }
      sizes.push(bytes.vendor + bytes.data);
    }
    assert.ok(sizes[1] > sizes[0]);
  }
});

test("the flat layout takes the bundle's flat variants; policy is a versioned file only", async () => {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: string, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, enc(data));
    return { path, sha256: await sha256Hex(enc(data)), size: enc(data).length, mode, label } satisfies FileEntry;
  };
  const core = (id: string): Manifest => validateManifest({ schema: 2, id, name: id, version: "1.0.0", summary: "core", build: { preload: { src: ["x.c"] } } });
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version: "0.5.0", sdk: device.sdk,
    runtime: { files: [await entry("bin/tgd", "normal tgd", "exec", "0755"), await entry("lib/loader.so", "loader", "lib"),
      await entry("boot.rc", "normal rc", "file")] },
    flat: { files: [await entry("flat/bin/tgd", "flat tgd", "exec", "0755"), await entry("flat/boot.rc", "flat rc", "file"),
      await entry("flat/lib/bootstrap.so", "bootstrap", "lib"), await entry("flat/core/bin/tinkerglass_link", "flat link", "exec", "0755"),
      await entry("flat/mods/other/other.so", "other", "lib")] },
    mods: [{
      manifest: core("core.link"),
      files: [await entry("core/bin/tinkerglass_link", "normal link", "exec", "0755")],
    }, {
      manifest: core("demo"),
      files: [await entry("mods/demo/demo.so", "demo", "lib")],
    }, {
      manifest: core("other"),
      files: [await entry("mods/other/other.so", "other", "lib")],
    }],
  };
  const bundle = await readBundle(writeBundle(meta, files), "local");
  const data = (plan: Awaited<ReturnType<typeof makePlan>>, path: string) => {
    const f = plan.files.find((x) => x.path === path);
    return f ? new TextDecoder().decode(f.data) : undefined;
  };
  const flat = await makePlan(bundle, { mods: ["demo"], bootStart: false }, "01.00.0900", "zv300");
  assert.deepEqual([data(flat, "bin/tgd"), data(flat, "boot.rc"), data(flat, "lib/bootstrap.so"), data(flat, "core/bin/tinkerglass_link")],
    ["flat tgd", "flat rc", "bootstrap", "flat link"]);
  assert.equal(data(flat, "mods/demo/demo.so"), "demo");
  assert.equal(data(flat, "mods/other/other.so"), undefined, "an unselected mod's flat file is not added");
  const versioned = await makePlan(bundle, { mods: ["demo"], bootStart: false }, "01.00.1500", "zv300");
  assert.deepEqual([data(versioned, "bin/tgd"), data(versioned, "boot.rc"), data(versioned, "core/bin/tinkerglass_link")],
    ["normal tgd", "normal rc", "normal link"]);
  assert.equal(data(versioned, "lib/bootstrap.so"), undefined, "the flat boot starter is not in a versioned install");

  assert.equal(data(await makePlan(bundle, { mods: [], bootStart: false }, "01.00.1500", "zv300", enc("patched")), "sepolicy"), "patched");
  assert.equal(data(await makePlan(bundle, { mods: [], bootStart: false }, "01.00.0900", "zv300", enc("patched")), "sepolicy"), undefined);
  assert.equal(data(await makePlan(bundle, { mods: [], bootStart: false }, "01.00.1600", "zv902", enc("patched")), "sepolicy"), undefined);

  const n3 = firmwareInfo("01.00.0900", "zv300"), n3New = firmwareInfo("01.00.1500", "zv300");
  assert.equal(serverOf(bundle, n3).sha256, meta.flat!.files.find((f) => f.path === "flat/core/bin/tinkerglass_link")!.sha256);
  assert.equal(serverOf(bundle, n3New).sha256, meta.mods[0].files[0].sha256);
});

test("a bundle built before the two layouts is refused on N3 01.00.1500 and unknown N3 firmware", async () => {
  const old = await fixture();
  for (const firmware of ["01.00.1500", null, "01.00.1300"])
    await assert.rejects(() => makePlan(old, { mods: [], bootStart: false }, firmware, "zv300"),
      new RegExp(`tinkerglass 0\\.1\\.0 does not support firmware ${firmware === null ? "of an unknown version" : firmware}`));
  assert.ok(await makePlan(old, { mods: [], bootStart: false }, "01.00.0900", "zv300"));
  assert.ok(await makePlan(old, { mods: [], bootStart: false }, "01.00.1600", "zv902"));
});

test("flat plan refuses a versioned-only firmware", async () => {
  const bundle = await fixture();
  const plan = await makePlan(bundle, { mods: ["analog"], bootStart: false }, "01.00.1600", "zv902");
  await assert.rejects(() => makeFlatPlan(plan, firmwareInfo("01.00.1600", "zv902")), /does not use the flat \/vendor layout/);
});

test("flat plan maps the boot starter and rc to /vendor", async () => {
  const bundle = await fixture();
  const plan = await makePlan(bundle, { mods: [], bootStart: false }, "01.00.0900", "zv300");
  const flat = await makeFlatPlan(plan, firmwareInfo("01.00.0900", "zv300"));
  const vendorDest = flat.vendor.map((f) => f.dest).sort();
  assert.deepEqual(vendorDest, ["/vendor/tg_boot.rc", "/vendor/tg_bootstrap.so",
    "/vendor/tg_core_display.so", "/vendor/tg_core_menu.so", "/vendor/tg_loader.so", "/vendor/tg_tgd"]);
  assert.equal(flat.vendor.find((f) => f.dest === "/vendor/tg_boot.rc")!.mode, "0644");
  assert.ok(flat.index.includes("file vendor /vendor/tg_boot.rc 0644"));
  assert.ok(flat.index.includes("boot_rc /vendor/tg_boot.rc"));
});

test("bundle ingress rejects a mode outside the file allowlist", async () => {
  await assert.rejects(fixture([{ path: "extra", data: "x", label: "file", mode: "0777" as FileEntry["mode"] }]), /invalid file mode/);
});

const INDEX = `tinkerglass-flat 1
version 0.5.0-dev-abc
id deadbeef
sdk 1.0.0
layout vendor_flat
data /data/tinkerglass/current
boot_so /vendor/tg_bootstrap.so
boot_rc /vendor/tg_boot.rc
file data /data/tinkerglass/current/menu 0644 aaa 10
file vendor /vendor/tg_loader.so 0644 bbb 100
file vendor /vendor/tg_analog.so 0644 ccc 200
preload /vendor/tg_loader.so lib/loader.so
preload /vendor/tg_analog.so mods/analog/analog.so
mod core.menu 1.0.0 core
mod analog 0.6.0 mod
`;

test("parseFlatIndex reads version, id, mods and preloads", () => {
  const info = parseFlatIndex(INDEX);
  assert.ok(info);
  assert.equal(info!.version, "0.5.0-dev-abc");
  assert.equal(info!.id, "deadbeef");
  assert.deepEqual(info!.mods, [{ id: "core.menu", version: "1.0.0", kind: "core" }, { id: "analog", version: "0.6.0", kind: "mod" }]);
  assert.deepEqual(info!.vendor, ["/vendor/tg_loader.so", "/vendor/tg_analog.so"]);
  assert.deepEqual(info!.preload, ["/vendor/tg_loader.so", "/vendor/tg_analog.so"]);
  assert.equal(parseFlatIndex("not an index"), null);
});
