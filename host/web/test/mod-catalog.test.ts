import assert from "node:assert/strict";
import { test } from "node:test";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { modSource } from "../../core/src/mod/source.ts";
import type { Bundle } from "../../core/src/bundle.ts";
import type { InstalledMods } from "../../core/src/mod/installed.ts";
import type { KnownMod } from "../../core/src/mod/proxy.ts";
import { availableUpdates, catalogChoices, catalogReleases, compatibleManifest, compatibleReleases, filterMods, isInstalledRelease, isLegacyMod, isUntrustedItem, localUntrustedIds, marketplaceSelection, mergeRepositories, migrationIds, modSelectionKey, modVariantKey, replacedOwner, repositoryOptions, sourceLabel, spdxLicenseUrl, versionOptions, type ListedMod } from "../src/lib/mod-catalog.ts";
import { changeAction, platformAction, reviewWarnings } from "../src/lib/mod-review.ts";
import { loadModDetails, type ModDetailsTarget } from "../src/lib/mod-details.ts";
import { highlightJson } from "../src/lib/json-highlight.ts";

function manifest(id: string, version: string, extra: object = {}) {
  const result = validateManifest({
    schema: 3, id, name: id, summary: "A useful mod", version, sdk: "^1.0.0",
    platforms: { zv902: "^1.0.0" },
    build: { preload: { src: ["main.c"] } }, ...extra,
  });
  if (result.schema !== 3) throw new Error("expected schema 3");
  return result;
}

test("manifest highlighting preserves JSON and classifies escaped values", () => {
  const value = { 'key"': "<script>\"x\"</script>", nested: [true, false, null, -1.5e30, "true"] };
  const tokens = highlightJson(value);
  assert.equal(tokens.map((token) => token.text).join(""), JSON.stringify(value, null, 2));
  assert.ok(tokens.some((token) => token.kind === "key" && token.text === '"key\\""'));
  assert.ok(tokens.some((token) => token.kind === "string" && token.text.includes("<script>")));
  assert.ok(tokens.some((token) => token.kind === "number" && token.text === "-1.5e+30"));
  assert.deepEqual(tokens.filter((token) => token.kind === "literal").map((token) => token.text), ["true", "false", "null"]);
  assert.ok(tokens.some((token) => token.kind === "string" && token.text === '"true"'));
});

test("version options mark the latest and installed releases and append the local checkout", () => {
  const source = modSource("https://github.com/owner/example");
  const release = (version: string, sha: string): KnownMod => {
    const item = manifest("alpha", version);
    return { source, tag: `v${version}`, sha256: sha.repeat(64), id: "alpha", name: "alpha", version, summary: item.summary, manifest: item,
      stars: null, downloads: null, attestations: 0 };
  };
  const [newest, installedRelease, old] = [release("2.0.0", "a"), release("1.5.0", "b"), release("1.0.0", "c")];
  const installed = [{ id: "alpha", version: "1.5.0", release: { identity: { source: source.url, tag: "v1.5.0", sha256: "b".repeat(64) } } }] as never;
  assert.deepEqual(versionOptions([newest, installedRelease, old], (release) => isInstalledRelease({ ...newest, ...release }, installed), { manifest: manifest("alpha", "3.0.0") }).map((o) => o.label),
    ["v2.0.0 (latest)", "v1.5.0 (installed)", "v1.0.0", "v3.0.0 (local)"]);
  assert.deepEqual(versionOptions([newest], () => false).map((o) => o.label), ["v2.0.0 (latest)"]);
  const origin: ListedMod = { kind: "remote", mod: newest, local: { id: "alpha", directory: "alpha" } };
  assert.equal(filterMods([origin], "", "local", "all", "name").length, 1);
  assert.equal(filterMods([origin], "", "remote", "all", "name").length, 1);
});

test("catalog filters and sorts metadata without treating missing stars as zero", () => {
  const alpha = manifest("alpha", "1.10.0", { authors: [{ name: "Ada" }], description: "Track the horizon", maturity: "alpha" });
  const beta = manifest("beta", "1.2.0", { authors: [{ name: "Zoe" }], license: "MIT", maturity: "eol" });
  const source = modSource("https://github.com/owner/example");
  const mods: ListedMod[] = [
    { kind: "local", mod: { id: alpha.id, directory: "alpha", manifest: alpha } },
    { kind: "remote", mod: { source, tag: "v1.2.0", sha256: "a".repeat(64), id: beta.id, name: beta.name, version: beta.version, summary: beta.summary, manifest: beta, stars: 0, downloads: 0, attestations: 0 } },
    { kind: "local", mod: { id: "missing", directory: "missing" } },
  ];
  assert.deepEqual(filterMods(mods, "ADA horizon", "all", "all", "name").map((item) => item.mod.id), ["alpha"]);
  assert.deepEqual(filterMods(mods, "zv902 ^1.0.0", "local", "all", "name").map((item) => item.mod.id), ["alpha"]);
  assert.deepEqual(filterMods(mods, "MIT", "remote", "all", "name").map((item) => item.mod.id), ["beta"]);
  assert.deepEqual(filterMods(mods, "", "all", "eol", "name").map((item) => item.mod.id), ["beta"]);
  assert.deepEqual(filterMods(mods, "", "all", "alpha", "name").map((item) => item.mod.id), ["alpha"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "stars").map((item) => item.mod.id), ["beta", "alpha", "missing"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "downloads").map((item) => item.mod.id), ["beta", "alpha", "missing"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "author").map((item) => item.mod.id), ["alpha", "beta", "missing"]);
  assert.equal(mods[0].mod.id, "alpha");
});

