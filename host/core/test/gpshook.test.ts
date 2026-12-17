// Boot hook patch of gps.default.so (DT_SONAME -> DT_NEEDED /vendor/b.so) and MD5 tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import { md5Hex, patchGpsHook, swapGpsHook, type GpsPatchConfig } from "../src/gpshook.ts";

const enc = (s: string) => new TextEncoder().encode(s);
function hex(b: Uint8Array): string { return Buffer.from(b).toString("hex"); }
function w32(b: Uint8Array, o: number, v: number) { b[o] = v & 255; b[o + 1] = (v >>> 8) & 255; b[o + 2] = (v >>> 16) & 255; b[o + 3] = (v >>> 24) & 255; }
function w64(b: Uint8Array, o: number, v: number) { w32(b, o, v >>> 0); w32(b, o + 4, Math.floor(v / 0x100000000)); }
const rd32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const rd64 = (b: Uint8Array, o: number) => rd32(b, o) + rd32(b, o + 4) * 0x100000000;

/** Minimal ELF64 LE with one PT_LOAD, PT_DYNAMIC, DT_STRTAB and DT_SONAME "gps.default.so". */
function syntheticElf(): Uint8Array {
  const b = new Uint8Array(0x200);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  w64(b, 0x20, 0x40); // e_phoff
  b[0x36] = 56; b[0x38] = 2; // e_phentsize, e_phnum
  // ph0 PT_LOAD: offset 0x100, vaddr 0x10000, filesz 0x100
  w32(b, 0x40, 1); w64(b, 0x40 + 8, 0x100); w64(b, 0x40 + 16, 0x10000); w64(b, 0x40 + 32, 0x100);
  // ph1 PT_DYNAMIC: offset 0x140, filesz 48
  const p1 = 0x40 + 56;
  w32(b, p1, 2); w64(b, p1 + 8, 0x140); w64(b, p1 + 16, 0x10040); w64(b, p1 + 32, 48);
  // strtab at 0x100: "\0gps.default.so\0"
  const str = enc("\0gps.default.so\0");
  b.set(str, 0x100);
  // dynamic at 0x140: DT_STRTAB 0x10000, DT_SONAME 0x10001, DT_NULL
  w64(b, 0x140, 5); w64(b, 0x148, 0x10000);
  w64(b, 0x150, 14); w64(b, 0x158, 1);
  return b;
}

const cfg: GpsPatchConfig = {
  gps_md5_stock: "", gps_md5_patched: "",
  gps_soname: "gps.default.so", gps_needed: "/vendor/b.so",
};

test("md5 vectors", () => {
  assert.equal(md5Hex(enc("")), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(md5Hex(enc("abc")), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(md5Hex(enc("The quick brown fox jumps over the lazy dog")), "9e107d9d372bb6826bd81d3542a419d6");
  assert.equal(md5Hex(new Uint8Array(1000).fill(0x5a)).length, 32);
});

test("swapGpsHook turns DT_SONAME gps.default.so into DT_NEEDED /vendor/b.so", () => {
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, cfg);
  assert.equal(rd64(patched, 0x150), 1, "tag becomes DT_NEEDED");
  assert.equal(rd64(patched, 0x158), 1, "string offset unchanged");
  assert.equal(hex(patched.subarray(0x101, 0x101 + 15)), hex(enc("/vendor/b.so\0\0\0")));
  assert.equal(hex(patched.subarray(0x110, 0x120)), "00000000000000000000000000000000");
  // remove reverses
  const back = swapGpsHook(patched, cfg);
  assert.equal(rd64(back, 0x150), 14);
  assert.equal(hex(back.subarray(0x101, 0x101 + 15)), hex(enc("gps.default.so\0")));
  assert.deepEqual(back, stock);
  // no second swap on an already-swapped stock string
  assert.throws(() => swapGpsHook(stock, { gps_soname: "xxxxxxxxxxxxxx", gps_needed: "/vendor/b.so" }), /expected exactly one/);
  assert.throws(() => swapGpsHook(stock, { gps_soname: "gps.default.so", gps_needed: "/vendor/longer.so" }), /longer/);
});

test("patchGpsHook checks stock/patched md5 both ways", () => {
  const stock = syntheticElf();
  const patched = swapGpsHook(stock, cfg);
  const c: GpsPatchConfig = { ...cfg, gps_md5_stock: md5Hex(stock), gps_md5_patched: md5Hex(patched) };
  assert.deepEqual(patchGpsHook(stock, c, "add"), patched);
  assert.deepEqual(patchGpsHook(patched, c, "remove"), stock);
  assert.throws(() => patchGpsHook(patched, c, "add"), /is not the expected .* for add/);
  const wrongOut: GpsPatchConfig = { ...c, gps_md5_patched: "0".repeat(32) };
  assert.throws(() => patchGpsHook(stock, wrongOut, "add"), /does not match the known-good/);
});

test("contract carries the N3 stock gps.default.so patch checksums", () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  assert.ok(fw.flat);
  assert.equal(fw.flat.gps_md5_stock, "3d16501de7a4ed0d7232eb4611dccd03");
  assert.equal(fw.flat.gps_md5_patched, "18512db0aee96d3ad6d94292423e35f3");
  assert.equal(fw.flat.gps_needed, "/vendor/b.so");
  assert.equal(fw.flat.boot_so, fw.flat.gps_needed);
});
