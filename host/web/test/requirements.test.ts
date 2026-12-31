import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bundle } from "../../core/src/bundle.ts";
import type { InstalledMod } from "../../core/src/mod/installed.ts";
import type { Manifest } from "../../core/src/mod/manifest.ts";
import { resolveSelection } from "../../core/src/plan.ts";
import type { KnownMod } from "../../core/src/mod/proxy.ts";
import { modSource } from "../../core/src/mod/source.ts";
import { cardOutcome, pendingChanges, pendingText, staysOn } from "../src/lib/pending.ts";
import { builtInMods, coreModules } from "../src/lib/mod-catalog.ts";
import { fittingUpdates, resolveNeeds, updateReason, withoutMod, type NeedsInput } from "../src/lib/requirements.ts";

// one-letter IDs, for short: no real manifest has them
const manifest = (id: string, version: string, extra: object = {}): Manifest => ({
  schema: 3, id, name: id.toUpperCase(), summary: "A useful mod", version, sdk: "^1.0.0", platforms: { zv902: "^1.0.0" }, ...extra,
});
const release = (id: string, version: string, extra: object = {}, owner = "owner", digest = "a"): KnownMod => ({
  source: modSource(`https://github.com/${owner}/${id}`), tag: `v${version}`, sha256: digest.repeat(64), id, name: id.toUpperCase(),
  summary: "", version, manifest: manifest(id, version, extra), downloads: 0, stars: null,
});
const on = (mod: KnownMod): InstalledMod => ({
  id: mod.id, version: mod.version, release: { manifest: mod.manifest, files: [],
    identity: { schema: 1, source: mod.source.url, tag: mod.tag, releaseId: 1, assetId: 1, sha256: mod.sha256 } },
});
const needs = (...ids: string[]) => ({ requires: Object.fromEntries(ids.map((id) => id.split("@")).map(([id, range = "*"]) => [id, range])) });
const core = [{ ...manifest("core.display", "1.3.0"), name: "core.display" }];

/** The needs of a selection; whether it is blocked is what the check says about the mods it ends with. */
function resolve(input: Partial<NeedsInput>, builtIn?: ReadonlyMap<string, string>) {
  const all: NeedsInput = { installed: [], selectedMods: [], selectedLocal: [], locals: [], remove: [], files: [], choices: [], core, ...input };
  const result = resolveNeeds(all);
  const kept = all.installed.filter((own) => own.release && !result.remove.includes(own.id) && !result.selectedMods.some(({ id }) => id === own.id));
  const manifests = [...all.core ?? [], ...[...result.selectedMods.map((mod) => mod.manifest), ...kept.map((own) => own.release!.manifest)].filter(({ id }) => !builtIn?.has(id))];
  const bundle = { meta: { sdk: "1.0.0", mods: manifests.map((manifest) => ({ manifest, files: [] })) } } as unknown as Bundle;
  const check = () => resolveSelection(bundle, manifests.map(({ id }) => id), "01.00.1600", "zv902");
  if (!all.files.length && !all.selectedLocal.length) {
    if (result.blocked) assert.throws(check, "blocked, but the check would pass");
    else check();
  }
  const lines = pendingChanges({ ...all, selectedMods: result.selectedMods, remove: result.remove, addedFor: result.addedFor, builtIn });
  return {
    ...result, lines,
    texts: lines.map((line) => `${line.id}: ${pendingText(line)}`),
    locked: Object.fromEntries(result.lockedBy),
    said: result.problems.map(({ title, fixes }) => [title, ...fixes.map(({ label }) => label)]),
  };
}

test("a selection that needs nothing stays the same object", () => {
  const selectedMods = [release("a", "1.0.0", needs("core.display@^1.0.0"))], remove = ["z"];
  const result = resolve({ selectedMods, remove });
  assert.equal(result.selectedMods, selectedMods);
  assert.equal(result.remove, remove);
  assert.deepEqual([result.locked, result.problems, result.blocked], [{}, [], false]);
});