test("catalog sorts proxy downloads and stars independently, including zero and unknown", () => {
  const m = manifest("alpha", "1.0.0");
  const remote = (id: string, downloads: number, stars: number | null): ListedMod => ({
    kind: "remote", mod: { id, name: id, summary: m.summary, version: m.version, manifest: { ...m, id, name: id },
      source: modSource(`https://github.com/owner/${id}`), tag: "v1.0.0", sha256: "a".repeat(64),
      downloads, stars, attestations: id === "alpha" ? 2 : id === "gamma" ? 1 : 0 },
  });
  const mods: ListedMod[] = [remote("alpha", 1, 9), remote("beta", 3, 0), remote("gamma", 0, null)];
  assert.deepEqual(filterMods(mods, "", "all", "all", "attestations").map((item) => item.mod.id), ["alpha", "gamma", "beta"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "name", "yes").map((item) => item.mod.id), ["alpha", "gamma"]);
  const withTrust: ListedMod[] = mods.map((item, i) => item.kind === "remote"
    ? { ...item, mod: { ...item.mod, trust: [
      { provenance: true, org: true, maintainer: false }, { provenance: false, org: false, maintainer: false },
      { provenance: true, org: false, maintainer: true }][i] } } : item);
  const ids = (trust: "all" | "provenance" | "org" | "maintainer") =>
    filterMods(withTrust, "", "all", "all", "name", "all", trust).map((item) => item.mod.id);
  assert.deepEqual(ids("all"), ["alpha", "gamma", "beta"], "untrusted mods come after the rest");
  assert.deepEqual(ids("provenance"), ["alpha", "gamma"]);
  assert.deepEqual(ids("org"), ["alpha"]);
  assert.deepEqual(ids("maintainer"), ["gamma"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "name", "all", "org"), [], "mods without verified trust never match a trust filter");
  assert.deepEqual(filterMods(mods, "", "all", "all", "downloads").map((item) => item.mod.id), ["beta", "alpha", "gamma"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "stars").map((item) => item.mod.id), ["alpha", "beta", "gamma"]);
});

test("catalog groups cached releases by source and selects compatible non-yanked versions", () => {
  const source = modSource("https://github.com/owner/example");
  const version = (tag: string, range: string, yanked?: string): KnownMod => {
    const m = manifest("alpha", tag.slice(1), { platforms: { zv902: range } });
    return { source, tag, sha256: "a".repeat(64), attestations: 0, id: m.id, name: m.name,
      summary: m.summary, version: m.version, manifest: m, downloads: 0, stars: null, ...(yanked !== undefined ? { yanked } : {}) };
  };
  const versions = [version("v1.0.0", "^1.0.0"), version("v2.0.0", "^2.0.0"),
    version("v1.1.0", "^1.0.0"), version("v1.2.0", "^1.0.0", "unsafe"), version("v1.3.0", "^1.0.0", "")];
  assert.deepEqual(compatibleReleases(versions, "zv902", "1.0.1600").map((mod) => mod.tag), ["v1.1.0", "v1.0.0"]);
  const compatible = compatibleReleases(versions, "zv902", "1.0.1600");
  assert.deepEqual(catalogReleases(compatible, {}).map((mod) => mod.tag), ["v1.1.0"]);
  assert.deepEqual(catalogReleases(compatible, { [modSelectionKey(versions[0])]: modVariantKey(versions[0]) }).map((mod) => mod.tag), ["v1.0.0"]);
  assert.deepEqual(catalogReleases(compatibleReleases(versions, "zv902", "3.0.0"), {}), []);
  assert.deepEqual(catalogReleases(compatibleReleases(versions, "zv902", ""), {}), []);
  assert.deepEqual(catalogReleases(compatibleReleases(versions, "zv902", "", true), {}).map((mod) => mod.tag), ["v2.0.0"]);
  assert.equal(compatibleManifest(versions[0].manifest, "zv902", "2.0.0"), false);
  const sdk2 = { ...versions[2], manifest: { ...versions[2].manifest, sdk: "^2.0.0" } };
  assert.deepEqual(catalogReleases(compatibleReleases([sdk2, versions[0]], "zv902", "1.0.1600", false, "1.0.0"), {})
    .map((mod) => mod.tag), ["v1.0.0"]);
  assert.deepEqual(catalogReleases(compatibleReleases([sdk2, versions[0]], "zv902", "1.0.1600", false, "2.0.0"), {})
    .map((mod) => mod.tag), ["v1.1.0"]);
  assert.equal(compatibleManifest(sdk2.manifest, "zv902", "1.0.1600", false, "1.0.0"), false);
  assert.equal(compatibleManifest(validateManifest({ schema: 2, id: "legacy", name: "Legacy", version: "1",
    summary: "test", build: { preload: { src: ["main.c"] } } }), "zv902", "invalid"), true);
  assert.throws(() => compatibleReleases(versions, "zv902", "invalid"), /invalid firmware version/);
});

test("installed versions stay selected, can be removed, and untrusted variants stay hidden", () => {
  const source = modSource("https://github.com/tinkerglass-org/example");
  const m = manifest("alpha", "1.0.0");
  const old = { source, tag: "v1.0.0", sha256: "a".repeat(64), id: m.id, name: m.name,
    summary: m.summary, version: m.version, manifest: m, downloads: 0, stars: null, attestations: 1, trusted: true };
  const newer = { ...old, tag: "v1.1.0", version: "1.1.0", manifest: manifest("alpha", "1.1.0"), sha256: "b".repeat(64) };
  const untrusted = { ...newer, tag: "v1.2.0", version: "1.2.0", trusted: false };
  const installed: InstalledMods["mods"] = [{ id: "alpha", version: old.version, release: {
    identity: { schema: 1, source: source.url, tag: old.tag, sha256: old.sha256, releaseId: 1, assetId: 2 },
    manifest: m, files: [],
  } }];
  const choices = catalogChoices([old, newer, untrusted], installed, false, "zv902", "1.0.1600");
  assert.deepEqual(choices.map((mod) => mod.tag), ["v1.1.0", "v1.0.0"]);
  assert.ok(isInstalledRelease(old, installed));
  assert.equal(isInstalledRelease(newer, installed), false);
  assert.equal(catalogReleases(choices, { [modSelectionKey(old)]: modVariantKey(old) })[0].tag, old.tag);
  assert.deepEqual(marketplaceSelection(old, true, installed, [], []), { requests: [], removed: ["alpha"] });
  assert.deepEqual(marketplaceSelection(old, false, installed, [], ["alpha"]), { requests: [], removed: [] });
  assert.deepEqual(marketplaceSelection(newer, false, installed, [], ["alpha"]), { requests: [newer], removed: [] });
  assert.deepEqual(marketplaceSelection(newer, true, installed, [newer], []), { requests: [], removed: ["alpha"] });
  const legacy = [{ id: "alpha", version: "0.9.0" }] as InstalledMods["mods"];
  assert.equal(isLegacyMod(legacy[0]), true);
  assert.equal(isLegacyMod(installed[0]), false);
  assert.deepEqual(marketplaceSelection(newer, false, legacy, [], []), { requests: [newer], removed: [] }, "selecting a legacy mod's release migrates it");
  assert.deepEqual(marketplaceSelection(newer, true, legacy, [newer], []), { requests: [], removed: ["alpha"] }, "unselecting it removes the legacy mod");
  const localInstalled = [{
    id: "alpha", version: "0.9.0", release: null,
    local: { sha256: "f".repeat(64), meta: { schema: 1, sdk: "1.0.0", manifest: m, files: [] } },
  }] as InstalledMods["mods"];
  assert.deepEqual(marketplaceSelection(newer, false, localInstalled, [], []), { requests: [newer], removed: [] }, "selecting a release replaces a locally-installed mod");
  assert.deepEqual(marketplaceSelection(newer, true, localInstalled, [newer], []), { requests: [], removed: ["alpha"] }, "unselecting it removes the locally-installed mod");
  assert.equal(catalogChoices([untrusted], installed, false, "zv902", "1.0.1600").length, 0);
  assert.equal(catalogChoices([untrusted], installed, true, "zv902", "1.0.1600").length, 1);
  assert.equal(catalogChoices([{ ...old, yanked: "unsafe" }], installed, false, "zv902", "2.0.0").length, 1);
  const alphaRelease = { ...newer, manifest: manifest("alpha", "1.1.0", { maturity: "alpha" }), trusted: true };
  assert.equal(catalogChoices([alphaRelease], [], false, "zv902", "1.0.1600").length, 1);
  assert.equal(catalogChoices([alphaRelease], [], false, "zv902", "1.0.1600", false, undefined, false).length, 0);
  assert.equal(catalogChoices([{ ...alphaRelease, ...old, manifest: alphaRelease.manifest }], installed, false, "zv902", "1.0.1600", false, undefined, false).length, 1, "an installed alpha release stays listed");
});

