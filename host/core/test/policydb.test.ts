// The SELinux policy patcher (permissive.ts builds on this): a synthetic kernel policydb built
// byte by byte here (never a firmware file) and the rules it must add or merge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { patchPolicyPermissive, readPolicydb } from "../src/policydb.ts";

const enc = new TextEncoder();

/** Growable little-endian buffer with the policydb's write primitives (write.c's field order).
 *  Every part is pushed as raw bytes: a typed-array set() into a Uint8Array converts per element. */
class Buf {
  private parts: Uint8Array[] = [];
  u8s(...v: number[]) { this.parts.push(Uint8Array.from(v)); return this; }
  u16s(...v: number[]) { this.parts.push(new Uint8Array(Uint16Array.from(v).buffer)); return this; }
  u32s(...v: number[]) { this.parts.push(new Uint8Array(Uint32Array.from(v).buffer)); return this; }
  u64(v: bigint) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); this.parts.push(b); return this; }
  str(s: string) { this.parts.push(enc.encode(s)); return this; }
  /** [u32 length][u32 values…][name]: a datum's fixed integers come before its name. */
  symbol(name: string, ...values: number[]) { this.u32s(name.length, ...values).str(name); return this; }
  out(): Uint8Array {
    const n = this.parts.reduce((a, p) => a + p.length, 0);
    const b = new Uint8Array(n);
    let at = 0;
    for (const p of this.parts) { b.set(p, at); at += p.length; }
    return b;
  }
}

function bitmap(b: Buf, bits: number[]): void {
  const nodes = new Map<number, bigint>();
  for (const bit of bits) nodes.set(bit - (bit % 64), (nodes.get(bit - (bit % 64)) ?? 0n) | (1n << BigInt(bit % 64)));
  const starts = [...nodes.keys()].sort((a, z) => a - z);
  b.u32s(64, bits.length ? starts.at(-1)! + 64 : 0, starts.length);
  for (const s of starts) { b.u32s(s); b.u64(nodes.get(s)!); }
}

/** The permission tables the classes below use, so expected masks come from the same numbers. */
const COMMON_FILE: Record<string, number> = { read: 1, write: 2 };
const SECURITY: Record<string, number> = { compute_av: 1, setenforce: 8 };
const FILE: Record<string, number> = { getattr: 5, open: 26 };
const DIR: Record<string, number> = { getattr: 5, search: 23, open: 25 };
const TYPES = ["kernel", "su", "init", "filler_a", "filler_b", "selinuxfs"];
const ids = Object.fromEntries(TYPES.map((t, i) => [t, i + 1])) as Record<string, number>;

const mask = (perms: string[], table: Record<string, number>) =>
  perms.reduce((m, p) => m | (1 << (table[p] - 1)), 0);

/** One class datum: its own perms over the common file's, no validatetrans. */
function clazz(
  b: Buf,
  name: string,
  value: number,
  own: Record<string, number>,
  common: boolean,
  constraintVersion?: number,
) {
  const all = { ...(common ? COMMON_FILE : {}), ...own };
  b.u32s(name.length, common ? "file".length : 0, value, Object.keys(all).length, Object.keys(all).length, constraintVersion ? 1 : 0);
  b.str(name);
  if (common) b.str("file");
  for (const [p, v] of Object.entries(all)) b.symbol(p, v);
  if (constraintVersion !== undefined) {
    b.u32s(1, 1);                 // permissions covered, one expression
    b.u32s(5, 0, 0);              // CEXPR_NAMES, attr, op
    bitmap(b, [1]);               // the name set
    if (constraintVersion >= 29) {
      bitmap(b, [1]);             // type-set types
      bitmap(b, []);              // type-set negated types
      b.u32s(0);                  // type-set flags
    }
  }
  b.u32s(0);              // validatetrans count
  b.u32s(0, 0, 0, 0);     // default user, role, range, type
}

/** The minimum kernel policy the patcher parses: real types and classes, one xperms entry. */
function policy(file = FILE, opts: { version?: number; constraintVersion?: number } = {}): Uint8Array {
  const version = opts.version ?? 30;
  const b = new Buf();
  b.u32s(0xf97cff8c, 8).str("SE Linux").u32s(version, 1, 8, 7);
  bitmap(b, [0, 1, 2]);           // policy capabilities
  bitmap(b, []);                  // permissive map: empty

  b.u32s(1, 1);                   // commons: file, with COMMON_FILE
  b.u32s("file".length, 1, 2, 2).str("file");
  for (const [p, v] of Object.entries(COMMON_FILE)) b.symbol(p, v);

  b.u32s(3, 3);                   // classes: security, file, dir
  clazz(b, "security", 1, SECURITY, false, opts.constraintVersion);
  clazz(b, "file", 7, file, true);
  clazz(b, "dir", 8, DIR, true);

  b.u32s(1, 1);                   // roles: one, with a type bitmap
  b.symbol("r", 1, 0);
  bitmap(b, []);
  bitmap(b, [1]);

  b.u32s(TYPES.length, TYPES.length); // types: names last, one an attribute
  TYPES.forEach((t, i) => b.u32s(t.length, i + 1, i === 2 ? 0x10 : 0, 0).str(t));

  b.u32s(1, 1);                   // users: one, empty MLS range and a level
  b.symbol("u", 1, 0);
  bitmap(b, [1]);
  b.u32s(1, 1);                   // range: one level, its sensitivity
  bitmap(b, []);
  b.u32s(1); bitmap(b, []);

  b.u32s(0, 0);                   // booleans: none
  b.u32s(1, 1);                   // levels: s0
  b.symbol("s0", 0).u32s(1);
  bitmap(b, []);
  b.u32s(0, 0);                   // categories: none

  b.u32s(3);                      // avtab: xperms (skipped), a stock su->kernel:security rule, filler
  b.u16s(ids.su, ids.filler_a, 7, 0x0100).u8s(2, 1).u32s(0, 0, 0, 0, 0, 0, 0, 0);
  b.u16s(ids.su, ids.kernel, 1, 0x0001).u32s(0x40);
  b.u16s(ids.filler_a, ids.filler_b, 8, 0x0001).u32s(0xff);

  b.u32s(1, 1, 1);                // trailing section the patcher never reads
  return b.out();
}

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
