// The SELinux policy patcher (permissive.ts builds on this): a synthetic kernel policydb built
// byte by byte here (never a firmware file) and the rules it must add or merge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { patchPolicyPermissive, readPolicydb } from "../src/policydb.ts";
import { Buf, COMMON_FILE, DIR, FILE, SECURITY, ids, mask, syntheticPolicy as policy } from "./policy.fixture.ts";

const maskOf = (file: Uint8Array, datum: number) => new DataView(file.buffer).getUint32(datum, true);

test("reads the symbols and locates the avtab", () => {
  const p = readPolicydb(policy());
  assert.equal(p.version, 30);
  assert.equal(p.classes.size, 3);
  assert.equal(p.classes.get("security")?.value, 1);
  assert.equal(p.classes.get("dir")?.perms.get("search"), 23);
  assert.equal(p.classes.get("file")?.perms.get("read"), 1); // the inherited common perm
  assert.equal(p.types.get("su"), ids.su);
  assert.equal(p.avtabCount, 3);
  assert.equal(p.entries.length, 2); // xperms excluded from the merge candidates
  assert.equal(p.avtabEnd, p.nelOffset + 4 + 42 + 12 + 12);
});

test("appends and merges the su rules with the right masks", () => {
  const stock = policy();
  const patched = patchPolicyPermissive(stock);
  const re = readPolicydb(patched);
  // the stock policy already has a su->kernel:security rule, so setenforce merges into it;
  // init's setenforce rule and the selinuxfs file and dir rules are appended
  assert.equal(re.avtabCount, 6);
  assert.equal(patched.length, stock.length + 3 * 12);
  const security = re.entries.filter((e) => e.source === ids.su && e.target === ids.kernel && e.klass === 1).map((e) => maskOf(patched, e.datum));
  assert.deepEqual(security, [0x40 | mask(["setenforce"], SECURITY)]);
  const last = re.entries.slice(-3).map((e) => ({
    target: [...re.types].find(([, v]) => v === e.target)?.[0],
    source: [...re.types].find(([, v]) => v === e.source)?.[0],
    klass: [...re.classes].find(([, c]) => c.value === e.klass)?.[0],
    mask: maskOf(patched, e.datum),
  }));
  assert.deepEqual(last, [
    { source: "init", target: "kernel", klass: "security", mask: mask(["setenforce"], SECURITY) },
    { target: "selinuxfs", source: "su", klass: "file", mask: mask(["open", "read", "write", "getattr"], { ...COMMON_FILE, ...FILE }) },
    { target: "selinuxfs", source: "su", klass: "dir", mask: mask(["search", "read", "open", "getattr"], { ...COMMON_FILE, ...DIR }) },
  ]);
  assert.equal(mask(["setenforce"], SECURITY), 0x80);
  // everything after the avtab (the trailing section) is byte-identical
  assert.deepEqual([...patched.slice(re.avtabEnd)], [...stock.slice(readPolicydb(stock).avtabEnd)]);
});

test("patching a patched policy merges instead of appending", () => {
  const once = patchPolicyPermissive(policy());
  const twice = patchPolicyPermissive(once);
  const re = readPolicydb(twice);
  assert.equal(re.avtabCount, 6, "no new entries on the second patch");
  const masks = re.entries.filter((e) => e.source === ids.su && e.target === ids.kernel && e.klass === 1)
    .map((e) => maskOf(twice, e.datum));
  assert.deepEqual(masks, [0x40 | 0x80], "setenforce merged into the stock rule, idempotently");
});

test("constraints read the type-set payload only from policy version 29", () => {
  for (const version of [28, 29]) {
    const p = readPolicydb(policy(FILE, { version, constraintVersion: version }));
    assert.equal(p.version, version);
    assert.equal(p.classes.get("security")?.perms.get("setenforce"), 8);
    assert.equal(p.avtabCount, 3);
  }
});

test("refuses what it cannot patch", () => {
  assert.throws(() => readPolicydb(new Buf().u32s(1, 1).out()), /bad magic/);
  const xen = policy();
  new DataView(xen.buffer).setUint32(16, 34, true);
  assert.throws(() => readPolicydb(xen), /version 34 is outside 28-33/);
  const { open: _, ...noOpen } = FILE;
  assert.throws(() => patchPolicyPermissive(policy(noOpen)), /class file has no permission open/);
  assert.throws(() => readPolicydb(policy().subarray(0, 200)), /truncated policy/);
});