type CatalogRelease = KnownMod & { trusted: boolean; trust?: { provenance: boolean; org: boolean; maintainer: boolean } };

function alphaFixture() {
  const source = modSource("https://github.com/tinkerglass-org/example");
  const release = (id: string, version: string, extra: Partial<CatalogRelease> = {}, maturity = "alpha"): CatalogRelease => ({
    source, tag: `v${version}`, sha256: (id.length + Number(version[0])).toString().repeat(64).slice(0, 64), id, name: id, summary: "A useful mod", version,
    manifest: manifest(id, version, { maturity }), downloads: 0, stars: null, attestations: 1, trusted: true, trust: { provenance: true, org: true, maintainer: false }, ...extra,
  });
  const legacy = [{ id: "legacy", version: "0.9.0" }] as InstalledMods["mods"];
  const local = [{ id: "mine", version: "0.9.0", release: null,
    local: { sha256: "f".repeat(64), meta: { schema: 1, sdk: "1.0.0", manifest: manifest("mine", "0.9.0"), files: [] } } }] as InstalledMods["mods"];
  return { source, release, legacy, local };
}

test("hidden alpha releases stay for legacy and untrusted-local mods that must migrate", () => {
  const { release, legacy, local } = alphaFixture();
  const choose = (mods: CatalogRelease[], installed: InstalledMods["mods"], allowUntrusted = false, firmware = "1.0.1600") =>
    catalogChoices(mods, installed, allowUntrusted, "zv902", firmware, false, undefined, false,
      migrationIds(installed, allowUntrusted, [])).map((mod) => `${mod.id}@${mod.version}`);
  const mods = [release("legacy", "1.0.0"), release("mine", "1.0.0"), release("other", "1.0.0")];
  assert.deepEqual(choose(mods, legacy), ["legacy@1.0.0"], "unrelated alpha mods stay hidden");
  assert.deepEqual(choose(mods, local), ["mine@1.0.0"]);
  assert.deepEqual(choose(mods, [...legacy, ...local]).sort(), ["legacy@1.0.0", "mine@1.0.0"]);
  assert.deepEqual(choose(mods, local, true), [], "Developer-mode installs are not migrated");
  assert.deepEqual([...localUntrustedIds(local, false, [{ id: "mine" }])], [], "a local checkout keeps the install");
  assert.deepEqual(choose([release("legacy", "1.0.0", { trusted: false })], legacy), [], "untrusted releases are not offered");
  assert.deepEqual(choose([release("legacy", "1.0.0", { yanked: "unsafe" })], legacy), [], "yanked releases are not offered");
  assert.deepEqual(choose(mods, legacy, false, "2.0.0"), [], "incompatible releases are not offered");
  const stable = release("legacy", "0.8.0", {}, "stable");
  assert.deepEqual(choose([release("legacy", "1.0.0"), stable], legacy), ["legacy@0.8.0"], "a compatible non-alpha release is preferred");
  const yankedStable = release("legacy", "0.8.0", { yanked: "bad" }, "stable");
  assert.deepEqual(choose([release("legacy", "1.0.0"), yankedStable], legacy), ["legacy@1.0.0"], "an unusable non-alpha release does not hide the alpha");
});

