// dji_services command transport for the N3 two-domain /vendor push (docs/t1-enforcing.md).
// Pure frame matching and a retrying ServiceRunner over an abstract raw link; the CLI/WebUSB
// transports supply the USB read/write side.
import type { N3Adb } from "./contract.ts";
import { blackboxServiceFrame } from "./duml.ts";
import type { ServiceRunner } from "./vendorpush.ts";

export interface DumlFrame {
  sender: number;
  receiver: number;
  seq: number;
  cmdType: number;
  cmdSet: number;
  cmdId: number;
  payload: Uint8Array;
}

/** Split a raw DUML byte stream into complete frames (0x55, len, flags, crc8, route, payload, crc16). */
export function parseDumlFrames(blob: Uint8Array): DumlFrame[] {
  const out: DumlFrame[] = [];
  let i = 0;
  while (i + 4 <= blob.length) {
    if (blob[i] !== 0x55) { i++; continue; }
    const len = blob[i + 1] | ((blob[i + 2] & 0x03) << 8);
    if (len < 13 || i + len > blob.length) { i++; continue; }
    out.push({
      sender: blob[i + 4], receiver: blob[i + 5],
      seq: blob[i + 6] | (blob[i + 7] << 8), cmdType: blob[i + 8],
      cmdSet: blob[i + 9], cmdId: blob[i + 10],
      payload: blob.slice(i + 11, i + len - 2),
    });
    i += len;
  }
  return out;
}

/** Reply payload for a blackbox service request: sender=n3.target, receiver=n3.sender, same seq/set/id. */
export function blackboxReplyPayload(blob: Uint8Array, seq: number, n3: N3Adb): Uint8Array | null {
  for (const f of parseDumlFrames(blob)) {
    if (f.sender === n3.target && f.receiver === n3.sender && f.seq === (seq & 0xffff) &&
        f.cmdSet === n3.cmd_set && f.cmdId === n3.cmd_id) return f.payload;
  }
  return null;
}

/** Raw USB side: send one frame and return whatever reply bytes arrived within the timeout (or null). */
export interface BlackboxLink {
  exchange(frame: Uint8Array, timeoutMs: number): Promise<Uint8Array | null>;
}

export interface BlackboxRunnerOpts {
  timeoutMs?: number;
  retries?: number;
  busyDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** dji_blackbox reply status bytes: 00 system() returned 0 (command succeeded), e8 shell ran / grep miss,
 *  d7 exporter busy (retry), e0 no handler at this cmd_set/cmd_id. */
export function blackboxStatus(payload: Uint8Array | null): number | null {
  return payload && payload.length ? payload[0] : null;
}

/** ServiceRunner over a BlackboxLink: sends blackboxServiceFrame with a fresh seq, waits for the matching
 *  reply, retries on busy/timeout, accepts 0x00 and 0xe8 (callers verify files themselves). */
export function makeBlackboxServiceRunner(n3: N3Adb, link: BlackboxLink, opts: BlackboxRunnerOpts = {}): ServiceRunner {
  const timeoutMs = opts.timeoutMs ?? 10000;
  const retries = opts.retries ?? 5;
  const busyDelayMs = opts.busyDelayMs ?? 300;
  const sleep = opts.sleep ?? defaultSleep;
  let seq = n3.seq & 0xffff;
  return async (cmd: string) => {
    let last = "no reply";
    for (let attempt = 0; attempt <= retries; attempt++) {
      const s = seq;
      seq = (seq + 1) & 0xffff;
      const frame = blackboxServiceFrame(cmd, s, n3);
      const blob = await link.exchange(frame, timeoutMs);
      const payload = blob ? blackboxReplyPayload(blob, s, n3) : null;
      const st = blackboxStatus(payload);
      if (st === 0x00 || st === 0xe8) return;
      if (st === 0xe0) throw new Error("dji_blackbox service command: no handler at this cmd_set/cmd_id");
      last = st === null ? "no reply" : `status 0x${st.toString(16)}`;
      if (attempt < retries) await sleep(busyDelayMs);
    }
    throw new Error(`dji_blackbox service command failed (${last})`);
  };
}

/** One raw exchange: the reply status byte (0x00 = exit 0, 0xe8 = ran non-zero), or null
 *  when nothing answered. A ServiceRunner accepts both and cannot answer questions;
 *  this can. Retries on busy like the runner. */
export async function blackboxStatusExchange(
  n3: N3Adb, link: BlackboxLink, cmd: string, opts: BlackboxRunnerOpts = {},
): Promise<number | null> {
  const timeoutMs = opts.timeoutMs ?? 10000;
  const retries = opts.retries ?? 5;
  const busyDelayMs = opts.busyDelayMs ?? 300;
  const sleep = opts.sleep ?? defaultSleep;
  let seq = n3.seq & 0xffff;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const s = seq;
    seq = (seq + 1) & 0xffff;
    const frame = blackboxServiceFrame(cmd, s, n3);
    const blob = await link.exchange(frame, timeoutMs);
    const payload = blob ? blackboxReplyPayload(blob, s, n3) : null;
    const st = blackboxStatus(payload);
    if (st !== null && st !== 0xd7) return st;
    if (attempt < retries) await sleep(busyDelayMs);
  }
  return null;
}

/** Minimal WebUSB-like device (browser navigator.usb and the Node `usb` package). */
export interface UsbLike {
  transferOut(endpointNumber: number, data: Uint8Array): Promise<unknown>;
  transferIn(endpointNumber: number, length: number): Promise<{ data?: { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } | null } | null>;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** BlackboxLink over USB bulk endpoints of an already-claimed DUML interface: send the frame and
 *  collect reply bytes until timeout or a short quiet gap after the first data. */
export function makeUsbBlackboxLink(dev: UsbLike, epOut: number, epIn: number, readMs = 150): BlackboxLink {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const TIMER = Symbol("timer");
  return {
    async exchange(frame: Uint8Array, timeoutMs: number): Promise<Uint8Array | null> {
      await dev.transferOut(epOut, frame);
      const deadline = Date.now() + timeoutMs;
      const chunks: Uint8Array[] = [];
      // Keep one read pending across the poll slices: racing a fresh transfer per slice and
      // dropping it loses a reply that arrives after the slice (N3 commands with `sync` take
      // longer than readMs; the data is consumed by the abandoned transfer and never seen).
      let pending: Promise<{ data?: { buffer: ArrayBufferLike; byteOffset: number; byteLength: number } | null } | null> | null = null;
      while (Date.now() < deadline) {
        if (!pending) pending = dev.transferIn(epIn, 1024).catch(() => null);
        const wait = Math.min(readMs, Math.max(1, deadline - Date.now()));
        const r = await Promise.race([pending, sleep(wait).then(() => TIMER)]);
        if (typeof r === "symbol") continue;
        pending = null;
        if (r?.data?.byteLength) {
          chunks.push(new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength)));
          // one reply frame per exchange; do not start an extra read that could eat the next reply
          break;
        }
      }
      return chunks.length ? concatBytes(chunks) : null;
    },
  };
}
