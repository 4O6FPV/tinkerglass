import assert from "node:assert/strict";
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
