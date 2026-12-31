import assert from "node:assert/strict";
import { test } from "node:test";
import type { InstalledMod } from "../../core/src/mod/installed.ts";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import type { KnownMod } from "../../core/src/mod/proxy.ts";
import { modSource } from "../../core/src/mod/source.ts";
import type { MarketplaceChange } from "../../core/src/mod/plan.ts";
import { cardOutcome, pendingChanges, pendingText, pendingWarnings, sameSelection, staysOn, unshown, type Checked, type PendingInput, type Shown } from "../src/lib/pending.ts";

const A = "https://github.com/owner-a/alpha-mod", B = "https://github.com/owner-b/alpha-mod";
const sha = (letter: string) => letter.repeat(64);
const manifest = (id: string, version: string, extra: object = {}) => validateManifest({
  schema: 3, id, name: `The ${id}`, summary: "A useful mod", version, sdk: "^1.0.0",
  platforms: { zv902: "^1.0.0" }, build: { preload: { src: ["main.c"] } }, ...extra,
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
    source: { kind: "release", url: A, tag: "v1.0.0", sha256: sha("a") }, declares: [],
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

test("a card's switch and badge say what the panel's line says", () => {
  const locals = [{ id: "alpha", directory: "alpha", manifest: manifest("alpha", "2.0.0"), sha256: sha("d") }];
  const card = (input: Partial<PendingInput>) => {
    const lines = pending({ locals, ...input });
    const { label, tone, detail, keep } = cardOutcome("alpha", input.installed ?? [], lines) ?? {};
    return [staysOn("alpha", input.installed ?? [], lines), label, tone, detail, keep];
  };
  const installed = [fromRelease("alpha", "1.0.0")];
  assert.deepEqual(card({}), [false, undefined, undefined, undefined, undefined]);
  assert.deepEqual(card({ installed }), [true, undefined, undefined, undefined, undefined]);
  assert.deepEqual(card({ selectedMods: [release("alpha", "1.0.0")] }), [true, "Will be added", "add", undefined, undefined]);
  assert.deepEqual(card({ installed, remove: ["alpha"] }), [false, "Will be removed", "remove", undefined, undefined]);
  assert.deepEqual(card({ installed, selectedMods: [release("alpha", "1.1.0")] }),
    [true, "Will be updated", "change", "1.0.0 → 1.1.0", "Skip"]);
  assert.deepEqual(card({ installed, selectedMods: [release("alpha", "0.9.0")] }),
    [true, "Will be downgraded", "older", "1.0.0 → 0.9.0", "Keep 1.0.0"]);
  assert.deepEqual(card({ installed, selectedMods: [release("alpha", "1.0.0", B)] }),
    [true, "Will be replaced", "change", "1.0.0 → 1.0.0 from owner-b/alpha-mod", "Keep 1.0.0"]);
  assert.deepEqual(card({ installed, selectedLocal: ["alpha"] }),
    [true, "Will be replaced", "change", "1.0.0 → local build 2.0.0", "Keep 1.0.0"]);
  assert.deepEqual(card({ installed: [localBuild("alpha", "1.0.0", "b")], selectedLocal: ["alpha"] }),
    [true, "Will be updated", "change", "1.0.0 → local build 2.0.0", "Skip"]);
  assert.deepEqual(card({ installed: [legacy("alpha", "0.5.0")], selectedMods: [release("alpha", "1.0.0")] }),
    [true, "Will be replaced", "change", "0.5.0 → 1.0.0", undefined], "a mod without a release is not offered to stay");
  const incompatible: InstalledMod = { ...legacy("alpha", "0.5.0"), incompatible: { reason: "schema", source: A } };
  assert.deepEqual(card({ installed: [incompatible] }), [false, "Will be removed", "remove", undefined, undefined]);
  assert.deepEqual(card({ installed: [incompatible], selectedMods: [release("alpha", "1.0.0")] }),
    [true, "Will be updated", "change", "0.5.0 → 1.0.0", undefined]);
  // tinkerglass itself is not a mod with that ID
  assert.equal(cardOutcome("tinkerglass", [], pending({ platform: { installed: "0.5.0", offered: "0.6.0", downgrade: false } })), undefined);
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

// --- what the full check finds beyond the panel ---

/** The plan the full check makes of `input`'s releases when nothing changed since the panel showed them. */
const planned = (input: Partial<PendingInput>): Checked => {
  const { installed = [], selectedMods = [], remove = [], platform } = input;
  const from = (own: InstalledMod) => ({ version: own.version, identity: own.release?.identity ?? null, ...(own.local ? { localSha256: own.local.sha256 } : {}) });
  const changes: MarketplaceChange[] = [];
  const mods: KnownMod["manifest"][] = [];
  for (const mod of selectedMods) {
    const own = installed.find(({ id }) => id === mod.id);
    mods.push(mod.manifest);
    changes.push({ id: mod.id, action: own ? pending({ installed: [own], selectedMods: [mod] }).length ? (own.release?.identity.source === mod.source.url ? "update" : own.release ? "replace-source" : "migrate") : "keep" : "add",
      from: own ? from(own) : null,
      to: { version: mod.version, identity: { schema: 1, source: mod.source.url, tag: mod.tag, releaseId: 1, assetId: 1, sha256: mod.sha256 },
        capabilities: mod.manifest.capabilities ?? [], panel: !!mod.manifest.web?.panel } });
  }
  for (const own of installed) {
    if (selectedMods.some(({ id }) => id === own.id)) continue;
    if (remove.includes(own.id)) { changes.push({ id: own.id, action: "remove", from: from(own), to: null }); continue; }
    mods.push((own.release?.manifest ?? own.local!.meta.manifest) as KnownMod["manifest"]);
    changes.push({ id: own.id, action: "keep", from: from(own), to: { ...from(own), capabilities: [], panel: false } });
  }
  return {
    snapshot: platform?.installed ? { version: platform.installed } : null,
    prepared: { plan: { version: platform?.offered ?? "0.5.0", mods: mods.map((item) => ({ manifest: item, files: [] })), warnings: [] }, changes },
    downgrade: null, localBuild: false, bootStart: false, trustedIds: mods.map(({ id }) => id),
  };
};
const same = { installed: "0.5.0", offered: "0.5.0", downgrade: false };
const panel = (input: Partial<PendingInput>, listed: KnownMod[] = []): Shown => {
  const full: PendingInput = { installed: [], selectedMods: [], selectedLocal: [], locals: [], remove: [], files: [], platform: same, ...input };
  return { lines: pendingChanges(full), warnings: { experimental: pendingWarnings(full, listed).experimental, untrusted: [] }, selectedLocal: full.selectedLocal };
};
const mixed: Partial<PendingInput> = {
  installed: [fromRelease("up", "1.0.0"), fromRelease("down", "1.0.0"), fromRelease("gone", "1.0.0"), fromRelease("kept", "1.0.0"), fromRelease("fork", "1.0.0"), legacy("old", "0.1.0")],
  selectedMods: [release("new", "1.0.0"), release("up", "2.0.0"), release("down", "0.1.0"), release("fork", "1.0.0", B), release("old", "1.0.0")],
  remove: ["gone"], platform: { installed: "0.4.0", offered: "0.5.0", downgrade: false },
};
const kinds = (shown: Shown, checked: Checked, short?: Parameters<typeof unshown>[2]) => unshown(shown, checked, short).map(({ kind }) => kind);

test("a plan of exactly what the panel showed has nothing to ask about", () => {
  assert.equal(panel(mixed).lines.length, 7);
  assert.deepEqual(unshown(panel(mixed), planned(mixed)), []);
  const first = { selectedMods: [release("new", "1.0.0")], platform: { installed: null, offered: "0.5.0", downgrade: false } };
  assert.deepEqual(unshown(panel(first), planned(first)), []);
});

test("each part of a change that differs from the shown one is asked about", () => {
  const input = { installed: [fromRelease("alpha", "1.0.0")], selectedMods: [release("alpha", "1.1.0")], platform: same };
  const differs = (edit: (change: MarketplaceChange, checked: Checked) => void) => {
    const checked = structuredClone(planned(input));
    edit(checked.prepared.changes[0], checked);
    return kinds(panel(input), checked);
  };
  assert.deepEqual(differs(() => {}), []);
  assert.deepEqual(differs((c) => { c.to!.version = "1.2.0"; }), ["change"], "version");
  assert.deepEqual(differs((c) => { c.from!.version = "0.9.0"; }), ["change"], "installed version");
  assert.deepEqual(differs((c) => { c.to!.identity!.sha256 = sha("f"); }), ["change"], "archive");
  assert.deepEqual(differs((c) => { c.to!.identity!.tag = "v1.1.0-1"; }), ["change"], "tag");
  assert.deepEqual(differs((c) => { c.to!.identity!.source = B; }), ["change"], "repository");
  assert.deepEqual(differs((c) => { c.to!.identity = null; c.to!.localSha256 = sha("a"); }), ["change", "untrusted"], "a build instead of a release");
  assert.deepEqual(differs((c) => { c.action = "replace-source"; }), ["change"], "action");
  assert.deepEqual(differs((c) => { c.to!.capabilities = ["Writes to the SD card"]; }), ["change"], "declared behaviour");
  assert.deepEqual(differs((c) => { c.to!.panel = true; }), ["change"], "a page");
  assert.deepEqual(differs((_, checked) => { checked.prepared.plan.mods[0].manifest.name = "Another"; }), ["change"], "name");
});

test("changes the panel did not list, and listed ones that do not happen, are asked about", () => {
  const input = { installed: [fromRelease("kept", "1.0.0")], selectedMods: [release("new", "1.0.0")], platform: same };
  const extra = { ...input, selectedMods: [...input.selectedMods, release("more", "1.0.0")] };
  assert.deepEqual(unshown(panel(input), planned(extra)), [{ kind: "change", text: "The more: Add 1.0.0" }]);
  assert.deepEqual(unshown(panel(input), planned({ ...input, remove: ["kept"] })), [{ kind: "change", text: "kept: Remove 1.0.0" }]);
  assert.deepEqual(unshown(panel(extra), planned(input)), [{ kind: "change", text: "The more: no change after all" }]);
  const silent = planned(input);
  silent.prepared.plan.mods.push({ manifest: manifest("more", "1.0.0"), files: [] });
  assert.deepEqual(unshown(panel(input), silent), [{ kind: "change", text: "The more: installed as well" }], "in the plan without a change");
  const newer = planned(input);
  newer.prepared.plan.version = "0.6.0";
  assert.deepEqual(unshown(panel(input), newer), [{ kind: "change", text: "tinkerglass: Update 0.5.0 → 0.6.0" }]);
  assert.deepEqual(kinds(panel({ ...input, platform: null }), planned({ ...input, platform: { ...same, installed: "0.4.0" } })), ["change"],
    "the bundle was not loaded when Apply was pressed");
});

test("a mod whose ID is the platform's name is not taken for it", () => {
  const input = { selectedMods: [release("tinkerglass", "0.5.0")], platform: same };
  const shown = panel({ platform: { installed: "0.4.0", offered: "0.5.0", downgrade: false } });
  assert.deepEqual(kinds(shown, planned(input)), ["change", "change"]);
});

test("a ZIP is always asked about, also when its mod is already installed", () => {
  const input = { files: [{ name: "one.zip" }], platform: same };
  const checked = planned({ platform: same });
  assert.deepEqual(kinds(panel(input), checked), ["change"]);
  checked.prepared.plan.mods.push({ manifest: manifest("alpha", "1.0.0"), files: [] });
  checked.prepared.changes.push({ id: "alpha", action: "add", from: null,
    to: { version: "1.0.0", identity: null, localSha256: sha("e"), capabilities: [], panel: false } });
  assert.deepEqual(unshown(panel(input), checked).map(({ text }) => text),
    ["The alpha: Add 1.0.0 from a ZIP file", "one.zip was read: its mod is in the list below", "The alpha"]);
});

test("a local build goes straight on only with the digest shown, and never with start at power-on", () => {
  const checked: Checked = {
    ...planned({ platform: same }), localBuild: true,
    prepared: { plan: { version: "0.5.0", mods: [{ manifest: manifest("alpha", "1.0.0"), files: [] }], warnings: [] },
      changes: [{ id: "alpha", action: "add", from: null, to: { version: "1.0.0", identity: null, localSha256: sha("d"), capabilities: [], panel: false } }] },
  };
  const shown = (sha256?: string): Shown => {
    const input: PendingInput = { installed: [], selectedMods: [], selectedLocal: ["alpha"], remove: [], files: [], platform: same,
      locals: [{ id: "alpha", directory: "alpha", manifest: manifest("alpha", "1.0.0"), ...(sha256 ? { sha256 } : {}) }] };
    return { lines: pendingChanges(input), warnings: pendingWarnings(input, []), selectedLocal: ["alpha"] };
  };
  assert.deepEqual(kinds(shown(sha("d")), checked), []);
  assert.deepEqual(kinds(shown(sha("e")), checked), ["change"], "rebuilt since");
  assert.deepEqual(kinds(shown(), checked), ["change"], "digest not known before");
  assert.deepEqual(kinds(shown(sha("d")), { ...checked, bootStart: true }), ["boot"]);
  assert.deepEqual(kinds(shown(sha("d")), { ...checked, localBuild: false, bootStart: true }), []);
});

test("a platform downgrade, a warning of the plan and too little space are always asked about", () => {
  const input = { selectedMods: [release("new", "1.0.0")], platform: { installed: "0.6.0", offered: "0.5.0", downgrade: true } };
  assert.deepEqual(kinds(panel(input), { ...planned(input), downgrade: { from: "0.6.0", to: "0.5.0" } }), ["downgrade"], "though the panel lists it");
  const checked = planned(mixed);
  checked.prepared.plan.warnings.push("The kept is end-of-life and no longer maintained");
  assert.deepEqual(unshown(panel(mixed), checked), [{ kind: "warning", text: "The kept is end-of-life and no longer maintained" }]);
  assert.deepEqual(unshown(panel(mixed), planned(mixed), [{ mount: "/vendor", sizeKb: 2048, freeKb: 1024 }]),
    [{ kind: "space", text: "There may not be enough space: 2.0 MB to install on /vendor, 1.0 MB free" }]);
});

test("third-party and experimental mods are asked about unless the panel named them", () => {
  const beta = { ...release("new", "1.0.0"), manifest: manifest("new", "1.0.0", { maturity: "beta" }) };
  const input = { installed: [fromRelease("kept", "1.0.0")], selectedMods: [beta], platform: same };
  const checked = { ...planned(input), trustedIds: [] };
  const shown = panel(input);
  const name = (id: string) => ({ id, name: `The ${id}` });
  assert.deepEqual(kinds({ ...shown, warnings: { experimental: [], untrusted: [] } }, checked), ["experimental", "untrusted", "untrusted"]);
  assert.deepEqual(unshown({ ...shown, warnings: { experimental: [name("new")], untrusted: [name("new")] } }, checked), [{ kind: "untrusted", text: "The kept" }],
    "also a mod that stays");
  assert.deepEqual(unshown({ ...shown, warnings: { experimental: [name("new")], untrusted: [name("new"), name("kept")] } }, checked), []);
  assert.deepEqual(kinds({ ...shown, warnings: { experimental: [name("new")], untrusted: [{ id: "other", name: "The new" }, name("kept")] } }, checked), ["untrusted"],
    "another mod of the same name does not count");
});

test("the warnings known before the check", () => {
  const known = (input: Partial<PendingInput>, listed: KnownMod[] = []) => {
    const { experimental, untrusted } = pendingWarnings({ installed: [], selectedMods: [], selectedLocal: [], locals: [], remove: [], files: [], ...input }, listed);
    return [experimental.map(({ id }) => id), untrusted.map(({ id }) => id)];
  };
  const beta = { ...release("new", "1.0.0"), manifest: manifest("new", "1.0.0", { maturity: "beta" }) };
  assert.deepEqual(known({ selectedMods: [beta] }), [["new"], ["new"]], "no attestation listed");
  const vouched = { ...release("ok", "1.0.0", "https://github.com/tinkerglass-org/ok"), attestations: [{
    type: "https://slsa.dev/provenance/v1", issuer: "https://token.actions.githubusercontent.com",
    repository: "https://github.com/tinkerglass-org/ok", ref: "refs/tags/v1.0.0" }] };
  assert.deepEqual(known({ selectedMods: [vouched] }), [[], []]);
  const installed = [fromRelease("alpha", "1.0.0"), localBuild("mine", "1.0.0", "b")];
  assert.deepEqual(known({ installed }), [[], ["mine"]], "an unlisted release may be trusted: the check says");
  assert.deepEqual(known({ installed }, [release("alpha", "1.0.0")]), [[], ["alpha", "mine"]]);
  assert.deepEqual(known({ installed, remove: ["alpha", "mine"] }, [release("alpha", "1.0.0")]), [[], []], "what leaves is no concern");
  assert.deepEqual(known({ selectedLocal: ["mine"], installed, locals: [{ id: "mine", directory: "mine", manifest: manifest("mine", "2.0.0", { maturity: "alpha" }) }] }),
    [["mine"], ["mine"]]);
});

test("a mod that became part of tinkerglass is no removal, whatever is chosen for it, and the check agrees", () => {
  const builtIn = new Map([["alpha", "Alpha"]]);
  const text = ["Alpha: 1.0.0 is now part of tinkerglass; its settings stay"];
  for (const own of [fromRelease("alpha", "1.0.0"), legacy("alpha", "1.0.0"), { ...legacy("alpha", "1.0.0"), incompatible: { reason: "schema" } }])
    for (const more of [{}, { selectedMods: [release("alpha", "1.1.0")] }, { remove: ["alpha"] }])
      assert.deepEqual(texts({ installed: [own], builtIn, ...more }), text);
  assert.deepEqual(texts({ builtIn, selectedMods: [release("alpha", "1.1.0")] }), [], "nothing to add");

  assert.deepEqual(pendingWarnings({ installed: [localBuild("alpha", "1.0.0", "b")], builtIn, selectedMods: [], selectedLocal: [], locals: [], remove: [], files: [] }, []),
    { experimental: [], untrusted: [] });

  const installed = [fromRelease("alpha", "1.0.0")], lines = pending({ installed, builtIn });
  assert.deepEqual(cardOutcome("alpha", installed, lines), { label: "Now built in", tone: "change" });
  const change = { id: "alpha", action: "built-in", core: "core.alpha", from: { version: "1.0.0", identity: null }, to: null } as MarketplaceChange;
  assert.deepEqual(unshown({ lines, warnings: { experimental: [], untrusted: [] }, selectedLocal: [] }, {
    snapshot: { version: "1.0.0" }, prepared: { plan: { version: "1.0.0", mods: [], warnings: [] }, changes: [change] },
    downgrade: null, localBuild: false, bootStart: false, trustedIds: [],
  }), [], "nothing to ask about");
});
