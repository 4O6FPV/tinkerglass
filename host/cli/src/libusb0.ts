/// <reference types="w3c-web-usb" />
// The calls of libusb-win32's kernel driver (libusb0.sys), which DJI Assistant installs for the goggles' bulk interfaces,
// over DeviceIoControl. Codes and request layout: driver_api.h of libusb-win32. host/core/src/usb0.ts makes WebUSB of them.
import { device } from "../../core/src/contract.ts";
import type { Usb0Info, Usb0Ops } from "../../core/src/usb0.ts";

// CTL_CODE(FILE_DEVICE_UNKNOWN, fn, method, FILE_ANY_ACCESS)
const code = (fn: number, method: 0 | 1 | 2) => (0x22 << 16) | (fn << 2) | method;
export const IOCTL = {
  configure: code(0x801, 0), descriptor: code(0x809, 0), write: code(0x80a, 1), read: code(0x80b, 2),
  reset: code(0x80e, 0), claim: code(0x815, 0), release: code(0x816, 0),
} as const;

const TIMEOUT_MS = 5000;
const MAX_DEVICES = 32;
const DEVICE = 1, CONFIG = 2, STRING = 3;

/** A libusb_request: the timeout, then up to five 32-bit values. */
export function request(...values: number[]): Buffer {
  const b = Buffer.alloc(24);
  [TIMEOUT_MS, ...values].forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4));
  return b;
}

/** One open device: runs a request, resolves to the bytes returned in (or taken from) `data`. */
export interface Handle {
  ioctl(code: number, request: Uint8Array, data: Uint8Array | null): Promise<number>;
  close(): void;
}

const TRANSFER: USBEndpointType[] = ["bulk", "isochronous", "bulk", "interrupt"];

/** A configuration descriptor with its interfaces and endpoints; null when it is none. */
export function parseConfig(b: Buffer): USBConfiguration | null {
  if (b.length < 9 || b[1] !== CONFIG) return null;
  const interfaces: { interfaceNumber: number; claimed: boolean; alternate: unknown; alternates: { endpoints: unknown[] }[] }[] = [];
  for (let at = 0, end = Math.min(b.readUInt16LE(2), b.length); at + 2 <= end && b[at] >= 2 && at + b[at] <= end; at += b[at]) {
    if (b[at + 1] === 4 && b[at] >= 9) {
      const alternate = { alternateSetting: b[at + 3], interfaceClass: b[at + 5], interfaceSubclass: b[at + 6], interfaceProtocol: b[at + 7], endpoints: [] };
      const known = interfaces.find((i) => i.interfaceNumber === b[at + 2]);
      if (known) known.alternates.push(alternate);
      else interfaces.push({ interfaceNumber: b[at + 2], claimed: false, alternate, alternates: [alternate] });
    } else if (b[at + 1] === 5 && b[at] >= 7) {
      interfaces.at(-1)?.alternates.at(-1)?.endpoints.push({
        endpointNumber: b[at + 2] & 0x0f, direction: b[at + 2] & 0x80 ? "in" : "out", type: TRANSFER[b[at + 3] & 3], packetSize: b.readUInt16LE(at + 4),
      });
    }
  }
  return { configurationValue: b[5], interfaces } as unknown as USBConfiguration;
}

async function descriptor(h: Handle, type: number, index: number, length: number, language = 0): Promise<Buffer> {
  const data = Buffer.alloc(length);
  return data.subarray(0, await h.ioctl(IOCTL.descriptor, request(type, index, language), data).catch(() => 0));
}

/** The device descriptor when it is one of DJI's: the app's page can ask for any path, and gets no other device. */
async function djiDescriptor(h: Handle): Promise<Buffer | null> {
  const d = await descriptor(h, DEVICE, 0, 18);
  return d.length === 18 && d.readUInt16LE(8) === device.usb.vid ? d : null;
}

async function describe(path: string, h: Handle): Promise<Usb0Info | null> {
  const d = await djiDescriptor(h);
  if (!d) return null;
  const text = async (index: number) => {
    const s = index ? await descriptor(h, STRING, index, 255, 0x0409) : Buffer.alloc(0);
    return s.length > 2 ? s.toString("utf16le", 2, Math.min(s[0], s.length)) : "";
  };
  const configurations: USBConfiguration[] = [];
  for (let i = 0; i < d[17]; i++) {
    const config = parseConfig(await descriptor(h, CONFIG, i, 4096));
    if (config) configurations.push(config);
  }
  return { path, vendorId: device.usb.vid, productId: d.readUInt16LE(10), productName: await text(d[15]), serialNumber: await text(d[16]), configurations };
}

