import assert from "node:assert/strict";
import { test } from "node:test";
import type { InstalledMod } from "../../core/src/mod/installed.ts";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import type { KnownMod } from "../../core/src/mod/proxy.ts";
import { modSource } from "../../core/src/mod/source.ts";
import { pendingChanges, pendingText, sameSelection, type PendingInput } from "../src/lib/pending.ts";

const A = "https://github.com/owner-a/alpha-mod", B = "https://github.com/owner-b/alpha-mod";
const sha = (letter: string) => letter.repeat(64);
const manifest = (id: string, version: string) => validateManifest({
  schema: 3, id, name: `The ${id}`, summary: "A useful mod", version, sdk: "^1.0.0",
  platforms: { zv902: "^1.0.0" }, build: { preload: { src: ["main.c"] } },
}) as KnownMod["manifest"];
const release = (id: string, version: string, url = A, digest = "a"): KnownMod => ({
  source: modSource(url), tag: `v${version}`, sha256: sha(digest), id, name: `The ${id}`, summary: "", version,
  manifest: manifest(id, version), downloads: 0, stars: null,
});
const fromRelease = (id: string, version: string, url = A, digest = "a"): InstalledMod => ({
  id, version, release: { manifest: manifest(id, version), files: [],
    identity: { schema: 1, source: url, tag: `v${version}`, releaseId: 1, assetId: 1, sha256: sha(digest) } },
});
const localBuild = (id: string, version: string, digest: string): InstalledMod => ({
  id, version, release: null, local: { sha256: sha(digest), meta: { schema: 1, sdk: "1.0.0", manifest: manifest(id, version), files: [] } },
});
const legacy = (id: string, version: string): InstalledMod => ({ id, version, release: null });
const pending = (input: Partial<PendingInput>) => pendingChanges({
  installed: [], selectedMods: [], selectedLocal: [], locals: [], remove: [], files: [], ...input,
});
const texts = (input: Partial<PendingInput>) => pending(input).map((line) => `${line.name}: ${pendingText(line)}`);

test("nothing selected, and the installed release selected again, change nothing", () => {
  const installed = [fromRelease("alpha", "1.0.0"), localBuild("beta", "1.0.0", "b")];
  assert.deepEqual(pending({ installed }), []);
  assert.deepEqual(pending({ installed, selectedMods: [release("alpha", "1.0.0")] }), []);
  assert.deepEqual(pending({ installed, selectedLocal: ["beta"],
    locals: [{ id: "beta", directory: "beta", manifest: manifest("beta", "1.0.0"), sha256: sha("b") }] }), []);
});

test("each change of a release says what it does", () => {
  const installed = [fromRelease("alpha", "1.0.0")];
  assert.deepEqual(pending({ selectedMods: [release("alpha", "1.0.0")] }), [{
    id: "alpha", name: "The alpha", kind: "mod", action: "add", from: null, to: "1.0.0",
    source: { kind: "release", url: A, tag: "v1.0.0", sha256: sha("a") },
  }]);
  assert.deepEqual(texts({ selectedMods: [release("alpha", "1.0.0")] }), ["The alpha: Add 1.0.0"]);
  assert.deepEqual(texts({ installed, selectedMods: [release("alpha", "1.1.0")] }), ["The alpha: Update 1.0.0 → 1.1.0"]);
  assert.deepEqual(texts({ installed, selectedMods: [release("alpha", "0.9.0")] }), ["The alpha: Downgrade 1.0.0 → 0.9.0"]);
  assert.deepEqual(texts({ installed, remove: ["alpha"] }), ["The alpha: Remove 1.0.0"]);
  assert.deepEqual(texts({ installed, selectedMods: [release("alpha", "1.0.0", A, "c")] }), ["The alpha: Update 1.0.0 → 1.0.0"],
    "another archive of the same version is a change");
  assert.equal(pending({ installed, selectedMods: [release("alpha", "0.9.0", B)] })[0].action, "replace-source",
    "an older version from another repository is a change of source, as in the review");
  assert.deepEqual(texts({ installed, selectedMods: [release("alpha", "1.0.0", B)] }),
    ["The alpha: Change source: 1.0.0 → 1.0.0 from owner-b/alpha-mod"]);
});

