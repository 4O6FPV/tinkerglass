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
/** Policy versions from here on carry the type-set payload of a CEXPR_NAMES constraint. */
const POLICYDB_CONSTRAINT_NAMES_VERSION = 29;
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
  private readonly bytes: Uint8Array;
  private readonly view: DataView;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private take(n: number): number {
    const at = this.off;
    if (at + n > this.bytes.length) throw new Error(`truncated policy at 0x${at.toString(16)}`);
    this.off = at + n;
    return at;
  }

  u16(): number {
    return this.view.getUint16(this.take(2), true);
  }

  u32(): number {
    return this.view.getUint32(this.take(4), true);
  }

  /** Past `words` u32 values nothing here needs. */
  skip(words: number): void {
    this.take(4 * words);
  }

  raw(len: number): string {
    const at = this.take(len);
    return new TextDecoder().decode(this.bytes.subarray(at, at + len));
  }
}

/** One bitmap of the policydb: map size, high bit, node count, then a startbit + u64 map per node. */
function readEbitmap(cursor: Cursor): void {
  const mapsize = cursor.u32();
  if (mapsize !== EBITMAP_MAPSIZE) {
    throw new Error(`ebitmap map size ${mapsize}, expected ${EBITMAP_MAPSIZE}`);
  }
  const highbit = cursor.u32();
  const count = cursor.u32();
  if (highbit && !count) throw new Error("ebitmap with bits but no nodes");
  if (highbit % EBITMAP_MAPSIZE !== 0) {
    throw new Error(`ebitmap high bit ${highbit} is not map-size aligned`);
  }
  for (let i = 0; i < count; i++) {
    const startbit = cursor.u32();
    if (startbit % EBITMAP_MAPSIZE !== 0 || (highbit && startbit > highbit - EBITMAP_MAPSIZE)) {
      throw new Error(`bad ebitmap node start bit ${startbit}`);
    }
    cursor.skip(2); // the bits
  }
}

/** A symbol's name. Its length is the first integer of the entry, the name follows the last. */
function readName(cursor: Cursor, len: number): string {
  if (len <= 0 || len > 4096) throw new Error(`bad symbol length ${len}`);
  return cursor.raw(len);
}

/** A permission table: `u32` length, `u32` value, then the name, per permission. */
function readPermissions(cursor: Cursor, count: number): Map<string, number> {
  const out = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const len = cursor.u32();
    const value = cursor.u32();
    out.set(readName(cursor, len), value);
  }
  return out;
}

/** A constraint chain inside a class datum: per node the permission mask it covers and an
 *  expression count, then nodes of three u32 each, the NAMES ones followed by a type set (two
 *  bitmaps and flags) from policy version 29 on. */
function readConstraints(cursor: Cursor, count: number, version: number): void {
  for (let i = 0; i < count; i++) {
    cursor.u32(); // the permissions the constraint covers
    const expressionCount = cursor.u32();
    if (expressionCount > 2048) throw new Error(`constraint with ${expressionCount} expressions`);
    for (let j = 0; j < expressionCount; j++) {
      const expressionType = cursor.u32();
      cursor.skip(2); // attr, op
      if (expressionType === CEXPR_NAMES) {
        readEbitmap(cursor); // the name set
        if (version >= POLICYDB_CONSTRAINT_NAMES_VERSION) {
          readEbitmap(cursor); // the type set's types
          readEbitmap(cursor); // the type set's negated types
          cursor.u32(); // type set flags
        }
      }
    }
  }
}

type Symbols = Pick<Policydb, "types" | "classes"> & { commons: Map<string, Map<string, number>> };

function readCommon(cursor: Cursor, out: Symbols): void {
  const len = cursor.u32();
  cursor.u32(); // value
  cursor.u32(); // permission nprim
  const count = cursor.u32();
  out.commons.set(readName(cursor, len), readPermissions(cursor, count));
}

function readClass(cursor: Cursor, out: Symbols, version: number): void {
  const len = cursor.u32();
  const commonLen = cursor.u32();
  const value = cursor.u32();
  cursor.u32(); // permission nprim, common ones included
  const count = cursor.u32();
  const constraintCount = cursor.u32();
  const key = readName(cursor, len);
  const common = commonLen ? readName(cursor, commonLen) : null;
  const inherited = common === null ? new Map<string, number>() : out.commons.get(common);
  if (!inherited) throw new Error(`class ${key} inherits unknown common ${common}`);
  out.classes.set(key, { value, perms: new Map([...inherited, ...readPermissions(cursor, count)]) });
  readConstraints(cursor, constraintCount, version);
  readConstraints(cursor, cursor.u32(), version); // validatetrans
  cursor.skip(4); // default user, role, range, type
}

function readRole(cursor: Cursor): void {
  const len = cursor.u32();
  cursor.skip(2); // value, bounds
  readName(cursor, len);
  readEbitmap(cursor); // dominates
  readEbitmap(cursor); // types
}

function readType(cursor: Cursor, out: Symbols): void {
  const len = cursor.u32();
  const value = cursor.u32();
  cursor.skip(2); // properties, bounds
  out.types.set(readName(cursor, len), value);
}

function readUser(cursor: Cursor): void {
  const len = cursor.u32();
  cursor.skip(2); // value, bounds
  readName(cursor, len);
  readEbitmap(cursor); // roles
  const levels = cursor.u32(); // of the MLS range
  if (levels > 2) throw new Error(`MLS range with ${levels} levels`);
  cursor.skip(levels); // sensitivities
  readEbitmap(cursor); // categories of the low level
  if (levels > 1) readEbitmap(cursor);
  cursor.u32(); // default level: sensitivity
  readEbitmap(cursor); // and categories
}