test("alpha policy applies to detail pages, keeping installed releases and migration candidates", async () => {
  const { source, release } = alphaFixture();
  const alpha = release("alpha", "1.0.0"), alpha2 = release("alpha", "2.0.0");
  const incompat = release("alpha", "3.0.0", { manifest: manifest("alpha", "3.0.0", { maturity: "alpha", platforms: { zv902: "^2.0.0" } }) });
  const snapshotOf = (mods: object[]) => async () => ({ dir: "t", version: "1", mods }) as never;
  const installedAlpha = (item: typeof alpha) => ({ id: "alpha", version: item.version, release: {
    identity: { schema: 1, source: source.url, tag: item.tag, sha256: item.sha256, releaseId: 1, assetId: 2 }, manifest: item.manifest, files: [] } });
  const bundle = null;
  const deps = { locals: [], platform: "zv902", firmware: "1.0.1600", showAlpha: false, allowUntrusted: false,
    listKnownMods: async () => [alpha, alpha2, incompat], currentBundle: () => bundle, installedSnapshot: async () => null,
    loadBundle: async (): Promise<Bundle> => { throw new Error("unreachable"); } };
  const remote = { kind: "remote" as const, source: source.url };
  await assert.rejects(loadModDetails(remote, deps), /not in the marketplace/, "unqualified URL");
  await assert.rejects(loadModDetails({ ...remote, id: "alpha", tag: alpha.tag }, deps), /not in the marketplace/, "explicit tag");
  await assert.rejects(loadModDetails({ ...remote, sha256: alpha2.sha256 }, deps), /not in the marketplace/, "explicit digest");
  assert.equal((await loadModDetails(remote, { ...deps, showAlpha: true })).tag, alpha2.tag, "Developer mode or PR preview");
  assert.deepEqual((await loadModDetails({ ...remote, tag: alpha.tag }, { ...deps, showAlpha: true })).versions?.map((v) => v.tag), [alpha2.tag, alpha.tag]);
  // an installed release stays, with its own variant, even when yanked or incompatible; other alpha releases stay hidden
  const withInstalled = { ...deps, installedSnapshot: snapshotOf([installedAlpha(alpha)]) };
  const kept = await loadModDetails({ ...remote, tag: alpha.tag }, withInstalled);
  assert.equal(kept.digest, alpha.sha256);
  assert.deepEqual(kept.versions?.map((v) => v.tag), [alpha.tag]);
  assert.deepEqual(kept.installedVariants, [modVariantKey(alpha)]);
  await assert.rejects(loadModDetails({ ...remote, tag: alpha2.tag }, withInstalled), /not in the marketplace/);
  assert.equal((await loadModDetails(remote, withInstalled)).tag, alpha.tag, "unqualified URL falls back to the installed release");
  const yanked = { ...alpha, yanked: "unsafe" };
  assert.equal((await loadModDetails({ ...remote, tag: alpha.tag }, { ...withInstalled, listKnownMods: async () => [yanked, alpha2] })).yanked, "unsafe");
  assert.equal((await loadModDetails({ ...remote, tag: incompat.tag }, { ...deps, installedSnapshot: snapshotOf([installedAlpha(incompat)]) })).tag, incompat.tag);
  const sibling = { ...alpha, sha256: "9".repeat(64) };
  await assert.rejects(loadModDetails({ ...remote, tag: alpha.tag, sha256: sibling.sha256 }, { ...withInstalled, listKnownMods: async () => [alpha, sibling] }), /not in the marketplace/, "a different digest is not the installed release");
  // a legacy mod's alpha release stays inspectable; a non-alpha one is preferred
  const migrating = { ...deps, installedSnapshot: async () => ({ dir: "t", version: "1", mods: [{ id: "alpha", version: "0.9.0" }] }) as never };
  assert.equal((await loadModDetails(remote, migrating)).tag, alpha2.tag);
  assert.equal((await loadModDetails({ ...remote, tag: alpha.tag }, migrating)).tag, alpha.tag);
  const other = release("other", "1.0.0");
  assert.equal((await loadModDetails(remote, { ...migrating, listKnownMods: async () => [alpha, other] })).id, "alpha");
  await assert.rejects(loadModDetails({ ...remote, id: "other" }, { ...migrating, listKnownMods: async () => [alpha, other] }), /not in the marketplace/);
  const stable = release("alpha", "0.8.0", {}, "stable");
  const preferred = await loadModDetails(remote, { ...migrating, listKnownMods: async () => [alpha2, stable] });
  assert.equal(preferred.tag, stable.tag);
  assert.deepEqual(preferred.versions?.map((v) => v.tag), [stable.tag]);
  // untrusted migration candidates need the trust a download would
  const untrusted: CatalogRelease = { ...alpha2, trusted: false, trust: { provenance: false, org: false, maintainer: false } };
  await assert.rejects(loadModDetails(remote, { ...migrating, listKnownMods: async () => [untrusted] }), /not in the marketplace/);
  assert.equal((await loadModDetails(remote, { ...migrating, allowUntrusted: true, listKnownMods: async () => [untrusted] })).tag, alpha2.tag);
});

test("detail version lists keep installed releases that are yanked or incompatible", async () => {
  const { source, release } = alphaFixture();
  const alpha = release("alpha", "1.0.0"), alpha2 = release("alpha", "2.0.0");
  const incompat = release("alpha", "3.0.0", { manifest: manifest("alpha", "3.0.0", { maturity: "alpha", platforms: { zv902: "^2.0.0" } }) });
  const stable = release("alpha", "0.8.0", {}, "stable");
  const installedOf = (item: CatalogRelease) => async () => ({ dir: "t", version: "1", mods: [{ id: "alpha", version: item.version, release: {
    identity: { schema: 1, source: source.url, tag: item.tag, sha256: item.sha256, releaseId: 1, assetId: 2 }, manifest: item.manifest, files: [] } }] }) as never;
  const deps = { locals: [], platform: "zv902", firmware: "1.0.1600", showAlpha: true, allowUntrusted: false,
    currentBundle: () => null, installedSnapshot: async () => null, listKnownMods: async () => [alpha, alpha2, incompat, stable],
    loadBundle: async (): Promise<Bundle> => { throw new Error("unreachable"); } };
  const remote = { kind: "remote" as const, source: source.url, id: "alpha" };
  const tags = async (target: ModDetailsTarget, over: object) => (await loadModDetails(target, { ...deps, ...over }) as { versions?: { tag: string }[] }).versions?.map((v) => v.tag);
  assert.deepEqual(await tags({ ...remote, tag: alpha2.tag }, {}), [alpha2.tag, alpha.tag, stable.tag], "neither yanked nor incompatible releases are listed unless installed");
  const yanked = { ...alpha, yanked: "unsafe" };
  assert.deepEqual(await tags({ ...remote, tag: alpha2.tag }, { listKnownMods: async () => [yanked, alpha2, stable] }), [alpha2.tag, stable.tag]);
  assert.deepEqual(await tags({ ...remote, tag: alpha2.tag }, { listKnownMods: async () => [yanked, alpha2, stable], installedSnapshot: installedOf(alpha) }),
    [alpha2.tag, alpha.tag, stable.tag], "installed yanked release");
  assert.deepEqual(await tags({ ...remote, tag: alpha2.tag }, { installedSnapshot: installedOf(incompat) }),
    [incompat.tag, alpha2.tag, alpha.tag, stable.tag], "installed incompatible release");
  assert.deepEqual(await tags({ ...remote, tag: stable.tag }, { showAlpha: false, listKnownMods: async () => [yanked, alpha2, stable], installedSnapshot: installedOf(alpha) }),
    [alpha.tag, stable.tag], "hidden alpha policy still keeps the installed alpha, and nothing else");
  assert.deepEqual(await tags({ ...remote, tag: stable.tag }, { showAlpha: false, installedSnapshot: installedOf(incompat) }),
    [incompat.tag, stable.tag]);
});

