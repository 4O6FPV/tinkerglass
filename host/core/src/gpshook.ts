// Boot hook patch for /vendor/lib64/gps.default.so on the N3 (see docs/t1-enforcing.md and
// analog-n3 n3boot/patch_gps_hook.py): change the DT_SONAME entry into DT_NEEDED "/vendor/b.so"
// so the dynamic linker loads the tiny /vendor/b.so starter at boot. 14 bytes change, file size
// unchanged; only the known stock/patched file checksums are accepted. Pure, unit-testable.

export interface GpsPatchConfig {
  gps_md5_stock: string;
  gps_md5_patched: string;
  gps_soname: string;
  gps_needed: string;
}

const DT_NEEDED = 1, DT_SONAME = 14, DT_STRTAB = 5, PT_LOAD = 1, PT_DYNAMIC = 2;

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) + u32(b, o + 4) * 0x100000000;
function w64(b: Uint8Array, o: number, v: number): void {
  u32w(b, o, v >>> 0); u32w(b, o + 4, Math.floor(v / 0x100000000) >>> 0);
}
function u32w(b: Uint8Array, o: number, v: number): void {
  b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff;
}

interface DynEntry { at: number; tag: number; val: number }
interface Program { type: number; off: number; vaddr: number; filesz: number }

function programs(b: Uint8Array): Program[] {
  if (b.length < 0x40 || b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46 || b[4] !== 2)
    throw new Error("not a 64-bit little-endian ELF");
  const phoff = u64(b, 0x20), phentsize = u16(b, 0x36), phnum = u16(b, 0x38);
  if (!phentsize || phoff + phentsize * phnum > b.length) throw new Error("bad ELF program headers");
  const out: Program[] = [];
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize;
    out.push({ type: u32(b, p), off: u64(b, p + 8), vaddr: u64(b, p + 16), filesz: u64(b, p + 32) });
  }
  return out;
}

function dynamic(b: Uint8Array): DynEntry[] {
  const d = programs(b).find((p) => p.type === PT_DYNAMIC);
  if (!d) throw new Error("no PT_DYNAMIC segment");
  const out: DynEntry[] = [];
  for (let e = d.off; e + 16 <= d.off + d.filesz && e + 16 <= b.length; e += 16) {
    const tag = u64(b, e), val = u64(b, e + 8);
    out.push({ at: e, tag, val });
    if (tag === 0) break;
  }
  return out;
}

function vaddrToOff(b: Uint8Array, vaddr: number): number {
  for (const p of programs(b)) {
    if (p.type === PT_LOAD && vaddr >= p.vaddr && vaddr < p.vaddr + p.filesz) return p.off + vaddr - p.vaddr;
  }
  throw new Error("address not in any PT_LOAD segment");
}

/** Swap the dynamic string and tag without checksum checks (exported for tests). */
export function swapGpsHook(buf: Uint8Array, cfg: Pick<GpsPatchConfig, "gps_soname" | "gps_needed">): Uint8Array {
  const out = new Uint8Array(buf);
  const dyn = dynamic(out);
  const strtab = dyn.find((e) => e.tag === DT_STRTAB);
  if (!strtab) throw new Error("no DT_STRTAB entry");
  const soname = new TextEncoder().encode(cfg.gps_soname + "\0");
  const neededRaw = new TextEncoder().encode(cfg.gps_needed + "\0");
  if (neededRaw.length > soname.length) throw new Error("DT_NEEDED string is longer than the DT_SONAME it replaces");
  const needed = new Uint8Array(soname.length);
  needed.set(neededRaw);
  const strOff = vaddrToOff(out, strtab.val);
  const isOld = (v: number) => {
    const a = strOff + v;
    return a + soname.length <= out.length && soname.every((c, i) => out[a + i] === c);
  };
  const oldTag = dyn.filter((e) => e.tag === DT_SONAME && isOld(e.val));
  if (oldTag.length === 1) {
    const e = oldTag[0];
    out.set(needed, strOff + e.val);
    w64(out, e.at, DT_NEEDED);
    return out;
  }
  const newTag = dyn.filter((e) => e.tag === DT_NEEDED && needed.every((c, i) => out[strOff + e.val + i] === c)
    && (strOff + e.val + needed.length >= out.length || out[strOff + e.val + needed.length] === 0));
  if (oldTag.length === 0 && newTag.length === 1) {
    const e = newTag[0];
    out.set(soname, strOff + e.val);
    w64(out, e.at, DT_SONAME);
    return out;
  }
  throw new Error(`expected exactly one matching dynamic entry, found soname=${oldTag.length} needed=${newTag.length}`);
}

/** Add or remove the boot hook: "add" requires the stock checksum, "remove" the patched one. */
export function patchGpsHook(buf: Uint8Array, cfg: GpsPatchConfig, mode: "add" | "remove"): Uint8Array {
  const wantIn = (mode === "add" ? cfg.gps_md5_stock : cfg.gps_md5_patched).toLowerCase();
  const wantOut = (mode === "add" ? cfg.gps_md5_patched : cfg.gps_md5_stock).toLowerCase();
  const got = md5Hex(buf);
  if (got !== wantIn) throw new Error(`gps.default.so md5 ${got} is not the expected ${wantIn} for ${mode}; not touching it`);
  const out = swapGpsHook(buf, cfg);
  const after = md5Hex(out);
  if (after !== wantOut) throw new Error(`patched gps.default.so md5 ${after} does not match the known-good ${wantOut}`);
  return out;
}

/** MD5 (RFC 1321) hex digest, pure TypeScript (Crypto/WebCrypto has no MD5 in browsers). */
export function md5Hex(data: Uint8Array): string {
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const bitLen = data.length * 8;
  const padLen = (((data.length + 8) >>> 6) + 1) << 6;
  const msg = new Uint8Array(padLen);
  msg.set(data); msg[data.length] = 0x80;
  u32w(msg, padLen - 8, bitLen >>> 0);
  u32w(msg, padLen - 4, Math.floor(bitLen / 0x100000000) >>> 0);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = u32(msg, off + i * 4);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) & 15; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * i) & 15; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      const s = S[(i & 3) + ((i >> 4) * 4)];
      B = (B + (((F << s) | (F >>> (32 - s))) >>> 0)) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  u32w(out, 0, a0); u32w(out, 4, b0); u32w(out, 8, c0); u32w(out, 12, d0);
  let hex = "";
  for (const x of out) hex += x.toString(16).padStart(2, "0");
  return hex;
}
