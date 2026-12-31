// N3 firmware 01.00.1000 and later root-ADB provisioning when dji_blackbox 19/31 rejects commands
// (0xd6): the stock DCS file server imports a tar with ../ traversal into /data, /cache, /blackbox as
// dji_services; a stock sys_perf hook then runs the ADB switch script. Ported from OpenDJI's live
// 1000/1300 chain (findings/root-and-security/n3-permaroot-hunt.md, tools/duml). Pure framing/tar
// helpers plus a USB-free DcsLink, so the whole exchange is unit-testable.
// Adapted from OpenDJI's sys_perf_transport.py and DCS scripts (MIT, Copyright (c) 2026 LAP87;
// see THIRD-PARTY-NOTICES).

import { parseDumlFrames, type DumlFrame, type UsbLike } from "./blackbox.ts";
import type { DcsConfig, SysPerfConfig } from "./contract.ts";
import { frame } from "./duml.ts";

export interface TarEntry {
  path: string;
  data: Uint8Array;
  mode?: number;
}

const enc = new TextEncoder();
const latin1 = new TextDecoder("latin1");

// --- MD5 ---------------------------------------------------------------------

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_ROUND_CONSTANTS = (() => {
  const table = new Uint32Array(64);
  for (let i = 0; i < table.length; i++) {
    table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }
  return table;
})();

