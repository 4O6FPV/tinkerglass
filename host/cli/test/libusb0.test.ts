import assert from "node:assert/strict";
import { test } from "node:test";
import { IOCTL, request, usb0Ops, type Handle } from "../src/libusb0.ts";
import { isUsb0 } from "../src/winusb.ts";
import { makeUsb0 } from "../../core/src/usb0.ts";
import { resolvePipes } from "../../core/src/usb.ts";
import { DUML_PORTS } from "../../core/src/duml.ts";

const text = (s: string) => { const b = Buffer.from(s, "utf16le"); return Buffer.concat([Buffer.from([b.length + 2, 3]), b]); };
/** The descriptors of one interface of the goggles, as Windows gives each a device of its own. */
function descriptors(iface: number, vid = 0x2ca3): Record<string, Buffer> {
  const device = Buffer.alloc(18);
  device.set([18, 1]); device.writeUInt16LE(vid, 8); device.writeUInt16LE(0x0020, 10); device.set([1, 2, 1], 15);
  return {
    "1.0": device, "3.1": text("DJI Goggles 3"), "3.2": text("TESTSER1"),
    "2.0": Buffer.from([9, 2, 32, 0, 1, 1, 0, 0x80, 50, 9, 4, iface, 0, 2, 0xff, 0x43, 1, 0, 7, 5, iface, 2, 0, 2, 0, 7, 5, 0x81 + iface, 2, 0, 2, 0]),
  };
}

function driver(present: Record<string, Record<string, Buffer>>) {
  const calls: [number, number, string?][] = [], closed: string[] = [];
  const ops = usb0Ops((path): Handle | null => {
    const d = present[path.slice(-4)];
    return d ? {
      async ioctl(code, input, data) {
        const [, a, b] = new Uint32Array(new Uint8Array(input).buffer);
        if (code === IOCTL.descriptor) {
          const found = d[`${a}.${b}`];
          if (!found) throw new Error("no descriptor");
          return found.copy(Buffer.from(data!.buffer, data!.byteOffset, data!.length));
        }
        calls.push([code, a, ...(code === IOCTL.write ? [Buffer.from(data!).toString()] : [])] as [number, number, string?]);
        if (code === IOCTL.read) { data!.set(Buffer.from("reply")); return 5; }
        return data?.length ?? 0;
      },
      close() { closed.push(path.slice(-4)); },
    } : null;
  });
  return { ops, calls, closed };
}

test("libusb0 request codes and layout are libusb-win32's", () => {
  assert.deepEqual(IOCTL, { configure: 0x222004, descriptor: 0x222024, write: 0x222029, read: 0x22202e, reset: 0x222038, claim: 0x222054, release: 0x222058 });
  const r = request(0x85, 512);
  assert.equal(r.length, 24);
  assert.deepEqual([r.readUInt32LE(0), r.readUInt32LE(4), r.readUInt32LE(8)], [5000, 0x85, 512]);
});

test("the DUML interface under libusb0 works as a WebUSB device; other interfaces and vendors are left out", async () => {
  const { ops, calls } = driver({ "0001": descriptors(4, 0x1234), "0002": descriptors(3), "0003": descriptors(4) });
  const usb = makeUsb0(ops), devices = await usb.getDevices();
  assert.equal(devices.length, 1);
  const [d] = devices;
  assert.deepEqual([d.productName, d.serialNumber], ["DJI Goggles 3", "TESTSER1"]);
  assert.equal((await usb.getDevices())[0], d, "the same device stays the same object");
  await assert.rejects(d.transferOut(4, new Uint8Array(1)), /closed/);
  await d.open();
  assert.deepEqual(resolvePipes(d, DUML_PORTS)[0], { iface: 4, epOut: 4, epIn: 5 });
  await d.claimInterface(4);
  await d.transferOut(4, Buffer.from("hello"));
  const got = (await d.transferIn(5, 1024)).data!;
  assert.equal(new TextDecoder().decode(got), "reply");
  assert.deepEqual(calls, [[IOCTL.claim, 4], [IOCTL.write, 4, "hello"], [IOCTL.read, 0x85]]);
  await d.close();
});

test("no other vendor's device opens, whatever path is asked for", async () => {
  const { ops, closed } = driver({ "0001": descriptors(4, 0x1234) }), path = "\\\\.\\libusb0-0001";
  await assert.rejects(ops.open(path), /not a DJI device/);
  assert.deepEqual(closed, ["0001"]);
  await assert.rejects(ops.write(path, 4, new Uint8Array(1)), /closed/);
  await assert.rejects(ops.open("C:\\0001"), /not a libusb0 device/);
  assert.deepEqual(closed, ["0001"], "nothing else is even opened");
});

test("a device that is gone is told as a disconnect", async () => {
  const present: Record<string, Record<string, Buffer>> = { "0001": descriptors(4) };
  const usb = makeUsb0(driver(present).ops), [d] = await usb.getDevices();
  const gone = new Promise<USBDevice>((resolve) => {
    const listener = (e: USBConnectionEvent) => { usb.removeEventListener("disconnect", listener); resolve(e.device); };
    usb.addEventListener("disconnect", listener);
  });
  delete present["0001"];
  assert.equal(await gone, d);
});

test("closing everything ends what a page left open, and the device can be opened again", async () => {
  const { ops, closed } = driver({ "0001": descriptors(4) }), path = "\\\\.\\libusb0-0001";
  await ops.open(path);
  ops.closeAll();
  assert.deepEqual(closed, ["0001"]);
  await assert.rejects(ops.read(path, 0x85, 8), /closed/);
  await ops.open(path);
  assert.equal(Buffer.from(await ops.read(path, 0x85, 8)).toString(), "reply");
});

test("DJI Assistant's driver is known under both of its service names", () => {
  for (const service of ["libusb0", "libusb0_device"]) assert.ok(isUsb0(service), service);
  for (const service of ["WinUSB", "usbccgp", ""]) assert.ok(!isUsb0(service), service);
});
