// Adds the rules that let `setenforce` through to a kernel binary SELinux policy (permissive.ts says
// why and loads it). It parses the policydb just far enough to find the symbol values and the rule
// table (avtab): the header, two ebitmaps and the eight symbol tables come before it. The avtab is a
// `u32 nel` and flat entries that every reader rehashes, so a new rule goes after the last entry; a
// rule that exists gets the permissions added to its mask. What follows the avtab is copied as is.
// Versions 28 through 33 share these layouts; anything else is refused rather than guessed at.

const POLICYDB_MAGIC = 0xf97cff8c;
/** The SELinux (not Xen) target. */
const POLICYDB_TARGET = "se linux";
/** The `specified` value of an allow rule. */
const AVTAB_ALLOWED = 0x0001;
/** Any of the AVTAB_XPERMS_* bits: those entries carry an extended-permissions payload. */
const AVTAB_XPERMS = 0x0f00;
/** The only constraint expression with a payload. */
const CEXPR_NAMES = 5;
const EBITMAP_MAPSIZE = 64;
/** An allow rule: its u16 key (source, target, class, specified) and u32 permission mask. */
const AVTAB_ENTRY_BYTES = 12;

/** su: the host's `setenforce 0` after a load. init: the boot rc's `write` to enforce. */
const PERMISSIVE_RULES = [
  { source: "su", target: "kernel", klass: "security", perms: ["setenforce"] },
  { source: "init", target: "kernel", klass: "security", perms: ["setenforce"] },
  { source: "su", target: "selinuxfs", klass: "file", perms: ["open", "read", "write", "getattr"] },
  { source: "su", target: "selinuxfs", klass: "dir", perms: ["search", "read", "open", "getattr"] },
] as const;

export interface PolicydbClass {
  value: number;
  /** permission name → its value; the avtab datum bit is `1 << (value - 1)`. */
  perms: Map<string, number>;
}

/** A rule of the avtab. */
export interface PolicydbEntry {
  source: number;
  target: number;
  klass: number;
  specified: number;
  /** offset of the entry's `u32` permission mask. */
  datum: number;
}

export interface Policydb {
  version: number;
  /** type and attribute names → the value the avtab keys use. */
  types: Map<string, number>;
  classes: Map<string, PolicydbClass>;
  /** offset of the avtab's `u32 nel` count. */
  nelOffset: number;
  /** offset just past the avtab's last entry; new entries go here. */
  avtabEnd: number;
  /** every non-xperms entry, in file order. */
  entries: ReadonlyArray<PolicydbEntry>;
  /** the avtab's own entry count, xperms included (what `nel` in the file counts). */
  avtabCount: number;
}

/** A little-endian cursor that throws the moment it leaves the buffer, so a bad parse cannot
 *  silently produce a wrong-but-loadable policy. */
class Cursor {
  off = 0;
  private readonly b: Uint8Array;
  private readonly view: DataView;
  constructor(b: Uint8Array) {
    this.b = b;
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }

  private take(n: number): number {
    const at = this.off;
    if (at + n > this.b.length) throw new Error(`truncated policy at 0x${at.toString(16)}`);
    this.off = at + n;
    return at;
  }

  u16(): number { return this.view.getUint16(this.take(2), true); }
  u32(): number { return this.view.getUint32(this.take(4), true); }
  /** Past `words` u32 values nothing here needs. */
  skip(words: number): void { this.take(4 * words); }
  raw(len: number): string {
    const a = this.take(len);
    return new TextDecoder().decode(this.b.subarray(a, a + len));
  }
}