test("details do not ask the goggles about requests no installed state can change, and tell an unreadable state from an empty one", async () => {
  const { source, release } = alphaFixture();
  const alpha = release("alpha", "1.0.0"), stable = release("beta", "1.0.0", {}, "stable");
  const installedAlpha = { dir: "t", version: "1", mods: [{ id: "alpha", version: "1.0.0", release: {
    identity: { schema: 1, source: source.url, tag: alpha.tag, sha256: alpha.sha256, releaseId: 1, assetId: 2 }, manifest: alpha.manifest, files: [] } }] } as unknown as InstalledMods;
  let reads = 0, state: "empty" | "down" | "installed" = "down";
  const deps = { locals: [], platform: "zv902", firmware: "1.0.1600", showAlpha: false, allowUntrusted: false,
    currentBundle: () => null, listKnownMods: async () => [alpha, stable],
    installedSnapshot: async () => {
      reads++;
      if (state === "down") throw new Error("goggles disconnected");
      return state === "installed" ? installedAlpha : null;
    },
    loadBundle: async (): Promise<Bundle> => { throw new Error("unreachable"); } };
  const exact = { kind: "remote" as const, source: source.url, id: "alpha", tag: alpha.tag, sha256: alpha.sha256 };
  // rejected before the read
  await assert.rejects(loadModDetails({ kind: "remote", source: "https://github.com/nobody/nothing" }, deps), /not in the marketplace catalog/);
  await assert.rejects(loadModDetails({ ...exact, tag: "v9.9.9" }, deps), /release is not in the marketplace/);
  await assert.rejects(loadModDetails({ kind: "remote", source: source.url, id: "alpha", sha256: "e".repeat(64) }, deps), /release is not in the marketplace/);
  await assert.rejects(loadModDetails({ kind: "remote", source: source.url }, { ...deps, firmware: "9.9.9",
    listKnownMods: async () => [{ ...alpha, manifest: manifest("alpha", "1.0.0", { maturity: "alpha", platforms: { zv902: "^2.0.0" } }) }] }), /No compatible release/);
  assert.equal(reads, 0, "no read for a request that cannot succeed");
  // unknown state is not an empty one
  await assert.rejects(loadModDetails(exact, deps), (error: Error) =>
    /could not be read \(goggles disconnected\)/.test(error.message) && /Reconnect the goggles/.test(error.message) && !/not in the marketplace catalog/.test(error.message));
  assert.equal(reads, 1);
  await assert.rejects(loadModDetails({ kind: "remote", source: source.url, id: "alpha" }, deps), /could not be read/);
  // a confirmed empty state still hides the alpha, with the catalogue's message
  state = "empty";
  await assert.rejects(loadModDetails(exact, deps), /not in the marketplace catalog/);
  // a successful retry restores the installed exception
  state = "down";
  await assert.rejects(loadModDetails(exact, deps), /could not be read/);
  state = "installed";
  const retried = await loadModDetails(exact, deps);
  assert.equal(retried.digest, alpha.sha256);
  assert.deepEqual(retried.installedVariants, [modVariantKey(alpha)]);
  // a release that needs no installed state opens even when it cannot be read
  state = "down";
  const open = await loadModDetails({ kind: "remote", source: source.url, id: "beta" }, deps);
  assert.equal(open.id, "beta");
  assert.equal(open.installedVariants, undefined, "which releases are installed is unknown, not none");
  assert.equal(open.installedError, "goggles disconnected");
  // the installed-only route reads the state itself and reports its failure as it is
  await assert.rejects(loadModDetails({ kind: "installed", id: "alpha" }, deps), /goggles disconnected/);
  state = "installed";
  assert.equal((await loadModDetails({ kind: "installed", id: "alpha" }, deps)).tag, alpha.tag);
  state = "empty";
  await assert.rejects(loadModDetails({ kind: "installed", id: "alpha" }, deps), /not installed/);
});

test("a stable release opens with an unknown installed state marked as such, and a retry replaces it", async () => {
  const { source, release } = alphaFixture();
  const stable = release("beta", "1.0.0", {}, "stable");
  let state: "down" | "empty" | "installed" = "down";
  const deps = { locals: [], platform: "zv902", firmware: "1.0.1600", showAlpha: false, allowUntrusted: false,
    currentBundle: () => null, listKnownMods: async () => [stable],
    installedSnapshot: async () => {
      if (state === "down") throw new Error("goggles disconnected");
      return state === "empty" ? null : { dir: "t", version: "1", mods: [{ id: "beta", version: "1.0.0", release: {
        identity: { schema: 1, source: source.url, tag: stable.tag, sha256: stable.sha256, releaseId: 1, assetId: 2 }, manifest: stable.manifest, files: [] } }] } as unknown as InstalledMods;
    },
    loadBundle: async (): Promise<Bundle> => { throw new Error("unreachable"); } };
  const target = { kind: "remote" as const, source: source.url, id: "beta" };
  const unknown = await loadModDetails(target, deps);
  assert.equal(unknown.installedError, "goggles disconnected");
  assert.equal(unknown.installedVariants, undefined, "not an empty list");
  assert.equal(unknown.id, "beta", "the release itself still opens");
  state = "empty";
  const none = await loadModDetails(target, deps);
  assert.deepEqual(none.installedVariants, [], "a confirmed empty state is an empty list");
  assert.equal(none.installedError, undefined);
  state = "installed";
  const known = await loadModDetails(target, deps);
  assert.deepEqual(known.installedVariants, [modVariantKey(stable)]);
  assert.equal(known.installedError, undefined);
  assert.equal((await loadModDetails({ kind: "remote", source: source.url, id: "beta" }, { ...deps, installedSnapshot: async () => { throw "plain text"; } })).installedError, "plain text");
});

