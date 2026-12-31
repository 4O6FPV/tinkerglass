import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device } from "../src/contract.ts";
import { resolveSelection } from "../src/plan.ts";
import { validateManifest } from "../src/mod/manifest.ts";

const enc = (s: string) => new TextEncoder().encode(s);

async function bundle() {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string): Promise<FileEntry> => {
    files.set(path, enc(path));
    return { path, sha256: await sha256Hex(enc(path)), size: enc(path).length, mode: "0644", label: "lib" };
  };
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version: "0.1.0", sdk: device.sdk,
    runtime: { files: [await entry("lib/loader.so")] },
    mods: [
      {
        manifest: validateManifest({ schema: 2, id: "core.menu", name: "Menu", version: "1.0.0", summary: "s", build: { preload: { src: ["m.c"] } } }),
        files: [await entry("core/menu.so")],
      },
      {
        manifest: validateManifest({
          schema: 3, sdk: "^1.1.0", id: "core.radio", name: "Radio", version: "1.0.0", summary: "s", platforms: { zv902: "1.0.1600" },
          build: { preload: { src: ["r.c"] } },
        }),
        files: [await entry("core/radio.so")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "local");
}

const ids = (r: ReturnType<typeof resolveSelection>) => r.mods.map((m) => m.manifest.id).sort();

test("a core module for some platforms is left out on the others, never an error", async () => {
  const b = await bundle();
  assert.deepEqual(ids(resolveSelection(b, [], "01.00.1600", "zv902")), ["core.menu", "core.radio"]);
  assert.deepEqual(ids(resolveSelection(b, [], "01.00.0900", "zv300")), ["core.menu"]);
  assert.deepEqual(ids(resolveSelection(b, [], null, "zv300")), ["core.menu"]);
});

test("a core module whose firmware range excludes the goggles' firmware is left out with a warning", async () => {
  const b = await bundle();
  const r = resolveSelection(b, [], "01.00.1700", "zv902");
  assert.deepEqual(ids(r), ["core.menu"]);
  assert.match(r.warnings.join("\n"), /Radio is left out: it supports zv902 firmware 1\.0\.1600, not 01\.00\.1700/);
});

// what released mods ask of the Network mod (their mod.json, 2026-12-31): none of them may need a new release
const RELEASED: Record<string, string> = {
  "Screen Cast 0.8.0, Overlap 0.4.1, Airdrop 1.0.0, FTP 0.2.1, Pilot Assist 0.4.2, Radio Screen": ">=0.3.0 <1.0.0",
  "VPN 0.1.1, Jellyfin 0.1.0, Screen Cast 0.6.0": "^0.3.0",
  "VR 0.4.3": ">=0.5.0 <1.0.0",
};

async function withNeed(range: string, provides?: Record<string, string>) {
  const b = await bundle();
  const radio = b.meta.mods[1].manifest;
  b.meta.mods[1] = { ...b.meta.mods[1], manifest: validateManifest({ ...radio, conflicts: { network: "*" }, ...(provides ? { provides } : {}) }) };
  const consumer = { schema: 3, sdk: "^1.1.0", name: "C", version: "1.0.0", summary: "s", platforms: { zv902: "1.0.1600" }, build: { preload: { src: ["c.c"] } } };
  b.meta.mods.push({ manifest: validateManifest({ ...consumer, id: "caster", requires: { network: range } }), files: [] },
    { manifest: validateManifest({ ...consumer, id: "network", version: "0.5.0" }), files: [] });
  return b;
}

test("a mod that requires what a core module provides is satisfied without that mod", async () => {
  const provides = (JSON.parse(readFileSync(join(import.meta.dirname, "../../../device/core/network/mod.json"), "utf8")) as { provides: Record<string, string> }).provides;
  for (const [who, range] of Object.entries(RELEASED))
    assert.deepEqual(ids(resolveSelection(await withNeed(range, provides), ["caster"], "01.00.1600", "zv902")), ["caster", "core.menu", "core.radio"], who);
  await assert.rejects(async () => resolveSelection(await withNeed("^2.0.0", provides), ["caster"], "01.00.1600", "zv902"),
    /caster requires network \^2\.0\.0; core\.radio stands in for network/);
  await assert.rejects(async () => resolveSelection(await withNeed("^0.3.0"), ["caster"], "01.00.1600", "zv902"), /select it first/);
  const old = await withNeed("*", provides);
  const { version, name, summary, build } = old.meta.mods[2].manifest;
  old.meta.mods[2] = { manifest: validateManifest({ schema: 2, id: "caster", version, name, summary, build, requires: ["network"] }), files: [] };
  old.meta.mods.pop();
  assert.deepEqual(ids(resolveSelection(old, ["caster"], "01.00.1600", "zv902")), ["caster", "core.menu", "core.radio"], "a schema 2 mod names it without a version");
  // the real mod beside its stand-in would run a second copy of the same programs
  await assert.rejects(async () => resolveSelection(await withNeed("^0.5.0", provides), ["caster", "network"], "01.00.1600", "zv902"), /core\.radio conflicts with network/);
});

test("only a core module may stand in for another mod", () => {
  assert.throws(() => validateManifest({ schema: 3, sdk: "^1.1.0", id: "alpha", name: "A", version: "1.0.0", summary: "s", platforms: { zv902: "*" },
    build: { preload: { src: ["a.c"] } }, provides: { network: "*" } }), /only a core module/);
});
