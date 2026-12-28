// SELinux permissive on the Goggles N3 needs a patched policy: the stock one lets the root ADB
// shell (su) tell init to parse an extra .rc (`setprop ctl.loadrc`) and lets init load a policy
// (an rc `copy` to /sys/fs/selinux/load, which runs as init and is allowed), but denies the
// setenforce permission to everyone — including init itself (avc on pid 1, seen live on N3
// 01.00.1500), so no rc command or shell call can switch enforcing. What works is zuim's method
// (OpenDJI pull request #131, MIT): patch the unit's own precompiled_sepolicy with
// `allow su kernel:security setenforce` plus selinuxfs access for su, load it through the rc,
// then `setenforce 0` as su. The patch is applied to the policy pulled from the very unit in
// hand, never to a copy from another unit or firmware.
//
// The patcher parses the kernel binary policydb just far enough to find the symbol values and the
// rule table: magic/target header, the policycaps and permissive-map ebitmaps, the eight symbol
// tables (commons, classes, roles, types, users, booleans, sensitivities, categories), then the
// avtab. The avtab is serialized as a flat `u32 nel` followed by entries, and every reader (kernel
// included) rehashes it on load, so a new rule is appended after the last entry and `nel`
// incremented; an existing entry with the same key gets its permission mask merged instead.
// Everything after the avtab stays byte-identical, so no section later in the file is parsed.
// Versions 28 through 33 share these layouts; anything else is refused rather than guessed at.

const POLICYDB_MAGIC = 0xf97cff8c;
/** "SE Linux": the SELinux (not Xen) target, the only one the N3 and the Goggles 3 carry. */
const POLICYDB_TARGET_SELINUX = "se linux";
const SYM_COMMONS = 0;
const SYM_CLASSES = 1;
const SYM_ROLES = 2;
const SYM_TYPES = 3;
const SYM_USERS = 4;
const SYM_BOOLS = 5;
const SYM_LEVELS = 6;
const SYM_CATS = 7;
const SYM_NUM = 8;
/** AVTAB_ALLOWED: the one `specified` value the permissive rules are. */
const AVTAB_ALLOWED = 0x0001;
/** Any of the AVTAB_XPERMS_* bits: those entries carry an extended-permissions payload. */
const AVTAB_XPERMS = 0x0f00;
/** A CEXPR_NAMES node is the only constraint expression with a payload (two bitmaps and flags). */
const CEXPR_NAMES = 5;
const EBITMAP_MAPSIZE = 64;

/** The rules permissive needs: su gets setenforce and selinuxfs (zuim's n3_selinux_policy.py,
 *  OpenDJI pull request #131 — that is the host's `setenforce 0` after a load); init gets
 *  setenforce too, for the boot rc's `write` after its `copy` loads this policy (the stock one
 *  denies setenforce to init as well: avc on pid 1, seen live on N3 01.00.1500). */
const PERMISSIVE_RULES: ReadonlyArray<{ source: string; target: string; klass: string; perms: readonly string[] }> = [
  { source: "su", target: "kernel", klass: "security", perms: ["setenforce"] },
  { source: "init", target: "kernel", klass: "security", perms: ["setenforce"] },
  { source: "su", target: "selinuxfs", klass: "file", perms: ["open", "read", "write", "getattr"] },
  { source: "su", target: "selinuxfs", klass: "dir", perms: ["search", "read", "open", "getattr"] },
];

export interface PolicydbClass {
  value: number;
  /** permission name → its value; the avtab datum bit is `1 << (value - 1)`. */
  perms: Map<string, number>;
}

export interface PolicydbEntry {
  offset: number;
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
  constructor(b: Uint8Array) { this.b = b; }

  private take(n: number): number {
    const at = this.off;
    if (n < 0 || at < 0 || at + n > this.b.length) throw new Error(`truncated policy at 0x${at.toString(16)}`);
    this.off = at + n;
    return at;
  }

  u8(): number { return this.b[this.take(1)]; }
  u16(): number { const a = this.take(2); return this.b[a] | (this.b[a + 1] << 8); }
  u32(): number { const a = this.take(4); return (this.b[a] | (this.b[a + 1] << 8) | (this.b[a + 2] << 16) | (this.b[a + 3] << 24)) >>> 0; }
  u64(): void { this.take(8); }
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
    c.u64();
  }
}

/** A name of a fixed length, already known from an earlier field: the datum layouts read every
 *  fixed-size integer first and the strings after them. */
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
      c.u32(); // attr
      c.u32(); // op
      if (exprType === CEXPR_NAMES) {
        ebitmap(c); // the name set
        ebitmap(c); // the type set's types
        ebitmap(c); // the type set's negated types
        c.u32();    // type set flags
      }
    }
  }
}