test("the migration preference spans repositories in catalog and detail pages", async () => {
  const { release, legacy } = alphaFixture();
  const other = modSource("https://github.com/tinkerglass-org/elsewhere");
  const alphaB = release("legacy", "1.0.0");
  const stableA = release("legacy", "0.8.0", { source: other }, "stable");
  const installed = legacy;
  const inCatalog = (mods: CatalogRelease[]) => catalogChoices(mods, installed, false, "zv902", "1.0.1600", false, undefined, false,
    migrationIds(installed, false, [])).map((mod) => `${mod.source.url}@${mod.version}`);
  assert.deepEqual(inCatalog([alphaB, stableA]), [`${other.url}@0.8.0`], "the stable release in another repository outranks the alpha");
  assert.deepEqual(inCatalog([alphaB]), [`${alphaB.source.url}@1.0.0`]);
  const deps = { locals: [], platform: "zv902", firmware: "1.0.1600", showAlpha: false, allowUntrusted: false,
    currentBundle: () => null, installedSnapshot: async () => ({ dir: "t", version: "1", mods: [{ id: "legacy", version: "0.9.0" }] }) as never,
    listKnownMods: async () => [alphaB, stableA],
    loadBundle: async (): Promise<Bundle> => { throw new Error("unreachable"); } };
  await assert.rejects(loadModDetails({ kind: "remote", source: alphaB.source.url, id: "legacy", tag: alphaB.tag }, deps), /not in the marketplace/);
  await assert.rejects(loadModDetails({ kind: "remote", source: alphaB.source.url }, deps), /not in the marketplace/);
  assert.equal((await loadModDetails({ kind: "remote", source: other.url, id: "legacy" }, deps)).tag, stableA.tag);
  assert.equal((await loadModDetails({ kind: "remote", source: alphaB.source.url, id: "legacy", tag: alphaB.tag },
    { ...deps, listKnownMods: async () => [alphaB] })).tag, alphaB.tag, "without a stable release elsewhere the alpha stays inspectable");
  assert.equal((await loadModDetails({ kind: "remote", source: alphaB.source.url, id: "legacy", tag: alphaB.tag }, { ...deps, showAlpha: true })).tag, alphaB.tag);
});

test("available updates use the newest compatible non-yanked release from the installed source", () => {
  const source = modSource("https://github.com/tinkerglass-org/example");
  const base = manifest("alpha", "1.0.0");
  const mod = (version: string, extra: Partial<KnownMod> = {}): KnownMod => ({
    source, id: "alpha", name: "Alpha", summary: base.summary, tag: `v${version}`, version,
    manifest: manifest("alpha", version), sha256: "a".repeat(64), downloads: 0, stars: null, attestations: 1, ...extra,
  });
  const installed: InstalledMods["mods"][number] = { id: "alpha", version: "1.0.0", release: {
    identity: { schema: 1, source: source.url, tag: "v1.0.0", sha256: "a".repeat(64), releaseId: 1, assetId: 2 },
    manifest: base, files: [],
  } };
  const newer = mod("1.2.0"), variant = mod("1.2.0", { sha256: "b".repeat(64) });
  const choices = catalogChoices([
    { ...mod("1.1.0"), trusted: true }, { ...newer, trusted: true }, { ...variant, trusted: true },
    { ...mod("1.3.0", { yanked: "unsafe" }), trusted: true },
    { ...mod("2.0.0", { manifest: manifest("alpha", "2.0.0", { platforms: { zv902: "^2.0.0" } }) }), trusted: true },
    { ...mod("3.0.0", { source: modSource("https://github.com/other/example") }), trusted: true },
    { ...mod("4.0.0"), trusted: false },
  ], [installed], false, "zv902", "1.0.1600");
  assert.deepEqual(availableUpdates(installed, choices).map(({ sha256 }) => sha256), [newer.sha256, variant.sha256]);
  assert.deepEqual(availableUpdates({ ...installed, release: null }, choices), []);
  assert.deepEqual(availableUpdates(installed, [mod("2.0.0-rc.1")]), []);
});

test("license links use SPDX license pages only for single identifiers", () => {
  assert.equal(spdxLicenseUrl("AGPL-3.0-or-later"), "https://spdx.org/licenses/AGPL-3.0-or-later.html");
  assert.equal(spdxLicenseUrl("MIT"), "https://spdx.org/licenses/MIT.html");
  for (const license of ["MIT OR Apache-2.0", "LicenseRef-custom", "NONE", "../MIT", "MIT?x=1"])
    assert.equal(spdxLicenseUrl(license), null);
});

test("mod details reject route parameters no link produces", async () => {
  const deps = { locals: [], listKnownMods: async () => [], currentBundle: () => null, installedSnapshot: async () => null,
    platform: "zv902", firmware: "1.0.1600", showAlpha: false, allowUntrusted: false,
    loadBundle: async (): Promise<Bundle> => { throw new Error("unreachable"); } };
  const targets: ModDetailsTarget[] = [
    { kind: "local", directory: "." }, { kind: "local", directory: ".." }, { kind: "local", directory: "../example" },
    { kind: "installed", id: "x" }, { kind: "installed", id: "" },
    { kind: "remote", source: "https://github.com/a/b/c" }, { kind: "remote", source: "https://user@github.com/a/b" },
    { kind: "remote", source: "https://github.com/a/b?x=1" }, { kind: "remote", source: "https://GitHub.com/a/b" },
    { kind: "remote", source: "https://github.com/a/b", tag: "v1/escape" },
    { kind: "remote", source: "https://github.com/a/b", sha256: "invalid" },
  ];
  for (const target of targets) await assert.rejects(loadModDetails(target, deps), /Invalid|expected/, JSON.stringify(target));
});

test("catalog and details preserve same-tag variant digests", async () => {
  const source = modSource("https://github.com/owner/example");
  const base = manifest("alpha", "1.0.0");
  const first: KnownMod = { source, tag: "v1.0.0", sha256: "a".repeat(64), id: "alpha",
    name: base.name, version: base.version, summary: base.summary, manifest: base, stars: null, downloads: 0, attestations: 0 };
  const second: KnownMod = { ...first, sha256: "b".repeat(64), manifest: { ...base, summary: "Second" } };
  const key = modSelectionKey(first);
  assert.equal(catalogReleases(compatibleReleases([first, second], "zv902", "1.0.1600"), { [key]: modVariantKey(second) })[0].sha256, second.sha256);
  const incompatible = { ...first, manifest: { ...base, platforms: { zv902: "^2.0.0" } } };
  const deps = { locals: [], platform: "zv902", firmware: "1.0.1600", showAlpha: false, allowUntrusted: false, listKnownMods: async () => [incompatible, second],
    currentBundle: () => null, installedSnapshot: async () => null,
    loadBundle: async (): Promise<Bundle> => ({ source: "local", files: new Map(), meta: {
      schema: 1, name: "tinkerglass", version: "0.1.0", sdk: "1.0.0", runtime: { files: [] }, mods: [],
    } }) };
  const target = { kind: "remote" as const, source: source.url, tag: first.tag, id: first.id };
  assert.equal((await loadModDetails(target, deps)).digest, second.sha256);
  const withInstalled = { ...deps, installedSnapshot: async () => ({ mods: [{ id: "alpha", version: "1.0.0",
    release: { identity: { source: source.url, tag: second.tag, sha256: second.sha256 } } }] }) as never };
  assert.deepEqual((await loadModDetails(target, withInstalled)).installedVariants, [modVariantKey(second)]);
  const offline = await loadModDetails(target, { ...deps, installedSnapshot: async () => { throw new Error("offline"); } });
  assert.equal(offline.installedVariants, undefined);
  assert.equal(offline.installedError, "offline");
  assert.equal((await loadModDetails({ ...target, sha256: first.sha256 }, deps)).digest, first.sha256);
  const all = await loadModDetails({ ...target, sha256: second.sha256 }, { ...deps, listKnownMods: async () => [first, second] });
  assert.deepEqual(all.versions?.map((version) => version.sha256), [first.sha256, second.sha256]);
  await assert.rejects(loadModDetails({ ...target, sha256: "c".repeat(64) }, deps), /not in the marketplace/);
  const other = { ...second, id: "beta", manifest: manifest("beta", second.version), sha256: "c".repeat(64) };
  const multi = { ...deps, listKnownMods: async () => [first, second, other] };
  const unqualified = await loadModDetails({ kind: "remote", source: source.url, tag: first.tag }, multi);
  assert.equal(unqualified.id, "alpha");
  assert.deepEqual(unqualified.versions?.map((version) => version.sha256), [first.sha256, second.sha256]);
  const otherDetails = await loadModDetails({ kind: "remote", source: source.url, tag: first.tag, sha256: other.sha256 }, multi);
  assert.equal(otherDetails.id, "beta");
  assert.deepEqual(otherDetails.versions?.map((version) => version.sha256), [other.sha256]);
});