test("what a mod needs is added with it, through others too, and goes with it", () => {
  const choices = [release("b", "2.0.0", needs("c")), release("b", "1.2.0", needs("c")), release("b", "1.1.0"), release("c", "1.0.0")];
  const a = release("a", "1.0.0", needs("b@^1.0.0"));
  const result = resolve({ choices, selectedMods: [a] });
  assert.deepEqual(result.texts, ["a: Add 1.0.0", "b: Add 1.2.0, needed by A", "c: Add 1.0.0, needed by B"]);
  assert.deepEqual(result.locked, { b: ["A"], c: ["B"] });
  assert.equal(cardOutcome("b", [], result.lines)?.label, "Will be added");
  assert.deepEqual(resolve({ choices }).texts, []);
  // chosen by the user as well: it stays without the mod that needs it
  const both = resolve({ choices, selectedMods: [a, choices[1]] });
  assert.deepEqual(both.locked, { b: ["A"], c: ["B"] });
  assert.deepEqual(both.texts.slice(0, 2), ["a: Add 1.0.0", "b: Add 1.2.0"]);
});

test("one release for all that need it", () => {
  const choices = [release("n", "0.5.0"), release("n", "0.3.1"), release("n", "0.2.0")];
  const wide = release("a", "1.0.0", needs("n@>=0.3.0 <1.0.0")), narrow = release("b", "1.0.0", needs("n@^0.3.0"));
  assert.deepEqual(resolve({ choices, selectedMods: [wide] }).texts, ["a: Add 1.0.0", "n: Add 0.5.0, needed by A"]);
  assert.deepEqual(resolve({ choices, selectedMods: [wide, narrow] }).texts[2], "n: Add 0.3.1, needed by A, B");
  const none = resolve({ choices, selectedMods: [narrow, release("c", "1.0.0", needs("n@^0.5.0"))] });
  assert.deepEqual(none.said, [["B needs N ^0.3.0.", "Switch off B"], ["C needs N ^0.5.0.", "Switch off C"]]);
});

test("nothing is added where the user has to choose, or from a release that may not be installed", () => {
  const selectedMods = [release("a", "1.0.0", needs("b"))];
  const said = (choices: NeedsInput["choices"]) => {
    const result = resolve({ selectedMods, choices });
    assert.equal(result.blocked, true);
    assert.deepEqual(result.selectedMods, selectedMods);
    return result.problems.map(({ title, text }) => `${title} ${text}`);
  };
  const missing = ["A needs B. The list has no version of it that can be added."];
  const several = ["A needs B. It is offered in several places or builds: switch on the one you want."];
  assert.deepEqual(said([]), ["A needs b. The list has no version of it that can be added."]);
  assert.deepEqual(said([{ ...release("b", "1.0.0"), yanked: "" }]), missing);
  assert.deepEqual(said([release("b", "1.0.0-rc.1")]), missing, "the check refuses prereleases");
  assert.deepEqual(said([release("b", "1.0.0"), release("b", "0.9.0", {}, "other")]), several);
  assert.deepEqual(said([release("b", "1.0.0"), release("b", "1.0.0", {}, "owner", "b")]), several);
});

test("an installed mod whose update needs more", () => {
  const installed = [on(release("a", "1.0.0"))], update = release("a", "1.1.0", needs("b"));
  assert.deepEqual(resolve({ installed, selectedMods: [update], choices: [release("b", "1.0.0")] }).texts,
    ["a: Update 1.0.0 → 1.1.0", "b: Add 1.0.0, needed by A"]);
  const missing = resolve({ installed, selectedMods: [update] });
  assert.deepEqual(missing.said, [["A needs b.", "Keep A 1.0.0", "Switch off A"]]);
  assert.deepEqual(missing.problems[0].fixes, [{ label: "Keep A 1.0.0", keep: "a" }, { label: "Switch off A", off: ["a"] }]);
});

test("an installed mod that another one needs stays", () => {
  const installed = [on(release("a", "1.0.0", needs("b@^1.0.0"))), on(release("b", "1.0.0"))];
  assert.deepEqual(resolve({ installed }).locked, { b: ["A"] });
  const kept = resolve({ installed, remove: ["b"] });
  assert.deepEqual([kept.remove, kept.texts, kept.locked], [[], [], { b: ["A"] }]);
  assert.equal(staysOn("b", installed, kept.lines), true);
  assert.deepEqual(resolve({ installed, remove: ["b", "a"] }).texts, ["a: Remove 1.0.0", "b: Remove 1.0.0"]);
});

