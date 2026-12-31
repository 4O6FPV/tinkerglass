// Which USB device `tg adb` and the N3's service channel act on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { device } from "../../core/src/contract.ts";
import { pickGoggles, usbSerialFor } from "../src/usbpick.ts";

const dev = (productName: string, serialNumber: string, busNumber = 1, portNumbers: number[] = [1], vendorId: number = device.usb.vid) =>
  ({ vendorId, productName, serialNumber, device: { busNumber, portNumbers } }) as unknown as USBDevice;

test("the goggles are picked next to a drone or a controller", () => {
  const g = dev("DJI Goggles 3", "G");
  assert.equal(pickGoggles([dev("DJI Avata", "D"), g, dev("Goggles", "x", 1, [3], 1)]), g);
  assert.equal(pickGoggles([]), undefined);
  const unnamed = dev("", "U");
  assert.equal(pickGoggles([unnamed]), unnamed, "the only DJI device, whatever it is called");
});

test("two goggles are never guessed between", () => {
  assert.throws(() => pickGoggles([dev("DJI Goggles 3", "a"), dev("DJI Goggles N3", "b", 1, [2])]), /several DJI devices match .*usb:1-2/);
});

test("a usb:<bus>-<port> path tells two identical goggles with one serial apart", () => {
  const a = dev("DJI Goggles N3", "0123", 1, [2]), b = dev("DJI Goggles N3", "0123", 1, [4, 3]);
  assert.equal(pickGoggles([a, b], "usb:1-2"), a);
  assert.equal(pickGoggles([a, b], "usb:1-4.3"), b);
  assert.throws(() => pickGoggles([a, b], "0123"), /several/);
  assert.throws(() => pickGoggles([a, b], "usb:1-4"), /no DJI USB device matches usb:1-4/);
});

test("a serial that does not match is refused, also with one device attached", () => {
  assert.throws(() => pickGoggles([dev("DJI Goggles N3", "a")], "b"), /no DJI USB device matches b/);
});

test("the DUML interface is the one of the goggles ADB reached, never others left alone on USB", async () => {
  const reached = { usbSerial: async () => "A" }, other = dev("DJI Goggles N3", "B");
  const s = await usbSerialFor(undefined, reached, "setting the clock");
  assert.equal(s, "A");
  assert.throws(() => pickGoggles([other], s), /no DJI USB device matches A/);
  assert.equal(await usbSerialFor("usb:1-2", reached, "x"), "usb:1-2", "a named device wins");
  assert.equal(await usbSerialFor(undefined, null, "x"), undefined, "without ADB: the only goggles on USB");
  await assert.rejects(usbSerialFor(undefined, { usbSerial: async () => undefined }, "setting the clock"), /^Error: setting the clock: adb does not say/);
});