test("mod details resolve the exact source, checkout, or installed version", async () => {
  const local = manifest("alpha", "1.0.0");
  const released = manifest("alpha", "2.0.0", { description: "Released" });
  const source = modSource("https://github.com/owner/example");
  const mod: KnownMod = { source, tag: "v2.0.0", sha256: "a".repeat(64), id: "alpha",
    name: released.name, version: released.version, summary: released.summary, manifest: released, stars: 4, downloads: 3, attestations: 0 };
  const older: KnownMod = { ...mod, tag: "v1.0.0", version: local.version, manifest: local };
  const incompatible: KnownMod = { ...mod, tag: "v3.0.0", version: "3.0.0",
    manifest: manifest("alpha", "3.0.0", { platforms: { zv902: "^2.0.0" } }) };
  const bundle: Bundle = { source: "local", files: new Map(), meta: {
    schema: 1, name: "tinkerglass", version: "0.1.0", sdk: "1.0.0", runtime: { files: [] }, mods: [{ manifest: local, files: [] }],
  } };
  let snapshot: InstalledMods | null = { dir: "test", version: "1.0.0", mods: [
    { id: "alpha", version: "1.0.0", release: null },
  ] };
  const deps = { locals: [{ id: "alpha", directory: "checkout-name" }], platform: "zv902", firmware: "1.0.1600", showAlpha: false, allowUntrusted: false,
    listKnownMods: async () => [incompatible, mod, older], loadBundle: async () => bundle,
    currentBundle: () => bundle, installedSnapshot: async () => snapshot };
  assert.equal((await loadModDetails({ kind: "remote", source: source.url }, deps)).manifest.version, "2.0.0");
  const noBundle = { ...deps, loadBundle: async (): Promise<Bundle> => { throw new Error("bundle unavailable"); } };
  assert.equal((await loadModDetails({ kind: "remote", source: source.url }, noBundle)).manifest.version, "2.0.0");
  await assert.rejects(loadModDetails({ kind: "local", directory: "checkout-name" }, noBundle), /bundle unavailable/);
  assert.equal((await loadModDetails({ kind: "remote", source: source.url }, { ...deps, firmware: "" })).manifest.version, "3.0.0");
  assert.equal((await loadModDetails({ kind: "remote", source: source.url, tag: "v2.0.0" }, deps)).tag, "v2.0.0");
  const oldDetails = await loadModDetails({ kind: "remote", source: source.url, tag: "v1.0.0" }, deps);
  assert.equal(oldDetails.manifest.version, "1.0.0");
  assert.deepEqual(oldDetails.versions?.map(({ tag }) => tag), ["v2.0.0", "v1.0.0"]);
  const otherDetails = await loadModDetails({ kind: "remote", source: source.url, tag: "v3.0.0" }, deps);
  assert.equal(otherDetails.manifest.version, "3.0.0");
  assert.deepEqual(otherDetails.versions?.map(({ tag }) => tag), ["v2.0.0", "v1.0.0"]);
  await assert.rejects(loadModDetails({ kind: "remote", source: source.url, tag: "v4.0.0" }, deps), /not in the marketplace/);
  assert.equal((await loadModDetails({ kind: "local", directory: "checkout-name" }, deps)).manifest.version, "1.0.0");
  assert.equal((await loadModDetails({ kind: "installed", id: "alpha" }, deps)).manifest.version, "1.0.0");
  await assert.rejects(loadModDetails({ kind: "remote", source: "https://github.com/other/example" }, deps), /not in the marketplace/);
  await assert.rejects(loadModDetails({ kind: "local", directory: "alpha" }, deps), /not available/);
  const rootDeps = { ...deps, locals: [{ id: "alpha", directory: "" }] };
  assert.equal((await loadModDetails({ kind: "local", directory: "" }, rootDeps)).manifest.version, "1.0.0");
  snapshot = { ...snapshot, mods: [{ id: "alpha", version: "2.0.0", release: {
    manifest: released, files: [], identity: { schema: 1, source: source.url, tag: "v2.0.0",
      releaseId: 1, assetId: 2, sha256: mod.sha256 },
  } }] };
  const installed = await loadModDetails({ kind: "installed", id: "alpha" }, deps);
  assert.equal(installed.manifest.version, "2.0.0");
  assert.equal(installed.tag, "v2.0.0");
  snapshot = { ...snapshot, mods: [{ id: "alpha", version: "2.0.0", release: null }] };
  await assert.rejects(loadModDetails({ kind: "installed", id: "alpha" }, deps), /No metadata/);
  snapshot = null;
  await assert.rejects(loadModDetails({ kind: "installed", id: "alpha" }, deps), /not installed/);
});