function readBool(cursor: Cursor): void {
  cursor.skip(2); // value, state
  readName(cursor, cursor.u32());
}

function readLevel(cursor: Cursor): void {
  const len = cursor.u32();
  cursor.u32(); // is alias
  readName(cursor, len);
  cursor.u32(); // sensitivity
  readEbitmap(cursor); // categories
}

function readCategory(cursor: Cursor): void {
  const len = cursor.u32();
  cursor.skip(2); // value, is alias
  readName(cursor, len);
}

/** The symbol tables in file order. */
const SYMBOL_TABLES: ReadonlyArray<(cursor: Cursor, out: Symbols, version: number) => void> = [
  readCommon,
  readClass,
  readRole,
  readType,
  readUser,
  readBool,
  readLevel,
  readCategory,
];

function readSymbols(cursor: Cursor, version: number): Symbols {
  const out: Symbols = { commons: new Map(), classes: new Map(), types: new Map() };
  for (const readTable of SYMBOL_TABLES) {
    const nprim = cursor.u32();
    const nel = cursor.u32();
    if (nprim > 65535 || nel > 1_000_000) {
      throw new Error(`symbol table ${readTable.name} counts ${nprim}/${nel}`);
    }
    for (let i = 0; i < nel; i++) readTable(cursor, out, version);
  }
  return out;
}

/** Reads the symbols and locates the rule table. Throws on anything unexpected. */
export function readPolicydb(bytes: Uint8Array): Policydb {
  const cursor = new Cursor(bytes);
  if (cursor.u32() !== POLICYDB_MAGIC) throw new Error("not a kernel SELinux policy (bad magic)");
  if (cursor.raw(cursor.u32()).toLowerCase() !== POLICYDB_TARGET) throw new Error("policy target is not SELinux");
  const version = cursor.u32();
  if (version < 28 || version > 33) throw new Error(`policy version ${version} is outside 28-33`);
  cursor.u32(); // config: MLS and handle-unknown flags
  if (cursor.u32() !== SYMBOL_TABLES.length) throw new Error("policy does not have the eight symbol tables");
  cursor.u32(); // ocon count
  readEbitmap(cursor); // policy capabilities
  readEbitmap(cursor); // permissive domains
  const { types, classes } = readSymbols(cursor, version);

  const nelOffset = cursor.off;
  const avtabCount = cursor.u32();
  if (avtabCount > 5_000_000) throw new Error(`avtab with ${avtabCount} entries`);
  const entries: PolicydbEntry[] = [];
  for (let i = 0; i < avtabCount; i++) {
    const source = cursor.u16();
    const target = cursor.u16();
    const klass = cursor.u16();
    const specified = cursor.u16();
    if (specified & AVTAB_XPERMS) {
      cursor.u16(); // kind, driver
      cursor.skip(8); // the permission bits
    } else {
      entries.push({ source, target, klass, specified, datum: cursor.off });
      cursor.u32();
    }
  }
  return { version, types, classes, nelOffset, avtabEnd: cursor.off, entries, avtabCount };
}

function knownSymbol<T>(from: Map<string, T>, key: string): T {
  const value = from.get(key);
  if (value === undefined) throw new Error(`the policy has no ${key} for the permissive rules`);
  return value;
}

function permissionMask(klass: string, permissions: Map<string, number>, names: readonly string[]): number {
  let mask = 0;
  for (const permission of names) {
    const value = permissions.get(permission);
    if (value === undefined || value < 1 || value > 32) {
      throw new Error(`class ${klass} has no permission ${permission}`);
    }
    mask |= 1 << (value - 1);
  }
  return mask;
}

function writeAllowEntry(view: DataView, offset: number, rule: { source: number; target: number; klass: number; mask: number }): void {
  view.setUint16(offset, rule.source, true);
  view.setUint16(offset + 2, rule.target, true);
  view.setUint16(offset + 4, rule.klass, true);
  view.setUint16(offset + 6, AVTAB_ALLOWED, true);
  view.setUint32(offset + 8, rule.mask, true);
}

/** The policy with PERMISSIVE_RULES added. */
export function patchPolicyPermissive(bytes: Uint8Array): Uint8Array {
  const policy = readPolicydb(bytes);
  const rules = PERMISSIVE_RULES.map((rule) => {
    const source = knownSymbol(policy.types, rule.source);
    const target = knownSymbol(policy.types, rule.target);
    const klass = knownSymbol(policy.classes, rule.klass);
    const mask = permissionMask(rule.klass, klass.perms, rule.perms);
    const existing = policy.entries.find((entry) =>
      entry.source === source &&
      entry.target === target &&
      entry.klass === klass.value &&
      entry.specified === AVTAB_ALLOWED);
    return { source, target, klass: klass.value, mask, datum: existing?.datum };
  });
  const added = rules.filter((rule) => rule.datum === undefined);

  const out = new Uint8Array(bytes.length + AVTAB_ENTRY_BYTES * added.length);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(bytes.subarray(0, policy.avtabEnd));
  for (const rule of rules) {
    if (rule.datum === undefined) continue;
    view.setUint32(rule.datum, view.getUint32(rule.datum, true) | rule.mask, true);
  }

  let at = policy.avtabEnd;
  for (const rule of added) {
    writeAllowEntry(view, at, rule);
    at += AVTAB_ENTRY_BYTES;
  }
  out.set(bytes.subarray(policy.avtabEnd), at);
  view.setUint32(policy.nelOffset, policy.avtabCount + added.length, true);
  return out;
}