/** One bitmap of the policydb: map size, high bit, node count, then a startbit + u64 map per node. */
function ebitmap(c: Cursor): void {
  const mapsize = c.u32();
  if (mapsize !== EBITMAP_MAPSIZE) throw new Error(`ebitmap map size ${mapsize}, expected ${EBITMAP_MAPSIZE}`);
  const highbit = c.u32();
  const count = c.u32();
  if (highbit && !count) throw new Error("ebitmap with bits but no nodes");
  if (highbit % EBITMAP_MAPSIZE !== 0) throw new Error(`ebitmap high bit ${highbit} is not map-size aligned`);
  for (let i = 0; i < count; i++) {
    const startbit = c.u32();
    if (startbit % EBITMAP_MAPSIZE !== 0 || (highbit && startbit > highbit - EBITMAP_MAPSIZE))
      throw new Error(`bad ebitmap node start bit ${startbit}`);
    c.skip(2); // the bits
  }
}

/** A symbol's name. Its length is the first integer of the entry, the name follows the last. */
function name(c: Cursor, len: number): string {
  if (len <= 0 || len > 4096) throw new Error(`bad symbol length ${len}`);
  return c.raw(len);
}

/** A permission table: `u32` length, `u32` value, then the name, per permission. */
function perms(c: Cursor, count: number): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const len = c.u32();
    const value = c.u32();
    out.set(name(c, len), value);
  }
  return out;
}

/** A constraint chain inside a class datum: per node the permission mask it covers and an
 *  expression count, then nodes of three u32 each, the NAMES ones followed by a type set (two
 *  bitmaps and flags). */
function constraints(c: Cursor, count: number): void {
  for (let i = 0; i < count; i++) {
    c.u32(); // the permissions the constraint covers
    const nexpr = c.u32();
    if (nexpr > 2048) throw new Error(`constraint with ${nexpr} expressions`);
    for (let j = 0; j < nexpr; j++) {
      const exprType = c.u32();
      c.skip(2); // attr, op
      if (exprType === CEXPR_NAMES) {
        ebitmap(c); // the name set
        ebitmap(c); // the type set's types
        ebitmap(c); // the type set's negated types
        c.u32();    // type set flags
      }
    }
  }
}

type Symbols = Pick<Policydb, "types" | "classes"> & { commons: Map<string, Map<string, number>> };

/** The symbol tables in file order: how to read one entry of each. */
const SYMBOL_TABLES: ReadonlyArray<(c: Cursor, out: Symbols) => void> = [
  function common(c, out) {
    const len = c.u32();
    c.u32(); // value
    c.u32(); // permission nprim
    const count = c.u32();
    out.commons.set(name(c, len), perms(c, count));
  },
  function klass(c, out) {
    const len = c.u32(), commonLen = c.u32(), value = c.u32();
    c.u32(); // permission nprim, common ones included
    const count = c.u32(), constraintCount = c.u32();
    const key = name(c, len), common = commonLen ? name(c, commonLen) : null;
    const inherited = common === null ? new Map<string, number>() : out.commons.get(common);
    if (!inherited) throw new Error(`class ${key} inherits unknown common ${common}`);
    out.classes.set(key, { value, perms: new Map([...inherited, ...perms(c, count)]) });
    constraints(c, constraintCount);
    constraints(c, c.u32()); // validatetrans
    c.skip(4); // default user, role, range, type
  },
  function role(c) {
    const len = c.u32();
    c.skip(2); // value, bounds
    name(c, len);
    ebitmap(c); // dominates
    ebitmap(c); // types
  },
  function type(c, out) {
    const len = c.u32(), value = c.u32();
    c.skip(2); // properties, bounds
    out.types.set(name(c, len), value);
  },
  function user(c) {
    const len = c.u32();
    c.skip(2); // value, bounds
    name(c, len);
    ebitmap(c); // roles
    const levels = c.u32(); // of the MLS range
    if (levels > 2) throw new Error(`MLS range with ${levels} levels`);
    c.skip(levels); // sensitivities
    ebitmap(c); // categories of the low level
    if (levels > 1) ebitmap(c);
    c.u32(); // default level: sensitivity
    ebitmap(c); // and categories
  },
  function bool(c) {
    c.skip(2); // value, state
    name(c, c.u32());
  },
  function level(c) {
    const len = c.u32();
    c.u32(); // is alias
    name(c, len);
    c.u32(); // sensitivity
    ebitmap(c); // categories
  },
  function category(c) {
    const len = c.u32();
    c.skip(2); // value, is alias
    name(c, len);
  },
];