test("review warns for unverified releases and local archives, not verified releases or removals", () => {
  const local = manifest("alpha", "1.0.0", { maturity: "alpha" });
  const remote = manifest("beta", "1.0.0");
  const zip = manifest("gamma", "1.0.0", { maturity: "beta" });
  const identity = { schema: 1 as const, source: "https://github.com/owner/example", tag: "v1.0.0", releaseId: 1, assetId: 2, sha256: "a".repeat(64) };
  const prepared = {
    plan: { mods: [local, remote, zip].map((item) => ({ manifest: item, files: [] })) },
    changes: [
      { id: "alpha", action: "add-local", from: null, to: { version: "1.0.0", identity: null, capabilities: [] } },
      { id: "beta", action: "keep", from: null, to: { version: "1.0.0", identity, capabilities: [] } },
      { id: "gamma", action: "add", from: null, to: { version: "1.0.0", identity: null, localSha256: "b".repeat(64), capabilities: [], panel: false } },
      { id: "removed", action: "remove", from: { version: "1.0.0", identity }, to: null },
    ],
  } satisfies Parameters<typeof reviewWarnings>[0];
  assert.deepEqual(reviewWarnings(prepared).untrusted, ["beta", "gamma"]);
  const result = reviewWarnings(prepared, ["beta", "gamma"]);
  assert.deepEqual(result.untrusted, ["gamma"]);
  assert.deepEqual(result.experimental, ["alpha", "gamma"]);
});

test("the plan says what happens to tinkerglass itself", () => {
  assert.equal(platformAction(null, "0.3.0"), "install");
  assert.equal(platformAction("0.3.0", "0.3.0"), "keep");
  assert.equal(platformAction("0.2.0", "0.3.0"), "update");
  assert.equal(platformAction("0.3.0", "0.2.0", true), "downgrade");
  assert.equal(platformAction("0.3.0-dev-b", "0.3.0-dev-a"), "update", "the install flow decides what a downgrade is");
});

test("a mod update to an older version is shown as a downgrade", () => {
  const side = (version: string) => ({ version, identity: null, capabilities: [] });
  const change = (from: string, to: string) => ({ id: "alpha", action: "update" as const, from: side(from), to: side(to) });
  assert.equal(changeAction(change("1.2.0", "1.1.0")), "downgrade");
  assert.equal(changeAction(change("1.1.0", "1.2.0")), "update");
  assert.equal(changeAction(change("1.1.0", "1.1.0")), "update");
  assert.equal(changeAction({ id: "alpha", action: "keep", from: side("1.2.0"), to: side("1.1.0") }), "keep");
});

test("a card names its repository's owner unless it is the organization's", () => {
  const listed = (url: string) => ({ source: modSource(url), id: "analog" });
  assert.equal(sourceLabel(listed("https://github.com/tinkerglass-org/tinkerglass-mod-analog")), null);
  assert.equal(sourceLabel(listed("https://github.com/someone/tinkerglass-mod-analog")), "someone");
});

test("forks of a mod share one card showing the selected, else the organization's, repository", () => {
  const listed = (url: string, id = "analog") => ({ source: modSource(url), id });
  const org = listed("https://github.com/tinkerglass-org/tinkerglass-mod-analog");
  const fork = listed("https://github.com/someone/tinkerglass-mod-analog");
  const second = listed("https://github.com/another/analog");
  const other = listed("https://github.com/someone/tinkerglass-mod-sounds", "sounds");
  const mods = [fork, other, second, org];
  assert.deepEqual(mergeRepositories(mods, () => undefined), [org, other], "the first listed position, the organization's release");
  assert.deepEqual(mergeRepositories([fork, second], () => undefined), [fork], "no organization: the first listed");
  assert.deepEqual(mergeRepositories(mods, () => fork.source.url), [fork, other], "a preferred repository wins");
  assert.deepEqual(mergeRepositories(mods, () => "https://github.com/gone/analog"), [org, other], "unless it no longer lists the mod");
  assert.deepEqual(repositoryOptions(mods, "analog").map((option) => option.label),
    ["tinkerglass-org/tinkerglass-mod-analog", "another/analog", "someone/tinkerglass-mod-analog"]);
  assert.deepEqual(repositoryOptions(mods, "sounds").map((option) => option.value), [other.source.url]);
});

test("a release with the ID of a mod installed from another repository says what it replaces", () => {
  const source = modSource("https://github.com/someone/tinkerglass-mod-analog");
  const installed = (url: string) => [{ id: "analog", version: "0.4.1",
    release: { identity: { source: url, tag: "v0.4.1", sha256: "a".repeat(64) } } }] as never;
  assert.equal(replacedOwner({ source, id: "analog" }, installed("https://github.com/tinkerglass-org/tinkerglass-mod-analog")), "tinkerglass-org");
  assert.equal(replacedOwner({ source, id: "analog" }, installed(source.url)), null, "an update of the same mod replaces nothing else");
  assert.equal(replacedOwner({ source, id: "other" }, installed("https://github.com/tinkerglass-org/tinkerglass-mod-analog")), null);
  assert.equal(replacedOwner({ source, id: "analog" }, [{ id: "analog", version: "0.4.1" }] as never), null, "a legacy or local install has its own note");
});

test("untrusted marketplace releases are listed after the rest whatever the sort", () => {
  const remote = (id: string, owner: string, downloads: number, org: boolean): ListedMod => {
    const item = manifest(id, "1.0.0");
    return { kind: "remote", mod: { source: modSource(`https://github.com/${owner}/${id}`), tag: "v1.0.0", sha256: "a".repeat(64), id,
      name: id, version: item.version, summary: item.summary, manifest: item, stars: null, downloads, attestations: 1,
      trust: { provenance: true, org, maintainer: false } } };
  };
  const mods = [remote("alpha", "someone", 900, false), remote("beta", "tinkerglass-org", 5, true),
    { kind: "local", mod: { id: "gamma", directory: "gamma", manifest: manifest("gamma", "1.0.0") } } as ListedMod,
    remote("delta", "tinkerglass-org", 50, true)];
  assert.deepEqual(filterMods(mods, "", "all", "all", "name").map((item) => item.mod.id), ["beta", "delta", "gamma", "alpha"]);
  assert.deepEqual(filterMods(mods, "", "all", "all", "downloads").map((item) => item.mod.id), ["delta", "beta", "gamma", "alpha"]);
  assert.deepEqual(mods.map(isUntrustedItem), [true, false, false, false], "a local checkout is the user's own, not untrusted");
  assert.deepEqual(filterMods(mods, "", "all", "all", "name", "all", "all", () => false).map((item) => item.mod.id),
    ["alpha", "beta", "delta", "gamma"], "a card showing its local checkout is not grouped as untrusted");
});