test("mods from before the marketplace, incompatible ones and local builds", () => {
  assert.deepEqual(texts({ installed: [legacy("alpha", "0.5.0")], selectedMods: [release("alpha", "1.0.0")] }),
    ["The alpha: Replace 0.5.0 with 1.0.0 from the list"]);
  const incompatible: InstalledMod = { ...legacy("alpha", "0.5.0"), incompatible: { reason: "schema", source: A } };
  assert.deepEqual(texts({ installed: [incompatible] }), ["alpha: Remove 0.5.0"], "the plan drops it when nothing replaces it");
  assert.deepEqual(texts({ installed: [incompatible], selectedMods: [release("alpha", "1.0.0")] }), ["The alpha: Update 0.5.0 → 1.0.0"]);

  const locals = [{ id: "alpha", directory: "alpha", manifest: manifest("alpha", "2.0.0"), sha256: sha("d") }];
  const selectedLocal = ["alpha"];
  assert.deepEqual(texts({ locals, selectedLocal }), ["The alpha: Add local build 2.0.0"]);
  assert.deepEqual(texts({ locals, selectedLocal, installed: [localBuild("alpha", "1.0.0", "b")] }), ["The alpha: Update 1.0.0 → local build 2.0.0"]);
  assert.deepEqual(texts({ locals, selectedLocal, installed: [fromRelease("alpha", "1.0.0")] }), ["The alpha: Change source: 1.0.0 → local build 2.0.0"]);
  assert.deepEqual(texts({ locals, selectedLocal, installed: [legacy("alpha", "1.0.0")] }), ["The alpha: Replace 1.0.0 with local build 2.0.0"]);
  assert.deepEqual(texts({ selectedLocal, locals: [{ id: "alpha", directory: "alpha" }] }), ["alpha: Add local build"], "its bundle is not loaded");
  assert.equal(pending({ installed: [legacy("alpha", "1.0.0")], selectedLocal, locals: [{ id: "alpha", directory: "alpha" }] })[0].action, "migrate",
    "an unknown digest is no match for a mod without one");
  assert.deepEqual(texts({ installed: [localBuild("alpha", "1.0.0", "b")], selectedMods: [release("alpha", "1.0.0")] }),
    ["The alpha: Change source: 1.0.0 → 1.0.0 from owner-a/alpha-mod"]);
});

test("a ZIP is listed by its file name, without a version", () => {
  assert.deepEqual(pending({ files: [{ name: "one.zip" }, { name: "one.zip" }] }).map(({ id, name, action, to }) => [id, name, action, to]),
    [["file:0", "one.zip", "file", null], ["file:1", "one.zip", "file", null]]);
});

test("tinkerglass itself has a line only when its version changes", () => {
  const platform = (installed: string | null, offered: string, downgrade = false) => texts({ platform: { installed, offered, downgrade } });
  assert.deepEqual(platform("0.5.0", "0.5.0"), []);
  assert.deepEqual(platform(null, "0.5.0"), ["tinkerglass: Install 0.5.0"]);
  assert.deepEqual(platform("0.4.0", "0.5.0"), ["tinkerglass: Update 0.4.0 → 0.5.0"]);
  assert.deepEqual(platform("0.6.0", "0.5.0", true), ["tinkerglass: Downgrade 0.6.0 → 0.5.0"]);
});

test("what goes away comes first, then what gets older, newer, added and the ZIPs", () => {
  assert.deepEqual(pending({
    installed: [fromRelease("up", "1.0.0"), fromRelease("down", "1.0.0"), fromRelease("gone", "1.0.0"), fromRelease("kept", "1.0.0")],
    selectedMods: [release("new", "1.0.0"), release("up", "2.0.0"), release("down", "0.1.0")],
    remove: ["gone"], files: [{ name: "x.zip" }], platform: { installed: "0.4.0", offered: "0.5.0", downgrade: false },
  }).map((line) => line.id), ["gone", "down", "tinkerglass", "up", "new", "file:0"]);
});

test("a selection is compared by release, in any order", () => {
  const one = release("one", "1.0.0"), two = release("two", "1.0.0");
  assert.ok(sameSelection([one, two], [two, one]));
  assert.ok(!sameSelection([one], [one, two]));
  assert.ok(!sameSelection([one], [release("one", "1.1.0")]));
});
