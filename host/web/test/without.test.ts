import assert from "node:assert/strict";
import { test } from "node:test";
import type { InstalledMod } from "../../core/src/mod/installed.ts";
import type { KnownMod } from "../../core/src/mod/proxy.ts";
import type { Manifest } from "../../core/src/mod/manifest.ts";
import { writeModRelease } from "../../core/src/mod/release.ts";
import { device } from "../../core/src/contract.ts";
import { sha256Hex } from "../../core/src/bundle.ts";
import { avoidedText, canLeaveOut, readZips, withoutModOrZips } from "../src/lib/without.ts";

test("only a mod that is installed or among the changes can be left out", () => {
  assert.equal(canLeaveOut("sounds", ["core.menu", "sounds"], []), true);
  assert.equal(canLeaveOut("sounds", [], ["sounds"]), true);
  assert.equal(canLeaveOut("sounds", ["other"], []), false);
  for (const id of [null, undefined, "", "loader", "core", "core.menu"]) assert.equal(canLeaveOut(id, ["loader", "core", "core.menu"]), false, String(id));
});

test("a ZIP file goes with its mod: the one left out, or one that needs it", async () => {
  const data = new TextEncoder().encode("library"), sha256 = await sha256Hex(data);
  const zip = (id: string, requires: Record<string, string> = {}) => {
    const path = `mods/${id}/${id}.so`;
    const manifest: Manifest = { schema: 3, id, name: id, summary: "Example", version: "1.0.0", platforms: { zv902: "1.0.1600" }, sdk: "^1.0.0",
      requires, build: { preload: { src: ["main.c"] } } };
    const archive = writeModRelease({ schema: 1, sdk: device.sdk, manifest, files: [{ path, size: data.length, sha256, mode: "0644", label: "lib" }] }, new Map([[path, data]]));
    return new File([archive as Uint8Array<ArrayBuffer>], "mod.zip");
  };
  const input = { installed: [], selectedMods: [], selectedLocal: ["mine"], locals: [], remove: [], choices: [], core: null };
  const files = [zip("alpha"), zip("beta", { alpha: "*" }), zip("gamma", { beta: "*" }), zip("other"), new File(["x"], "alpha.zip")];
  const zips = await readZips(files);
  assert.deepEqual(zips.map(({ manifest }) => manifest?.id), ["alpha", "beta", "gamma", "other", undefined]);
  const left = withoutModOrZips("alpha", input, zips);
  assert.deepEqual(left.files, files.slice(3), "one that cannot be read stays");
  assert.deepEqual([left.off.map(({ id }) => id), left.selectedLocal, left.remove], [["beta", "gamma"], ["mine"], []]);
  assert.deepEqual(withoutModOrZips("unknown", input, zips).files, files);
  // a release or another file of the same mod, which does not need alpha, hides nothing
  const release = { ...zips[3].manifest!, id: "beta" };
  const listed = { id: "beta", name: "beta", version: "1.0.0", manifest: release, source: { url: "https://github.com/o/beta" }, sha256 } as unknown as KnownMod;
  const both = withoutModOrZips("alpha", { ...input, selectedMods: [listed] }, zips.slice(1, 2));
  assert.deepEqual([both.files, both.selectedMods], [[], [listed]]);
  const twice = await readZips([zip("beta"), files[1]]);
  for (const order of [twice, twice.toReversed()]) assert.deepEqual(withoutModOrZips("alpha", input, order).files, [twice[0].file]);
  // the installed beta needs nothing: only the one from the ZIP file goes
  const own = { id: "beta", version: "0.9.0", release: null,
    local: { sha256, meta: { manifest: { ...zips[1].manifest!, version: "0.9.0", requires: {} } } } } as unknown as InstalledMod;
  const kept = withoutModOrZips("alpha", { ...input, installed: [own] }, zips.slice(0, 2));
  assert.deepEqual([kept.files, kept.off, kept.kept, kept.remove], [[], [], [{ id: "beta", name: "beta" }], []]);
  // installed alpha and beta v1 (needs alpha), plus two ZIPs of beta: one needs alpha, one does not
  const ownAlpha = { id: "alpha", version: "1.0.0", release: null,
    local: { sha256, meta: { manifest: zips[0].manifest! } } } as unknown as InstalledMod;
  const ownBeta = { id: "beta", version: "0.9.0", release: null,
    local: { sha256, meta: { manifest: { ...zips[1].manifest!, version: "0.9.0" } } } } as unknown as InstalledMod;
  for (const order of [twice, twice.toReversed()]) {
    const mixed = withoutModOrZips("alpha", { ...input, installed: [ownAlpha, ownBeta] }, order);
    assert.deepEqual([mixed.files, mixed.remove, mixed.off], [[twice[0].file], ["alpha"], []]);
  }
  // a marketplace mod that needs a dropped ZIP goes with it
  const gammaListed = { id: "gamma", name: "gamma", version: "1.0.0", manifest: zips[2].manifest!, source: { url: "https://github.com/o/gamma" }, sha256 } as unknown as KnownMod;
  const dep = withoutModOrZips("alpha", { ...input, selectedMods: [gammaListed] }, zips.slice(0, 2));
  assert.deepEqual([dep.selectedMods, dep.files, dep.off.map(({ id }) => id)], [[], [], ["beta", "gamma"]]);
  // a legacy installed mod whose replacement ZIP needs alpha is removed, not kept
  const legacyBeta = { id: "beta", version: "0.5.0", release: null } as unknown as InstalledMod;
  const legacy = withoutModOrZips("alpha", { ...input, installed: [legacyBeta] }, zips.slice(0, 2));
  assert.deepEqual([legacy.remove, legacy.kept, legacy.off.map(({ id }) => id), legacy.files], [["beta"], [], ["beta"], []]);
});

test("the panel says what went with the mod", () => {
  const mod = (name: string) => ({ id: name.toLowerCase(), name }), a = mod("A");
  assert.equal(avoidedText({ ...a, off: [], kept: [] }, false), "It is switched off in these changes.");
  assert.equal(avoidedText({ ...a, off: [mod("B")], kept: [mod("C")] }, false),
    "It is switched off in these changes, and so is B, which needs it. C stays at the installed version, as the selected one needs it.");
  assert.equal(avoidedText({ ...a, off: [mod("B"), mod("C")], kept: [] }, false), "It is switched off in these changes, and so are B, C, which need it.");
  assert.equal(avoidedText({ ...a, off: [mod("B")], kept: [] }, true), "It is switched on again.");
});
