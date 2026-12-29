// The border between the backends and everything else: hosts ask a backend, never the layout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../leftovers.ts";
import { backendOf, requirePart } from "../src/backend.ts";
import { firmwareInfo } from "../src/contract.ts";
import { bootAnchor, sinceBootMs } from "../src/flatbackend.ts";
import type { LinkGoggles } from "../src/goggles.ts";
import type { Device } from "../src/device.ts";

const HOST = resolve(fileURLToPath(import.meta.url), "../../..");
const sources = ["core/src", "cli/src", "web/src"].flatMap((dir) =>
  readdirSync(join(HOST, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|svelte)$/.test(f) && !/(^|\/)gen\//.test(f))
    .map((f) => ({ path: relative(HOST, join(HOST, dir, f)), text: readFileSync(join(HOST, dir, f), "utf8") })));
/** The names a file imports as values (not types) from a core module. */
const imports = (text: string, module: string): string[] =>
  [...text.matchAll(/^\s*import (type )?\{([^}]*)\} from "([^"]+)"/gm)]
    .filter((m) => !m[1] && m[3].endsWith(`/${module}.ts`))
    .flatMap((m) => m[2].split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type ")).map((n) => n.split(" as ")[0]));

test("only the backends and the flat layout's own modules look at the layout", () => {
  const allowed = ["backend", "contract", "flat", "flatinstall", "flatsession", "selinux", "vendorpush"].map((m) => `core/src/${m}.ts`);
  const found = sources.filter((s) => /installLayout|vendor_flat/.test(s.text)).map((s) => s.path);
  assert.deepEqual(found.filter((p) => !allowed.includes(p)), [], "ask backendOf(firmware) instead: an operation, or whether it has the part");
});

test("hosts reach the layout-dependent operations through a backend only", () => {
  // what a layout without the part never reaches (requirePart, `backend.usbMode`), or is no operation
  const free = ["BOOT_MODES", "canSwitch", "enterUsbMode", "maybeEnterUsbMode", "usbSwitchWanted"];
  for (const { path, text } of sources) {
    if (path === "core/src/backend.ts") continue;
    if (path !== "core/src/flatbackend.ts")   // a backend itself: it shares what the server does on both
      assert.deepEqual(imports(text, "install").filter((n) => !free.includes(n)), [], `${path} imports from install.ts`);
    if (!path.startsWith("core/src/flat"))
      assert.deepEqual([...imports(text, "flatbackend"), ...imports(text, "flatinstall"), ...imports(text, "flatsession")], [], path);
    if (path.startsWith("core/")) continue;
    assert.doesNotMatch(text, /\.link\.(start|setBoot|commit|settle|revert|uninstall)\(/, `${path}: ask a backend`);
  }
});

test("the firmware picks the backend; unknown firmware gets the versioned one", () => {
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902")), n3 = backendOf(firmwareInfo("01.00.0900", "zv300"));
  assert.notEqual(g3.usbMode, n3.usbMode);
  assert.deepEqual([g3.ownPaths, n3.ownPaths], [["/vendor/tinkerglass", "/data/tinkerglass"], ["/vendor/tg_*", "/data/tinkerglass"]]);
  assert.equal(backendOf(null), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv902")), g3);
  for (const version of ["01.00.1500", null]) assert.equal(backendOf(firmwareInfo(version, "zv300")), g3, `N3 on ${version}`);
});

test("the optional parts: what each layout has, and an error that names the goggles", () => {
  const parts = (platform: string, version: string) => { const b = backendOf(firmwareInfo(version, platform)); return [b.usbMode, b.rollback]; };
  assert.deepEqual(parts("zv902", "01.00.1600"), [true, true]);
  assert.deepEqual(parts("zv300", "01.00.1500"), [true, true]);
  assert.deepEqual(parts("zv300", "01.00.0900"), [false, false]);
  assert.throws(() => requirePart(firmwareInfo("01.00.0900", "zv300"), "usbMode", "the tinkerglass USB mode"), /^Error: the tinkerglass USB mode is not available on the DJI Goggles N3$/);
  requirePart(null, "rollback", "a rollback");
});

test("the Goggles 3 backend never opens the service channel", async () => {
  let asked = "";
  const status = { installed: false, session: { running: false } };
  const g = { via: "adb", status: async () => status, link: { lost: null, async uninstall() { asked += "uninstall "; return { message: "removed", uninstalled: { left: 0 } }; }, async setBoot() { asked += "boot "; return { message: "off" }; }, async setClock(utc: number, zone: number) { asked += `clock ${utc} ${zone}`; return "clock set"; } } } as unknown as LinkGoggles;
  const o = { log: () => {}, service: async () => { throw new Error("opened the service channel"); } };
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902"));
  await g3.uninstall(g, false, o);
  await g3.setBootMode(g, "off", o);
  assert.equal(await g3.setClock(g, () => ({ utcMs: 1_800_000_000_000, zoneMin: 60 }), o), "clock set");
  assert.equal(asked, "uninstall boot clock 1800000000000 60");
});

test("the N3's time since boot from a process's own stat (su may not read /proc/uptime there)", () => {
  assert.equal(sinceBootMs("5645 (cat) R 5643 5643 5643 0 -1 4210688 436 0 0 0 1 1 0 0 20 0 1 0 186373 10924032 863 18446744073709551615\n"), 1_863_730);
  assert.equal(sinceBootMs("7 (a b) c) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 42 0 0\n"), 420, "a name with spaces and a bracket");
  assert.equal(sinceBootMs("cat: /proc/self/stat: Permission denied\n"), null);
});

test("the N3's time since boot is anchored on the quickest read, not one that waited before it ran", async () => {
  const boot = Date.now() - 1_000_000, waits = [400, 0, 150];
  const stat = (ms: number) => `9 (cat) R 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${Math.floor(ms / 10)} 0 0\n`;
  const d = { async sh() {
    await new Promise((ok) => setTimeout(ok, waits.shift()));   // queued: the goggles read late
    return { out: stat(Date.now() - boot), code: 0 };
  } } as unknown as Device;
  const { at, hostMs } = await bootAnchor(d);
  // this computer's time when the goggles read `at`: within a tick (10 ms) and the timer's slack
  assert.ok(Math.abs(hostMs - (boot + at)) < 40, `off by ${hostMs - (boot + at)} ms`);
  await assert.rejects(bootAnchor({ async sh() { return { out: "Permission denied\n", code: 1 }; } } as unknown as Device), /could not be read/);
});