test("a needed mod installed at a version that does not fit", () => {
  const installed = [on(release("b", "1.0.0"))], selectedMods = [release("a", "1.0.0", needs("b@^2.0.0"))];
  const choices = [release("b", "2.1.0", {}, "other"), release("b", "2.0.0")];
  for (const remove of [[], ["b"]]) {
    const result = resolve({ installed, selectedMods, choices, remove });
    assert.deepEqual(result.texts, ["b: Update 1.0.0 → 2.0.0, needed by A", "a: Add 1.0.0"], "from its own repository only");
    assert.equal(cardOutcome("b", installed, result.lines)?.keep, undefined, "its update cannot be skipped");
  }
  assert.deepEqual(resolve({ installed, selectedMods, choices: choices.slice(0, 1) }).said, [["A needs B ^2.0.0.", "Switch off A"]]);
  // the user's choice is not changed
  const own = [on(release("b", "2.0.0")), on(selectedMods[0])];
  assert.deepEqual(resolve({ installed: own, selectedMods: [release("b", "3.0.0")] }).said,
    [["A needs B ^2.0.0.", "Keep B 2.0.0", "Switch off A"]]);
  const local: InstalledMod = { id: "b", version: "1.0.0", release: null,
    local: { sha256: "c".repeat(64), meta: { schema: 1, sdk: "1.0.0", manifest: manifest("b", "1.0.0"), files: [] } } };
  assert.equal(resolveNeeds({ installed: [local], selectedMods, selectedLocal: [], locals: [], remove: [], files: [], choices, core }).blocked, true,
    "a local build is not replaced by itself");
});

test("mods that need each other", () => {
  const a = release("a", "1.0.0", needs("b")), b = release("b", "1.0.0", needs("a"));
  const added = resolve({ selectedMods: [a], choices: [a, b] });
  assert.deepEqual([added.texts, added.locked], [["a: Add 1.0.0", "b: Add 1.0.0, needed by A"], { b: ["A"] }]);
  const installed = [on(a), on(b)];
  assert.deepEqual(resolve({ installed }).locked, {}, "either can be the first to go");
  assert.deepEqual(resolve({ installed, remove: ["a"] }).locked, { a: ["B"] });
  assert.deepEqual(resolve({ installed, remove: ["a", "b"] }).texts, ["a: Remove 1.0.0", "b: Remove 1.0.0"]);
  // the added mod's own needs rule it out again
  const undoing = [release("c", "2.0.0", needs("d")), release("c", "1.0.0"), release("d", "1.0.0", needs("c@<2.0.0"))];
  assert.deepEqual(resolve({ selectedMods: [release("a", "1.0.0", needs("c"))], choices: undoing }).texts, ["a: Add 1.0.0", "c: Add 1.0.0, needed by A"]);
  // p at 1 needs q, which needs p at 2, which does not need q
  const p = release("p", "1.0.0", needs("q"));
  resolve({ installed: [on(p)], remove: ["p"], selectedMods: [release("a", "1.0.0", needs("p"))],
    choices: [release("p", "2.0.0"), release("q", "1.0.0", needs("p@^2.0.0"))] });
});

test("a core module is never something to switch", () => {
  const result = resolve({ selectedMods: [release("a", "1.0.0", needs("core.display@^2.0.0", "core.none"))] });
  assert.deepEqual(result.said, [["A needs core.display ^2.0.0.", "Switch off A"], ["A needs core.none.", "Switch off A"]]);
  assert.equal(result.problems[0].text, "This tinkerglass has 1.3.0.");
  assert.deepEqual(result.locked, {});
  assert.equal(resolveNeeds({ installed: [], selectedMods: result.selectedMods, selectedLocal: [], locals: [], remove: [], files: [], choices: [], core: null }).blocked,
    false, "tinkerglass' build is not loaded: the check tells");
});

