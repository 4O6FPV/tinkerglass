/// <reference types="w3c-web-usb" />
// WebUSB over libusb-win32 (libusb0.sys), the driver DJI Assistant binds the goggles' DUML interface to on Windows, which
// neither Chrome's WebUSB nor libusb can open. The driver calls are the host's (host/cli/src/libusb0.ts); `tg` makes them
// itself, the desktop app's page through the app. Only what enableAdb (usb.ts) and the blackbox link use of WebUSB is here.
import { DUML_PORTS } from "./duml.ts";

export interface Usb0Info {
  path: string;
  vendorId: number;
  productId: number;
  productName: string;
  serialNumber: string;
  configurations: USBConfiguration[];
}

/** The driver calls: plain values only, so that they can cross to another process. */
export interface Usb0Ops {
  /** the present devices of this vendor; Windows gives every interface of the goggles a device of its own */
  list(vendorId: number): Promise<Usb0Info[]>;
  open(path: string): Promise<void>;
  close(path: string): Promise<void>;
  control(path: string, op: "configure" | "claim" | "release" | "reset", value: number): Promise<void>;
  write(path: string, endpoint: number, data: Uint8Array): Promise<number>;
  read(path: string, endpoint: number, length: number): Promise<Uint8Array>;
}

const POLL_MS = 500;

const bytes = (data: BufferSource) => data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

function usb0Device(ops: Usb0Ops, info: Usb0Info): USBDevice {
  let opened = false, configuration: USBConfiguration | undefined = info.configurations[0];
  const { path } = info;
  const device = {
    vendorId: info.vendorId, productId: info.productId, productName: info.productName, serialNumber: info.serialNumber,
    configurations: info.configurations,
    get opened() { return opened; },
    get configuration() { return configuration; },
    async open() { if (!opened) { await ops.open(path); opened = true; } },
    async close() { if (opened) { opened = false; await ops.close(path); } },
    async selectConfiguration(value: number) {
      const next = info.configurations.find((c) => c.configurationValue === value);
      if (!next) throw new Error(`no USB configuration ${value}`);
      if (next !== configuration) await ops.control(path, "configure", value);
      configuration = next;
    },
    claimInterface: (n: number) => ops.control(path, "claim", n),
    releaseInterface: (n: number) => ops.control(path, "release", n),
    clearHalt: (direction: USBDirection, endpoint: number) => ops.control(path, "reset", endpoint | (direction === "in" ? 0x80 : 0)),
    transferOut: async (endpoint: number, data: BufferSource) => ({ status: "ok", bytesWritten: await ops.write(path, endpoint, bytes(data)) }),
    async transferIn(endpoint: number, length: number) {
      const got = await ops.read(path, endpoint | 0x80, length);
      return { status: "ok", data: new DataView(got.buffer, got.byteOffset, got.byteLength) };
    },
  };
  return device as unknown as USBDevice;
}

/** The DUML interfaces under libusb0 as a WebUSB `USB`: a device stays the same object while it is there. */
export function makeUsb0(ops: Usb0Ops, vendorId: number): USB {
  const known = new Map<string, USBDevice>(), listeners = new Set<(e: USBConnectionEvent) => void>();
  const duml = new Set(DUML_PORTS.map((p) => p.iface));
  let timer: ReturnType<typeof setInterval> | undefined;
  const getDevices = async (): Promise<USBDevice[]> => {
    const now = (await ops.list(vendorId)).filter((d) => d.configurations.some((c) => c.interfaces.some((i) => duml.has(i.interfaceNumber))));
    for (const d of now) if (!known.has(d.path)) known.set(d.path, usb0Device(ops, d));
    for (const [path, device] of known) if (!now.some((d) => d.path === path)) {
      known.delete(path);
      for (const listener of listeners) listener({ device } as USBConnectionEvent);
    }
    return [...known.values()];
  };
  // the driver reports no unplugging: look for it while someone listens
  return {
    getDevices,
    async requestDevice() {
      const [device] = await getDevices();
      if (!device) throw new Error("no DJI device under libusb0");
      return device;
    },
    addEventListener(type: string, listener: (e: USBConnectionEvent) => void) {
      if (type !== "disconnect") return;
      listeners.add(listener);
      timer ??= setInterval(() => void getDevices().catch(() => {}), POLL_MS);
    },
    removeEventListener(_: string, listener: (e: USBConnectionEvent) => void) {
      listeners.delete(listener);
      if (!listeners.size) { clearInterval(timer); timer = undefined; }
    },
  } as unknown as USB;
}
