import assert from "node:assert/strict";
import { test } from "node:test";
import type { InstalledMod } from "../../core/src/mod/installed.ts";
import type { KnownMod } from "../../core/src/mod/proxy.ts";
import { modSource } from "../../core/src/mod/source.ts";
import { currentHolds, holdsAfter, HOLDS_KEY, readHolds, withoutHold, writeHolds } from "../src/lib/version-holds.ts";

const A = "https://github.com/owner-a/example", B = "https://github.com/owner-b/example";
const mod = (version: string, url = A, extra: Partial<KnownMod> = {}) =>
  ({ id: "example", version, tag: `v${version}`, sha256: "a".repeat(64), source: modSource(url), ...extra }) as KnownMod;
const installed = (version: string, source = A) =>
  ({ id: "example", version, release: { identity: { source } } }) as unknown as InstalledMod;
const key = `${A}\0example`;

test("holds are kept as text, and a store that is damaged or missing holds nothing", () => {
  const values = new Map<string, string>();
  const store = { getItem: (name: string) => values.get(name) ?? null, setItem: (name: string, value: string) => { values.set(name, value); } };
  assert.deepEqual(readHolds(store), {});
  writeHolds({ [key]: ["1.0.0"] }, store);
  assert.deepEqual([...values.keys()], [HOLDS_KEY]);
  assert.deepEqual(readHolds(store), { [key]: ["1.0.0"] });
  for (const [text, held] of [["{", {}], ["null", {}], ["[1]", {}], ['{"a":1,"b":["2.0.0"],"c":[1]}', { b: ["2.0.0"] }]] as const) {
    values.set(HOLDS_KEY, text);
    assert.deepEqual(readHolds(store), held, text);
  }
  const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
  assert.deepEqual(readHolds(broken), {});
  assert.doesNotThrow(() => writeHolds({}, broken));
});

test("only a hold of the installed version from the same repository counts", () => {
  const holds = { [key]: ["1.0.0"] };
  assert.deepEqual(currentHolds(holds, [installed("1.0.0")]), { [key]: "1.0.0" });
  assert.deepEqual(currentHolds(holds, [installed("1.1.0")]), {});
  assert.deepEqual(currentHolds(holds, [installed("1.0.0", B)]), {});
  assert.deepEqual(currentHolds(holds, [{ id: "example", version: "1.0.0", release: null }]), {}, "a local build has no updates to hold");
  assert.deepEqual(currentHolds(holds, []), {});
  assert.deepEqual(withoutHold({ ...holds, other: ["1.0.0"] }, mod("1.1.0"), [installed("1.0.0")]), { other: ["1.0.0"] });
});

test("two pairs of goggles do not drop each other's holds", () => {
  const choices = [mod("2.0.0"), mod("1.1.0"), mod("1.0.0")];
  const apply = (holds: Parameters<typeof holdsAfter>[0], version: string) => holdsAfter(holds, [mod(version)], choices, [{ id: "example", version }]);
  const both = apply(apply(apply({}, "1.0.0"), "1.1.0"), "1.1.0");
  assert.deepEqual(both, { [key]: ["1.0.0", "1.1.0"] });
  assert.deepEqual(currentHolds(both, [installed("1.0.0")]), { [key]: "1.0.0" });
  assert.deepEqual(currentHolds(both, [installed("1.1.0")]), { [key]: "1.1.0" });
  assert.deepEqual(withoutHold(both, mod("2.0.0"), [installed("1.1.0")]), { [key]: ["1.0.0"] });
  assert.equal(withoutHold(both, mod("2.0.0"), []), both);
});

test("an install holds the applied releases that have an update, once the goggles report them", () => {
  const choices = [mod("2.0.0"), mod("1.0.0"), mod("3.0.0", B)];
  const reported = [{ id: "example", version: "1.0.0" }];
  assert.deepEqual(holdsAfter({ other: ["1.0.0"] }, [mod("1.0.0")], choices, reported), { other: ["1.0.0"], [key]: ["1.0.0"] });
  assert.deepEqual(holdsAfter({}, [mod("1.0.0")], choices, [{ id: "example", version: "2.0.0" }]), {}, "rolled back");
  assert.deepEqual(holdsAfter({}, [mod("1.0.0")], choices, []), {});
  assert.deepEqual(holdsAfter({}, [mod("2.0.0")], choices, [{ id: "example", version: "2.0.0" }]), {}, "the newest is not held");
  assert.deepEqual(holdsAfter({}, [mod("1.0.0")], [mod("2.0.0", A, { yanked: "unsafe" })], reported), {}, "nothing to update to");
});
