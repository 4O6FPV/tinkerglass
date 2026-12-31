import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { adbRunning, openedBy, stopAdb, usbHolders } from "../src/usb-holders.ts";

test("an adb server is recognised and stopped; something else on its port is not taken for one", async () => {
  const listen = async (answer: (request: string) => string) => {
    const s = createServer((c) => c.once("data", (b) => c.end(answer(b.toString()))));
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return { s, port: (s.address() as AddressInfo).port };
  };
  const asked: string[] = [];
  const adb = await listen((r) => { asked.push(r); if (r.endsWith("kill")) adb.s.close(); return "OKAY00040029"; });
  assert.equal(await adbRunning(adb.port), true);
  assert.equal((await usbHolders(0, adb.port, [])).adb, true);
  assert.equal((await usbHolders(0, adb.port, ["adb", "chrome"])).adb, true);
  assert.equal((await usbHolders(0, adb.port, ["chrome"])).adb, false, "it runs for another device");
  asked.length = 1;
  await stopAdb(adb.port);
  assert.deepEqual(asked, ["000chost:version", "0009host:kill"]);
  assert.equal(await adbRunning(adb.port), false);

  const other = await listen(() => "HTTP/1.1 400 Bad Request");
  assert.equal(await adbRunning(other.port), false);
  other.s.close();
});

test("the programs that have the goggles open are named, but not the app itself", { skip: process.platform !== "linux" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tg-holders-"));
  t.after(() => rm(root, { recursive: true }));
  const usb = async (name: string, files: Record<string, string>) => {
    await mkdir(join(root, "sys/bus/usb/devices", name), { recursive: true });
    for (const [f, s] of Object.entries(files)) await writeFile(join(root, "sys/bus/usb/devices", name, f), `${s}\n`);
  };
  const program = async (pid: number, exe: string, device: string) => {
    await mkdir(join(root, "proc", String(pid), "fd"), { recursive: true });
    await symlink(exe, join(root, "proc", String(pid), "exe"));
    await symlink(`/dev/bus/usb/${device}`, join(root, "proc", String(pid), "fd/7"));
  };
  await usb("3-2", { idVendor: "2ca3", busnum: "3", devnum: "30" });
  await usb("1-1", { idVendor: "046d", busnum: "1", devnum: "2" });
  await program(10, "/usr/bin/adb", "003/030");
  await program(11, "/opt/chrome (deleted)", "003/030");
  await program(12, "/usr/bin/mouse", "001/002");
  await program(13, "/opt/tinkerglass/tinkerglass", "003/030");
  assert.deepEqual(openedBy(0x2ca3, 13, root), ["adb", "chrome"]);
});