/** Parse the stock policy's symbols and locate its rule table. Throws on anything unexpected. */
export function readPolicydb(bytes: Uint8Array): Policydb {
  const c = new Cursor(bytes);
  if (c.u32() !== POLICYDB_MAGIC) throw new Error("not a kernel SELinux policy (bad magic)");
  if (c.raw(c.u32()).toLowerCase() !== POLICYDB_TARGET_SELINUX) throw new Error("policy target is not SELinux");
  const version = c.u32();
  if (version < 28 || version > 33) throw new Error(`policy version ${version} is outside 28-33`);
  c.u32(); // config (MLS and handle-unknown flags; the layouts below parse the same either way)
  if (c.u32() !== SYM_NUM) throw new Error("policy does not have the eight symbol tables");
  c.u32(); // ocon count
  ebitmap(c); // policy capabilities
  ebitmap(c); // permissive domain map

  const commons = new Map<string, Map<string, number>>();
  const classes = new Map<string, PolicydbClass>();
  const types = new Map<string, number>();
  for (let sym = 0; sym < SYM_NUM; sym++) {
    const nprim = c.u32();
    const nel = c.u32();
    if (nprim > 65535 || nel > 1_000_000) throw new Error(`symbol table ${sym} counts ${nprim}/${nel}`);
    for (let i = 0; i < nel; i++) {
      switch (sym) {
        case SYM_COMMONS: {
          const len = c.u32();
          c.u32(); // value
          c.u32(); // permission nprim
          const nelPerms = c.u32();
          const key = name(c, len);
          commons.set(key, perms(c, nelPerms));
          break;
        }
        case SYM_CLASSES: {
          const len = c.u32();
          const comLen = c.u32();
          const value = c.u32();
          c.u32(); // permission nprim, common ones included
          const nelPerms = c.u32();
          const ncons = c.u32();
          const key = name(c, len);
          const comkey = comLen ? name(c, comLen) : "";
          const own = comLen ? commons.get(comkey) : undefined;
          if (comLen && !own) throw new Error(`class ${key} inherits unknown common ${comkey}`);
          const all = new Map(own ?? []);
          for (const [p, v] of perms(c, nelPerms)) all.set(p, v);
          classes.set(key, { value, perms: all });
          constraints(c, ncons);
          constraints(c, c.u32()); // validatetrans chains
          c.u32(); c.u32(); c.u32(); c.u32(); // default user, role, range, type
          break;
        }
        case SYM_ROLES: {
          const len = c.u32();
          c.u32(); // value
          c.u32(); // bounds
          name(c, len);
          ebitmap(c); // dominates
          ebitmap(c); // role types
          break;
        }
        case SYM_TYPES: {
          const len = c.u32();
          const value = c.u32();
          c.u32(); // properties (primary/attribute flags)
          c.u32(); // bounds
          types.set(name(c, len), value);
          break;
        }
        case SYM_USERS: {
          const len = c.u32();
          c.u32(); // value
          c.u32(); // bounds
          name(c, len);
          ebitmap(c); // roles
          const items = c.u32(); // MLS range: one or two levels
          if (items > 2) throw new Error(`MLS range with ${items} levels`);
          for (let k = 0; k < items; k++) c.u32();
          ebitmap(c);
          if (items > 1) ebitmap(c);
          c.u32(); // default level's sensitivity
          ebitmap(c); // default level's categories
          break;
        }
        case SYM_BOOLS: {
          c.u32(); // value
          c.u32(); // state
          name(c, c.u32());
          break;
        }
        case SYM_LEVELS: {
          const len = c.u32();
          c.u32(); // is alias
          name(c, len);
          c.u32(); // sensitivity
          ebitmap(c); // categories
          break;
        }
        default: {
          const len = c.u32();
          c.u32(); // value
          c.u32(); // is alias
          name(c, len);
          break;
        }
      }
    }
  }

  const nelOffset = c.off;
  const nel = c.u32();
  if (nel > 5_000_000) throw new Error(`avtab with ${nel} entries`);
  const entries: PolicydbEntry[] = [];
  for (let i = 0; i < nel; i++) {
    const offset = c.off;
    const source = c.u16(), target = c.u16(), klass = c.u16(), specified = c.u16();
    if (specified & AVTAB_XPERMS) {
      c.u8(); // xperms kind
      c.u8(); // driver
      for (let k = 0; k < 8; k++) c.u32();
    } else {
      const datum = c.off;
      c.u32();
      entries.push({ offset, source, target, klass, specified, datum });
    }
  }
  return { version, types, classes, nelOffset, avtabEnd: c.off, entries, avtabCount: nel };
}

/** The patch: append (or merge into) the three su rules of a stock kernel policy. */
export function patchPolicyPermissive(bytes: Uint8Array): Uint8Array {
  const p = readPolicydb(bytes);
  const edits: { datum: number; mask: number }[] = [];
  const appended: Uint8Array[] = [];
  for (const r of PERMISSIVE_RULES) {
    const source = p.types.get(r.source);
    const target = p.types.get(r.target);
    const klass = p.classes.get(r.klass);
    if (source === undefined || target === undefined || klass === undefined)
      throw new Error(`the policy has no ${source === undefined ? r.source : target === undefined ? r.target : r.klass} for the permissive rules`);
    let mask = 0;
    for (const name of r.perms) {
      const value = klass.perms.get(name);
      if (value === undefined || value < 1 || value > 32) throw new Error(`class ${r.klass} has no permission ${name}`);
      mask |= 1 << (value - 1);
    }
    const existing = p.entries.find((e) => e.source === source && e.target === target && e.klass === klass.value && e.specified === AVTAB_ALLOWED);
    if (existing) edits.push({ datum: existing.datum, mask });
    else {
      const entry = new Uint8Array(12);
      new DataView(entry.buffer).setUint16(0, source, true);
      new DataView(entry.buffer).setUint16(2, target, true);
      new DataView(entry.buffer).setUint16(4, klass.value, true);
      new DataView(entry.buffer).setUint16(6, AVTAB_ALLOWED, true);
      new DataView(entry.buffer).setUint32(8, mask, true);
      appended.push(entry);
    }
  }

  const out = new Uint8Array(bytes.length + 12 * appended.length);
  out.set(bytes.subarray(0, p.avtabEnd), 0);
  let at = p.avtabEnd;
  for (const entry of appended) {
    out.set(entry, at);
    at += entry.length;
  }
  out.set(bytes.subarray(p.avtabEnd), at);
  const view = new DataView(out.buffer);
  view.setUint32(p.nelOffset, p.avtabCount + appended.length, true);
  for (const e of edits) view.setUint32(e.datum, view.getUint32(e.datum, true) | e.mask, true);
  return appended.length ? out : out.subarray(0, bytes.length);
}