test("mods that cannot be together", () => {
  const a = release("a", "1.0.0", { conflicts: { b: "<2.0.0" } }), b = release("b", "1.0.0", { conflicts: { a: "*" } });
  const both = resolve({ selectedMods: [a, b] });
  assert.deepEqual(both.said, [["A and B can't be on the goggles together.", "Switch off A", "Switch off B"]]);
  assert.equal(resolve({ selectedMods: [a, release("b", "2.0.0")] }).blocked, false, "outside the range");
  // the update brought it: going without is a way out
  assert.deepEqual(resolve({ installed: [on(release("a", "0.9.0")), on(release("b", "1.0.0"))], selectedMods: [a] }).said[0].slice(1),
    ["Keep A 0.9.0", "Switch off A", "Switch off B"]);
  // an added mod goes with the one that needs it
  const added = resolve({ selectedMods: [a, release("c", "1.0.0", needs("b"))], choices: [release("b", "1.0.0")] });
  assert.deepEqual(added.problems[0].fixes[1], { label: "Switch off B and C", off: ["b", "c"] });
});

test("mods with the same name are told apart by their IDs", () => {
  const same = (mod: KnownMod): KnownMod => ({ ...mod, name: "Same", manifest: { ...mod.manifest, name: "Same" } });
  const a = same(release("a", "1.0.0", { conflicts: { b: "*" } })), b = same(release("b", "1.0.0"));
  assert.deepEqual(resolve({ selectedMods: [a, b] }).said,
    [["Same (a) and Same (b) can't be on the goggles together.", "Switch off Same (a)", "Switch off Same (b)"]]);
  const c = release("c", "1.0.0");
  assert.deepEqual(resolve({ selectedMods: [same(release("a", "1.0.0", needs("c"))), same(release("b", "1.0.0", needs("c"))), c] }).locked,
    { c: ["Same (a)", "Same (b)"] });
});

test("a ZIP file may bring what is missing: nothing is added, and the check decides", () => {
  const result = resolve({ selectedMods: [release("a", "1.0.0", needs("b"))], choices: [release("b", "1.0.0")], files: [{}] });
  assert.deepEqual([result.selectedMods.length, result.problems.length, result.blocked], [1, 1, false]);
});

/** the updates included by themselves, whatever order they come in; and why the others are not */
function included(installed: KnownMod[], updates: KnownMod[], more: Partial<NeedsInput> = {}) {
  const base: NeedsInput = { installed: installed.map(on), selectedMods: [], selectedLocal: [], locals: [], remove: [], files: [], choices: updates, core, ...more };
  const fitting = fittingUpdates(updates, base), ids = fitting.map(({ id }) => id).sort();
  assert.deepEqual(fittingUpdates(updates.toReversed(), base).map(({ id }) => id).sort(), ids);
  const selected = { ...base, selectedMods: [...base.selectedMods, ...fitting] };
  assert.deepEqual(resolveNeeds(selected).problems.map(({ key }) => key), resolveNeeds(base).problems.map(({ key }) => key));
  return [ids, updates.filter((mod) => !fitting.includes(mod)).map((mod) => `${mod.id}: ${updateReason(mod, selected)}`)];
}

test("an update that breaks another mod is not included by itself", () => {
  const vpn = release("vpn", "1.0.0", needs("net@^0.3.0")), net = release("net", "0.3.0"), other = release("other", "1.0.0");
  const updates = [release("net", "0.5.0"), release("other", "1.1.0")];
  assert.deepEqual(included([vpn, net, other], updates), [["other"], ["net: VPN needs ^0.3.0"]]);
  assert.deepEqual(included([vpn, net, other], updates, { choices: [...updates, release("net", "0.3.5")] })[0], ["other"], "nor another version of it");
  assert.deepEqual(included([release("a", "1.0.0")], [release("a", "1.1.0", needs("core.display@^2.0.0"))]), [[], ["a: it needs core.display ^2.0.0"]]);
});

test("updates that only work together are both included", () => {
  const installed = [release("vpn", "1.0.0", needs("net@^0.3.0")), release("net", "0.3.0"), release("x", "1.0.0", needs("y@^1.0.0")), release("y", "1.0.0")];
  const updates = [release("net", "0.5.0"), release("vpn", "1.1.0", needs("net@>=0.3.0")), release("y", "2.0.0")];
  assert.deepEqual(included(installed, updates), [["net", "vpn"], ["y: X needs ^1.0.0"]]);
  // still so when a third update has a part in it
  const third = [...updates, release("z", "2.0.0", { conflicts: { vpn: ">=1.1.0", net: ">=0.5.0" } })];
  assert.deepEqual(included([...installed, release("z", "1.0.0")], third), [["net", "vpn"], ["y: X needs ^1.0.0", "z: it can't be together with VPN"]]);
});