function padMd5(data: Uint8Array): Uint8Array {
  const paddedLength = (((data.length + 8) >>> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;

  const bitLength = BigInt(data.length) * 8n;
  const lengthOffset = padded.length - 8;
  for (let i = 0; i < 8; i++) {
    padded[lengthOffset + i] = Number((bitLength >> BigInt(8 * i)) & 0xffn);
  }
  return padded;
}

function md5Round(i: number, b: number, c: number, d: number): { f: number; g: number } {
  if (i < 16) return { f: (b & c) | (~b & d), g: i };
  if (i < 32) return { f: (d & b) | (~d & c), g: (5 * i + 1) & 15 };
  if (i < 48) return { f: b ^ c ^ d, g: (3 * i + 5) & 15 };
  return { f: c ^ (b | ~d), g: (7 * i) & 15 };
}

function md5Compress(state: Uint32Array, block: Uint8Array, offset: number, words: Uint32Array): void {
  for (let i = 0; i < 16; i++) {
    const at = offset + 4 * i;
    words[i] = (block[at] | (block[at + 1] << 8) | (block[at + 2] << 16) | (block[at + 3] << 24)) >>> 0;
  }

  let a = state[0];
  let b = state[1];
  let c = state[2];
  let d = state[3];

  for (let i = 0; i < 64; i++) {
    const { f, g } = md5Round(i, b, c, d);
    const sum = (a + f + MD5_ROUND_CONSTANTS[i] + words[g]) >>> 0;
    const shift = MD5_SHIFTS[i];
    const rotated = ((sum << shift) | (sum >>> (32 - shift))) >>> 0;
    const nextB = (b + rotated) >>> 0;
    const nextA = d;
    const nextC = b;
    const nextD = c;
    a = nextA;
    b = nextB;
    c = nextC;
    d = nextD;
  }

  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
}

/** Pure JS MD5 (WebCrypto has no MD5; DCS block uploads are keyed by MD5). */
export function md5(data: Uint8Array): Uint8Array {
  const padded = padMd5(data);
  const state = Uint32Array.from([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  const words = new Uint32Array(16);
  for (let offset = 0; offset < padded.length; offset += 64) {
    md5Compress(state, padded, offset, words);
  }

  const out = new Uint8Array(16);
  for (let i = 0; i < state.length; i++) {
    for (let byte = 0; byte < 4; byte++) {
      out[4 * i + byte] = (state[i] >>> (8 * byte)) & 0xff;
    }
  }
  return out;
}

// --- USTAR tar ---------------------------------------------------------------

function octal(value: number, width: number): Uint8Array {
  return enc.encode(value.toString(8).padStart(width - 1, "0") + "\0");
}

function splitUstarPath(path: string): { name: string; prefix: string } {
  if (enc.encode(path).length <= 100) return { name: path, prefix: "" };

  for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (enc.encode(prefix).length <= 155 && enc.encode(name).length <= 100 && name.length > 0) {
      return { name, prefix };
    }
  }
  throw new Error(`tar path too long: ${path}`);
}

function ustarHeader(path: string, data: Uint8Array, mode: number): Uint8Array {
  const { name, prefix } = splitUstarPath(path);
  const header = new Uint8Array(512);
  header.set(enc.encode(name).subarray(0, 100), 0);
  header.set(octal(mode, 8), 100);
  header.set(octal(0, 8), 108);
  header.set(octal(0, 8), 116);
  header.set(octal(data.length, 12), 124);
  header.set(octal(0, 12), 136);
  header.fill(0x20, 148, 156); // checksum field is spaces while the checksum is computed
  header[156] = 0x30; // regular file
  header.set(enc.encode("ustar\0"), 257);
  header.set(enc.encode("00"), 263);
  header.set(enc.encode(prefix).subarray(0, 155), 345);

  let sum = 0;
  for (const byte of header) sum += byte;
  header.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
  return header;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, part) => n + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A USTAR tar (512-byte aligned, name/prefix split as tarfile.USTAR_FORMAT). */
export function ustarTar(entries: TarEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    parts.push(ustarHeader(entry.path, entry.data, entry.mode ?? 0o644));
    if (entry.data.length > 0) {
      const padded = new Uint8Array((entry.data.length + 511) & ~511);
      padded.set(entry.data);
      parts.push(padded);
    }
  }
  parts.push(new Uint8Array(1024)); // end-of-archive marker
  return concat(parts);
}

/** The `./../../../<abs>` traversal entry path the DCS import extracts relative to /data/export/exist. */
export function traversalPath(abs: string): string {
  const absolute = abs.startsWith("/") ? abs : `/${abs}`;
  return `./../../..${absolute}`;
}

// --- ADB switch script and tar ----------------------------------------------

/** Encode a shell command for a sys_perf hook filename: "/" cannot be in a filename. */
export function encodeSysPerfCommand(command: string): string {
  if (!command) throw new Error("sys_perf command must not be empty");
  if (/[\0\n\r\t]/.test(command)) throw new Error("sys_perf command contains control characters");
  return `x=\${PATH:0:1};${command.replaceAll("/", "${x}")}`;
}

/** The sys_perf_monitor hook filename for one index; it must fit the monitor's 255-byte tar command. */
export function sysPerfHookName(cfg: SysPerfConfig, index: string, command: string, suffix = cfg.hook_suffix): string {
  const name = `${cfg.hook_prefix}${index};${encodeSysPerfCommand(command)}${suffix}`;
  if (name.includes("/") || name.includes("\0") || name.includes(".tar.gz")) {
    throw new Error(`invalid sys_perf hook name: ${name}`);
  }
  const bytes = enc.encode(name).length;
  if (bytes > cfg.max_filename_bytes) {
    throw new Error(`sys_perf hook name is ${bytes} bytes, over the ${cfg.max_filename_bytes}-byte limit`);
  }
  return name;
}

/** Every hook path to arm (all flight dirs and indices, as the monitor scans any active dir).
 *  Earlier indices use hook_priority_suffix so the monitor compresses them before large ktop.log.2+
 *  files; the last index keeps hook_suffix as a fallback when a dir has no .tar.gz entries yet. */
export function sysPerfHookPaths(cfg: SysPerfConfig, command: string): string[] {
  const paths: string[] = [];
  const last = cfg.hook_indices.length - 1;
  for (const dir of cfg.hook_dirs) {
    for (let i = 0; i < cfg.hook_indices.length; i++) {
      const suffix = i < last ? (cfg.hook_priority_suffix ?? cfg.hook_suffix) : cfg.hook_suffix;
      paths.push(`${cfg.hook_dir}/${dir}/${sysPerfHookName(cfg, cfg.hook_indices[i], command, suffix)}`);
    }
  }
  return paths;
}

/** What the name of every uploaded trigger tar starts with. */
export const DCS_TAR_PREFIX = "tgroot-";

/** The switch script the sys_perf hook runs, matching OpenDJI's live N3 1000/1300 DCS chain,
 *  plus cleanup of the hooks, tar and itself so queued hook runs cannot switch USB twice. */
export const DCS_ADB_SCRIPT = [
  "#!/system/bin/sh",
  "setprop service.adb.root 1",
  // init.e3t.usb.rc already sets service.adb.tcp.port 5555 on init_usb2; do not add a TCP listener
  // setup of our own here.
  "setprop sys.usb.config none",
  "sleep 1",
  "setprop sys.usb.config rndis,mass_storage,bulk,acm,adb",
];

export function dcsAdbScript(cfg: DcsConfig, tarName: string, hookPattern = "tg-adb-dcs.sh"): string {
  // Retire every executable artifact before touching USB: a queued or repeated hook then has
  // nothing left to run, and a failed switch does not leave hooks or the tar behind.
  return [
    "#!/system/bin/sh",
    `rm -f /blackbox/system/sys_perf/*/*${hookPattern}*`,
    `rm -f ${cfg.export_dir}/${tarName} ${cfg.exist_dir}/${tarName}`,
    // an attempt that was cut off (page reloaded, cable pulled) leaves its own tar
    `rm -f ${cfg.export_dir}/${DCS_TAR_PREFIX}*.tar ${cfg.exist_dir}/${DCS_TAR_PREFIX}*.tar`,
    `rm -f ${cfg.adb_script}`,
    ...DCS_ADB_SCRIPT.slice(1),
  ].join("\n") + "\n";
}

/** The tar that enables ADB from stock N3 01.00.1000+: the switch script and the sys_perf hooks. */
export function dcsAdbTar(cfg: DcsConfig, sysPerf: SysPerfConfig, tarName: string): Uint8Array {
  const script = dcsAdbScript(cfg, tarName);
  const hookCommand = `sh ${cfg.adb_script}`;
  const hookEntries: TarEntry[] = sysPerfHookPaths(sysPerf, hookCommand).map((path) => ({
    path: traversalPath(path),
    data: new Uint8Array(),
    mode: 0o644,
  }));
  return ustarTar([
    { path: traversalPath(cfg.adb_script), data: enc.encode(script), mode: 0o755 },
    ...hookEntries,
  ]);
}

// --- USB DcsLink -------------------------------------------------------------

export interface DcsLink {
  /** Send one DUML frame and collect raw bytes until `done` or timeout. */
  exchange(frame: Uint8Array, timeoutMs: number, done: (blob: Uint8Array) => boolean): Promise<Uint8Array>;
}

type TransferInResult = Awaited<ReturnType<UsbLike["transferIn"]>>;
const READ_TIMED_OUT = Symbol("read-timed-out");
const READ_FAILED = Symbol("read-failed");
type PendingRead = Promise<TransferInResult | typeof READ_FAILED>;

const USB_WRITE_TIMEOUT = "the goggles do not take data over USB; turn them off and on, then try again";

function delay(ms: number): Promise<typeof READ_TIMED_OUT> {
  return new Promise((resolve) => setTimeout(() => resolve(READ_TIMED_OUT), ms));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function writeFrame(dev: UsbLike, epOut: number, data: Uint8Array, timeoutMs: number): Promise<void> {
  const write = dev.transferOut(epOut, data);
  void write.catch(() => undefined); // a late rejection after the timeout has no consumer
  await withTimeout(write, timeoutMs, USB_WRITE_TIMEOUT);
}

function copyTransferData(data: { buffer: ArrayBufferLike; byteOffset: number; byteLength: number }): Uint8Array {
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
}

/** A DcsLink over USB bulk endpoints of the DUML interface (same pending-read pattern as blackbox). */
export function makeUsbDcsLink(dev: UsbLike, epOut: number, epIn: number, readMs = 100): DcsLink {
  // Link-scoped: WebUSB cannot cancel a read, so one pending read is kept across exchanges.
  let pending: PendingRead | null = null;

  function pendingRead(): PendingRead {
    if (!pending) pending = dev.transferIn(epIn, 1024).catch(() => READ_FAILED);
    return pending;
  }

  async function readChunk(deadline: number): Promise<TransferInResult | typeof READ_FAILED | typeof READ_TIMED_OUT> {
    const read = pendingRead();
    const waitMs = Math.min(readMs, Math.max(1, deadline - Date.now()));
    const result = await Promise.race([read, delay(waitMs)]);
    if (result === READ_TIMED_OUT) return READ_TIMED_OUT;
    pending = null;
    return result;
  }

  return {
    async exchange(request, timeoutMs, done) {
      const deadline = Date.now() + timeoutMs;
      await writeFrame(dev, epOut, request, timeoutMs);

      const chunks: Uint8Array[] = [];
      while (Date.now() < deadline) {
        const result = await readChunk(deadline);
        if (result === READ_TIMED_OUT) continue;
        if (result === READ_FAILED) break;

        const data = result?.data;
        if (!data?.byteLength) continue;
        chunks.push(copyTransferData(data));
        const blob = concat(chunks);
        if (done(blob)) return blob;
      }
      return concat(chunks);
    },
  };
}

// --- DCS shell session -------------------------------------------------------

const DCS_PREFIX = "msg_send host_id=0x1704 cmd_set=0x0 cmd_id=0x2a data=0x";

/** duss_event_shell 00/89 frame carrying one msg_send command. */
export function dcsShellFrame(cmd: string, seq: number): Uint8Array {
  const bytes = enc.encode(cmd);
  if (bytes.length + 1 > 0x3f0) {
    throw new Error(`msg_send command too long (${bytes.length + 1} > 1008)`);
  }
  return frame([0x2a, 0x8e, seq & 0xff, (seq >> 8) & 0xff, 0x40, 0x00, 0x89, ...bytes, 0]);
}

function isShellReply(frame: DumlFrame): boolean {
  return frame.sender === 0x8e && frame.receiver === 0x2a && frame.cmdSet === 0 && frame.cmdId === 0x8a;
}

function parseHexBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  }
  return out;
}

function formatHexBytes(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
}

function parseShellResponse(text: string): Uint8Array {
  if (!text.includes("msg_send end")) {
    throw new Error(`DCS shell: incomplete reply (no msg_send end): ${text.slice(-300)}`);
  }
  if (text.includes("msg send error") || text.includes("failed count: 1/1")) {
    throw new Error(`DCS shell: msg_send failed: ${text.slice(-300)}`);
  }

  const matches = [...text.matchAll(/resp_data:\r?\n([0-9a-f ]*)\r?\n/gi)];
  if (matches.length === 0) {
    throw new Error(`DCS shell: no resp_data: ${text.slice(-300)}`);
  }
  const hex = matches.at(-1)![1].replace(/[ \r\n]/g, "");
  return parseHexBytes(hex);
}

function msgSendCommand(cmdSet: number, cmdId: number, payload: Uint8Array): string {
  const hex = [...payload].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (cmdSet === 0 && cmdId === 0x2a) return `${DCS_PREFIX}${hex}`;
  return `msg_send host_id=0x1704 cmd_set=0x${cmdSet.toString(16)} cmd_id=0x${cmdId.toString(16)} data=0x${hex}`;
}

export class DcsSession {
  private seq = 0x1800;
  private readonly link: DcsLink;

  constructor(link: DcsLink) {
    this.link = link;
  }

  private async shell(cmd: string, timeoutMs: number): Promise<Uint8Array> {
    const seq = this.seq;
    this.seq = (this.seq + 1) & 0xffff;
    const blob = await this.link.exchange(dcsShellFrame(cmd, seq), timeoutMs, (raw) =>
      parseDumlFrames(raw).some((frame) => isShellReply(frame) && latin1.decode(frame.payload).includes("msg_send end")));

    const frames = parseDumlFrames(blob).filter(isShellReply);
    if (frames.length === 0) throw new Error("DCS shell: no reply");
    const text = frames.map((frame) => latin1.decode(frame.payload)).join("");
    return parseShellResponse(text);
  }

  async request(cmdSet: number, cmdId: number, payload: Uint8Array, timeoutMs = 10_000): Promise<Uint8Array> {
    return this.shell(msgSendCommand(cmdSet, cmdId, payload), timeoutMs);
  }

  private async uploadBlock(nameBytes: Uint8Array, block: Uint8Array, index: number): Promise<void> {
    const offset = index * 512;
    const totalBytes = offset + 512;

    // op 1: announce the block size and the file name
    const op1 = new Uint8Array(1 + 4 + 1 + nameBytes.length + 1 + 5);
    let at = 0;
    op1[at++] = 1;
    op1[at++] = totalBytes & 0xff;
    op1[at++] = (totalBytes >>> 8) & 0xff;
    op1[at++] = (totalBytes >>> 16) & 0xff;
    op1[at++] = (totalBytes >>> 24) & 0xff;
    op1[at++] = nameBytes.length + 1;
    op1.set(nameBytes, at);
    at += nameBytes.length;
    op1[at++] = 0; // NUL-terminated name
    op1.set([0, 3, 0, 0, 2], at);

    const reply1 = await this.request(0, 0x2a, op1);
    if (reply1[0] !== 0) throw new Error(`DCS upload block ${index}: op1 failed (${reply1[0]})`);
    if (reply1.length >= 14) {
      const existingOffset = (reply1[10] | (reply1[11] << 8) | (reply1[12] << 16) | (reply1[13] << 24)) >>> 0;
      if (existingOffset !== offset) {
        throw new Error(`DCS upload block ${index}: expected offset ${offset}, got ${existingOffset}`);
      }
    }

    // op 2: the first 471 bytes of the block
    const op2 = new Uint8Array(5 + 471);
    op2[0] = 2;
    op2.set(block.subarray(0, 471), 5);
    const reply2 = await this.request(0, 0x2a, op2);
    if (reply2[0] !== 0) throw new Error(`DCS upload block ${index}: op2 failed (${reply2[0]})`);

    // op 3: MD5 of the full 512-byte block
    const op3 = new Uint8Array(1 + 16);
    op3[0] = 3;
    op3.set(md5(block), 1);
    const reply3 = await this.request(0, 0x2a, op3);
    if (reply3.length !== 1 || reply3[0] !== 0) {
      throw new Error(`DCS upload block ${index}: op3 failed (${reply3[0] ?? "empty"})`);
    }
  }

  private async importFile(exportDir: string, name: string): Promise<void> {
    const source = enc.encode(`${exportDir}/${name}`);
    const importPayload = new Uint8Array(1 + 2 + source.length + 1);
    importPayload[0] = 2;
    importPayload[1] = source.length & 0xff;
    importPayload[2] = (source.length >>> 8) & 0xff;
    importPayload.set(source, 3);

    const imported = await this.request(0x50, 0x10, importPayload);
    if (imported.length !== 2 || imported[0] !== 0 || imported[1] !== 2) {
      throw new Error(`DCS import_file failed (${formatHexBytes(imported)})`);
    }

    const fileName = enc.encode(name);
    const existPayload = new Uint8Array(1 + 2 + fileName.length + 1);
    existPayload[0] = 8;
    existPayload[1] = fileName.length & 0xff;
    existPayload[2] = (fileName.length >>> 8) & 0xff;
    existPayload.set(fileName, 3);

    const done = await this.request(0x50, 0x10, existPayload, 30_000);
    if (done.length < 2 || done[0] !== 0x07 || done[1] !== 0x08) {
      throw new Error(`DCS import_exist failed (${formatHexBytes(done) || "empty"})`);
    }
  }

  /** Upload a 512-aligned tar and import it; `import_exist` returns 07 08 on success. */
  async uploadAndImport(
    exportDir: string,
    name: string,
    data: Uint8Array,
    onBlock?: (done: number, total: number) => void,
  ): Promise<void> {
    if (data.length % 512 !== 0) throw new Error("DCS tar length must be a multiple of 512");

    const nameBytes = enc.encode(name);
    const blockCount = data.length / 512;
    for (let index = 0; index < blockCount; index++) {
      const offset = index * 512;
      const block = data.subarray(offset, offset + 512);
      await this.uploadBlock(nameBytes, block, index);
      onBlock?.(index + 1, blockCount);
    }
    await this.importFile(exportDir, name);
  }
}
