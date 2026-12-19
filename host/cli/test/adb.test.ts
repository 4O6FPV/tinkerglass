import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { device } from "../../core/src/contract.ts";
import { readyLine } from "../src/adb.ts";
import "../src/commands.ts";
import { commands } from "../src/registry.ts";

test("tg adb --serial opens only the matching DJI USB device, never a fallback", async () => {
  const fake = `export class WebUSB {
    async getDevices() {
      return [[${device.usb.vid}, "other"], [${device.usb.vid}, "chosen"], [0, "missing"]].map(([vendorId, serialNumber]) => ({
        vendorId, serialNumber, productName: "Goggles", async open() { throw Error("opened " + serialNumber); }
      }));
    }
  }`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === "usb" ? { url: `data:text/javascript,${encodeURIComponent(fake)}`, shortCircuit: true }
      : next(specifier, context);
  } });
  try {
    const adb = async (serial: string) => commands.adb.run({ cmd: "adb", pos: [], json: false,
      flags: new Map([["serial", serial]]) }, () => {});
    await assert.rejects(adb("chosen"), { message: "opened chosen" });
    await assert.rejects(adb("missing"), /no DJI USB device matches/);
  } finally {
    hook.deregister();
  }
});

test("a server program that cannot start fails the readiness wait, not the process", async () => {
  const p = spawn(join(tmpdir(), "tg-no-such-program"), [], { stdio: ["pipe", "pipe", "pipe"] });
  await assert.rejects(readyLine(p, "listening", 5000, "the server"), /^Error: the server could not start: spawn .* ENOENT$/);
});