test("a conflict that an update brings", () => {
  const installed = [release("a", "1.0.0"), release("b", "1.0.0")];
  assert.deepEqual(included(installed, [release("a", "2.0.0", { conflicts: { b: "*" } })]), [[], ["a: it can't be together with B"]]);
  assert.deepEqual(included(installed, [release("b", "2.0.0", { conflicts: { a: ">=2.0.0" } }), release("a", "2.0.0")]),
    [["a"], ["b: it can't be together with A"]], "one of the two, the same whatever the order");
});

test("a problem from before keeps no update out", () => {
  const installed = [release("a", "1.0.0", needs("gone")), release("b", "1.0.0", { conflicts: { c: "*" } }), release("c", "1.0.0")];
  assert.deepEqual(included(installed, [release("a", "1.1.0", needs("gone")), release("c", "1.1.0")]), [["a", "c"], []]);
});

test("an update that needs a mod that was switched off does not bring it back", () => {
  const a = release("a", "1.0.0"), b = release("b", "1.0.0"), next = release("a", "1.1.0", needs("b"));
  assert.deepEqual(included([a, b], [next], { remove: ["b"] }), [[], ["a: it needs B, which you switched off"]]);
  assert.deepEqual(included([a, b], [next]), [["a"], []]);
  const c = release("c", "1.0.0", needs("b")), through = release("a", "1.1.0", needs("c"));
  assert.deepEqual(included([a, b], [through], { remove: ["b"], choices: [through, c] })[0], [], "through another mod");
  const newer = release("b", "2.0.0"), wants = release("a", "1.1.0", needs("b@^2.0.0"));
  assert.deepEqual(included([a, b], [wants], { remove: ["b"], choices: [wants, newer] })[0], [], "another release of it");
  assert.deepEqual(resolve({ installed: [on(a), on(b)], selectedMods: [next], remove: ["b"] }).remove, [], "the user may choose it");
  const d = release("d", "1.0.0");
  assert.deepEqual(included([a, b, d], [release("d", "1.1.0")], { remove: ["b"], selectedMods: [next] })[0], ["d"], "needed before");
});

test("an included update brings new mods, but changes no other installed one", () => {
  const a = release("a", "1.1.0", needs("b@^2.0.0")), b = release("b", "2.0.0");
  assert.deepEqual(included([release("a", "1.0.0")], [a], { choices: [a, b] }), [["a"], []]);
  // b is held at 1.0.0, so its update is not among them
  assert.deepEqual(included([release("a", "1.0.0"), release("b", "1.0.0")], [a], { choices: [a, b] }), [[], ["a: it needs B ^2.0.0"]]);
});

/** the selection without this mod, which goes through the check and does not bring it back */
function without(id: string, input: Partial<NeedsInput>) {
  const all: NeedsInput = { installed: [], selectedMods: [], selectedLocal: [], locals: [], remove: [], files: [], choices: [], core, ...input };
  const { off, kept, ...selection } = withoutMod(id, all), result = resolve({ ...all, ...selection });
  assert.ok(![...result.selectedMods].some((mod) => mod.id === id), `${id} comes back`);
  assert.ok(result.remove.includes(id) || !all.installed.some((mod) => mod.id === id), `${id} stays`);
  assert.equal(result.blocked, false);
  return { selected: selection.selectedMods.map((mod) => `${mod.id} ${mod.version}`), remove: selection.remove, off: off.map(({ name }) => name), kept: kept.map(({ name }) => name) };
}

test("without a mod: it is not selected or, installed, removed, and the rest stays as chosen", () => {
  const a = release("a", "1.0.0"), b = release("b", "1.0.0");
  assert.deepEqual(without("a", { selectedMods: [a, b], remove: ["c"], installed: [on(release("c", "1.0.0"))] }), { selected: ["b 1.0.0"], remove: ["c"], off: [], kept: [] });
  assert.deepEqual(without("a", { installed: [on(a)], selectedMods: [b] }), { selected: ["b 1.0.0"], remove: ["a"], off: [], kept: [] });
  // its update goes with it
  assert.deepEqual(without("a", { installed: [on(a)], selectedMods: [release("a", "1.1.0")] }), { selected: [], remove: ["a"], off: [], kept: [] });
  assert.deepEqual(without("a", { installed: [on(a)], remove: ["a"] }).remove, ["a"], "once");
});