/** The driver calls of host/core/src/usb0.ts on what `openPath` opens (null: no such device). */
export function usb0Ops(openPath: (path: string) => Handle | null): Usb0Ops & { closeAll(): void } {
  const handles = new Map<string, Handle>();
  const at = (path: string) => {
    const h = handles.get(path);
    if (!h) throw new Error("the USB device is closed");
    return h;
  };
  return {
    async list() {
      const found: Usb0Info[] = [];
      for (let i = 1; i <= MAX_DEVICES; i++) {
        const path = `\\\\.\\libusb0-${String(i).padStart(4, "0")}`, h = openPath(path);
        if (!h) continue;
        try {
          const info = await describe(path, h);
          if (info) found.push(info);
        } finally { h.close(); }
      }
      return found;
    },
    async open(path) {
      if (handles.has(path)) return;
      if (!/^\\\\\.\\libusb0-\d{4}$/.test(path)) throw new Error("not a libusb0 device");
      const h = openPath(path);
      if (!h) throw new Error("Windows did not open the USB device (is DJI Assistant running?)");
      const dji = await djiDescriptor(h);
      if (dji && !handles.has(path)) { handles.set(path, h); return; }
      h.close();
      if (!dji) throw new Error("not a DJI device");
    },
    async close(path) {
      const h = handles.get(path);
      handles.delete(path);
      h?.close();   // which also releases its interfaces
    },
    closeAll() {
      for (const h of handles.values()) h.close();
      handles.clear();
    },
    async control(path, op, value) { await at(path).ioctl(IOCTL[op], request(value), null); },
    write: async (path, endpoint, data) => at(path).ioctl(IOCTL.write, request(endpoint), data),
    async read(path, endpoint, length) {
      const data = Buffer.alloc(length), h = at(path);
      for (;;) {
        const start = Date.now();
        try { return new Uint8Array(data.subarray(0, await h.ioctl(IOCTL.read, request(endpoint), data))); }
        // the driver ends a read after the timeout; a WebUSB read waits until there is something
        catch (e) { if (Date.now() - start < TIMEOUT_MS - 200) throw e; }
      }
    },
  };
}

/** The driver calls on this computer; null anywhere but on Windows. */
export async function windowsUsb0(): Promise<ReturnType<typeof usb0Ops> | null> {
  if (process.platform !== "win32") return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const koffi: any = (await import("koffi")).default;
  const k = koffi.load("kernel32.dll");
  const CreateFileW = k.func("void * __stdcall CreateFileW(const char16 *name, uint32 access, uint32 share, void *sec, uint32 disp, uint32 flags, void *tmpl)");
  const CreateEventW = k.func("void * __stdcall CreateEventW(void *sec, int manual, int initial, void *name)");
  const DeviceIoControl = k.func("int __stdcall DeviceIoControl(void *handle, uint32 code, const void *in, uint32 inLen, void *out, uint32 outLen, void *returned, void *overlapped)");
  const GetOverlappedResult = k.func("int __stdcall GetOverlappedResult(void *handle, void *overlapped, _Out_ uint32 *bytes, int wait)");
  const CancelIoEx = k.func("int __stdcall CancelIoEx(void *handle, void *overlapped)");
  const CloseHandle = k.func("int __stdcall CloseHandle(void *handle)");
  const GetLastError = k.func("uint32 __stdcall GetLastError()");
  const PENDING = 997;
  const OVERLAPPED = koffi.struct({ Internal: "uintptr_t", InternalHigh: "uintptr_t", Offset: "uint32", OffsetHigh: "uint32", hEvent: "void *" });
  return usb0Ops((path) => {
    // read and write, shared, existing, overlapped: a read and a write are under way at the same time
    const file = CreateFileW(path, 0xc0000000, 3, null, 3, 0x40000000, null);
    if (!file || BigInt.asIntN(64, koffi.address(file)) === -1n) return null;
    let running = 0, closed = false;
    const free = () => { if (closed && !running) CloseHandle(file); };
    return {
      async ioctl(code, input, data) {
        if (closed) throw new Error("the USB device is closed");
        // the driver writes to all of these until the request ended: they are kept until then
        const event = CreateEventW(null, 1, 0, null), overlapped = koffi.alloc(OVERLAPPED, 1);
        koffi.encode(overlapped, OVERLAPPED, { Internal: 0, InternalHigh: 0, Offset: 0, OffsetHigh: 0, hEvent: event });
        running++;
        try {
          const failed = () => new Error(`the USB driver refused request 0x${code.toString(16)} (Windows error ${GetLastError()})`);
          if (!DeviceIoControl(file, code, input, input.byteLength, data, data?.byteLength ?? 0, null, overlapped) && GetLastError() !== PENDING) throw failed();
          const got = [0];
          const ok = await new Promise<number>((resolve, reject) =>
            GetOverlappedResult.async(file, overlapped, got, 1, (e: unknown, r: number) => e ? reject(e) : resolve(r)));
          if (!ok) {
            GetOverlappedResult(file, overlapped, got, 0);   // Windows keeps the error for each thread: ask again on this one
            throw failed();
          }
          return got[0];
        } finally {
          running--;
          CloseHandle(event);
          koffi.free(overlapped);
          free();
        }
      },
      close() {
        if (closed) return;
        closed = true;
        CancelIoEx(file, null);
        free();
      },
    };
  });
}