function readSymbols(c: Cursor): Symbols {
  const out: Symbols = { commons: new Map(), classes: new Map(), types: new Map() };
  for (const read of SYMBOL_TABLES) {
    const nprim = c.u32(), nel = c.u32();
    if (nprim > 65535 || nel > 1_000_000) throw new Error(`symbol table ${read.name} counts ${nprim}/${nel}`);
    for (let i = 0; i < nel; i++) read(c, out);
  }
  return out;
}

/** Reads the symbols and locates the rule table. Throws on anything unexpected. */
export function readPolicydb(bytes: Uint8Array): Policydb {
  const c = new Cursor(bytes);
  if (c.u32() !== POLICYDB_MAGIC) throw new Error("not a kernel SELinux policy (bad magic)");
  if (c.raw(c.u32()).toLowerCase() !== POLICYDB_TARGET) throw new Error("policy target is not SELinux");
  const version = c.u32();
  if (version < 28 || version > 33) throw new Error(`policy version ${version} is outside 28-33`);
  c.u32(); // config: MLS and handle-unknown flags
  if (c.u32() !== SYMBOL_TABLES.length) throw new Error("policy does not have the eight symbol tables");
  c.u32(); // ocon count
  ebitmap(c); // policy capabilities
  ebitmap(c); // permissive domains
  const { types, classes } = readSymbols(c);

  const nelOffset = c.off, avtabCount = c.u32();
  if (avtabCount > 5_000_000) throw new Error(`avtab with ${avtabCount} entries`);
  const entries: PolicydbEntry[] = [];
  for (let i = 0; i < avtabCount; i++) {
    const source = c.u16(), target = c.u16(), klass = c.u16(), specified = c.u16();
    if (specified & AVTAB_XPERMS) {
      c.u16(); // kind, driver
      c.skip(8); // the permission bits
    } else {
      entries.push({ source, target, klass, specified, datum: c.off });
      c.u32();
    }
  }
  return { version, types, classes, nelOffset, avtabEnd: c.off, entries, avtabCount };
}

/** The policy with PERMISSIVE_RULES added. */
export function patchPolicyPermissive(bytes: Uint8Array): Uint8Array {
  const p = readPolicydb(bytes);
  const known = <T>(from: Map<string, T>, key: string): T => {
    const v = from.get(key);
    if (v === undefined) throw new Error(`the policy has no ${key} for the permissive rules`);
    return v;
  };
  const rules = PERMISSIVE_RULES.map((r) => {
    const source = known(p.types, r.source), target = known(p.types, r.target), klass = known(p.classes, r.klass);
    let mask = 0;
    for (const perm of r.perms) {
      const value = klass.perms.get(perm);
      if (value === undefined || value < 1 || value > 32) throw new Error(`class ${r.klass} has no permission ${perm}`);
      mask |= 1 << (value - 1);
    }
    const existing = p.entries.find((e) => e.source === source && e.target === target && e.klass === klass.value && e.specified === AVTAB_ALLOWED);
    return { source, target, klass: klass.value, mask, datum: existing?.datum };
  });
  const added = rules.filter((r) => r.datum === undefined);

  const out = new Uint8Array(bytes.length + AVTAB_ENTRY_BYTES * added.length), view = new DataView(out.buffer);
  out.set(bytes.subarray(0, p.avtabEnd));
  for (const r of rules) if (r.datum !== undefined) view.setUint32(r.datum, view.getUint32(r.datum, true) | r.mask, true);
  let at = p.avtabEnd;
  for (const r of added) {
    [r.source, r.target, r.klass, AVTAB_ALLOWED].forEach((v, i) => view.setUint16(at + 2 * i, v, true));
    view.setUint32(at + 8, r.mask, true);
    at += AVTAB_ENTRY_BYTES;
  }
  out.set(bytes.subarray(p.avtabEnd), at);
  view.setUint32(p.nelOffset, p.avtabCount + added.length, true);
  return out;
}