test("without a mod, those that need it are off too, also through one that was only added for them", () => {
  const a = release("a", "1.0.0"), b = release("b", "1.0.0", needs("a")), c = release("c", "1.0.0", needs("b")), d = release("d", "1.0.0");
  assert.deepEqual(without("a", { installed: [a, b, c, d].map(on) }), { selected: [], remove: ["a", "b", "c"], off: ["B", "C"], kept: [] });
  assert.deepEqual(without("a", { selectedMods: [c, d], choices: [a, b, c, d] }), { selected: ["d 1.0.0"], remove: [], off: ["C"], kept: [] });
  const e = release("e", "1.0.0", needs("a"));
  assert.deepEqual(without("a", { selectedMods: [release("a", "1.0.0", needs("e")), e] }).off, ["E"], "mods that need each other");
});

test("without a mod that only a selected version needs, the installed version of the other stays", () => {
  const a = release("a", "1.0.0"), old = release("b", "1.0.0"), next = release("b", "2.0.0", needs("a"));
  assert.deepEqual(without("a", { installed: [on(a), on(old)], selectedMods: [next] }), { selected: [], remove: ["a"], off: [], kept: ["B"] });
  // c needs that version of b
  const c = release("c", "1.0.0", needs("b@^2.0.0"));
  assert.deepEqual(without("a", { installed: [on(a), on(old)], selectedMods: [c], choices: [next] }), { selected: [], remove: ["a"], off: ["C"], kept: [] });
  const both = release("b", "1.0.0", needs("a"));
  assert.deepEqual(without("a", { installed: [on(a), on(both)], selectedMods: [next] }), { selected: [], remove: ["a", "b"], off: ["B"], kept: [] });
});

test("the Network mod is not added for a mod that needs it where core.network provides it, and is where it does not", () => {
  const network = { ...manifest("core.network", "1.0.0", { platforms: { zv902: "1.0.1600" }, provides: { network: ">=0.3.0 <1.0.0" }, conflicts: { network: "*" } }), name: "Network" };
  const bundle = { meta: { mods: [...core, network].map((manifest) => ({ manifest, files: [] })) } } as unknown as Bundle;
  const choices = [release("network", "0.5.0"), release("network", "0.3.2")];
  const cast = release("cast", "0.8.0", needs("network@>=0.3.0 <1.0.0")), vpn = release("vpn", "0.1.1", needs("network@^0.3.0"));
  const inside = coreModules(bundle, "zv902", "01.00.1600"), builtIn = builtInMods(inside);

  const added = resolve({ core: inside, choices, selectedMods: [cast, vpn] }, builtIn);
  assert.deepEqual([added.texts, added.locked, added.said], [["cast: Add 0.8.0", "vpn: Add 0.1.1"], {}, []]);
  // the goggles have the mod: it becomes the built-in one, whatever was chosen for it, and nothing breaks
  const installed = [on(choices[1]), on(cast), on(vpn)];
  for (const more of [{}, { selectedMods: [choices[0]] }, { remove: ["network"] }]) {
    const update = resolve({ core: inside, choices, installed, ...more }, builtIn);
    assert.deepEqual([update.texts, update.locked, update.said, update.blocked],
      [["network: 0.3.2 is now part of tinkerglass; its settings stay"], {}, [], false]);
  }
  assert.deepEqual(resolve({ core: inside, choices, selectedMods: [release("new", "1.0.0", needs("network@^1.0.0"))] }, builtIn).said,
    [["NEW needs Network (core.network) ^1.0.0.", "Switch off NEW"]]);

  // an older tinkerglass, and this one on goggles that core.network is not for
  for (const without of [core, coreModules(bundle, "zv902", "01.00.1700")]) {
    assert.deepEqual(resolve({ core: without, choices, selectedMods: [cast] }, builtInMods(without)).texts, ["cast: Add 0.8.0", "network: Add 0.5.0, needed by CAST"]);
    assert.deepEqual(resolve({ core: without, choices, selectedMods: [cast, vpn] }, builtInMods(without)).texts[2], "network: Add 0.3.2, needed by CAST, VPN");
  }
});
