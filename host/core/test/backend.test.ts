// The border between the backends and everything else: hosts ask a backend, never the layout.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { backendOf } from "../src/backend.ts";
import { firmwareInfo } from "../src/contract.ts";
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
  assert.deepEqual(found.filter((p) => !allowed.includes(p)), [], "ask backendOf(firmware) instead: an operation, or what it `can` do");
});

test("hosts reach the layout-dependent operations through a backend only", () => {
  const free = ["BOOT_MODES", "usbSwitchWanted", "writeData"];
  for (const { path, text } of sources) {
    if (path === "core/src/backend.ts") continue;
    assert.deepEqual(imports(text, "install").filter((n) => !free.includes(n)), [], `${path} imports from install.ts`);
    if (!path.startsWith("core/src/flat"))
      assert.deepEqual([...imports(text, "flatbackend"), ...imports(text, "flatinstall"), ...imports(text, "flatsession")].filter((n) => n !== "parseFlatIndex"), [], path);
    if (path.startsWith("core/")) continue;
    assert.deepEqual(imports(text, "installed").filter((n) => n === "readInstalledMods"), [], `${path}: use installedModsOf`);
    assert.deepEqual(imports(text, "tgd").filter((n) => n === "status" || n === "start"), [], `${path}: use statusOf`);
    // what is left of tgd in the hosts exists on the versioned layout only
    for (const [, command] of text.matchAll(/\btgd(?:Ok)?\([^"`]*?, ["`]([a-z-]+)/g))
      assert.ok(["leave-ram", "power", "rollback", "usb"].includes(command), `${path}: tgd ${command} belongs in a backend`);
  }
});

test("the firmware picks the backend; unknown firmware gets the versioned one", () => {
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902")), n3 = backendOf(firmwareInfo("01.00.0900", "zv300"));
  assert.notEqual(g3, n3);
  assert.equal(backendOf(null), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv902")), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv300")), n3, "an unknown N3 firmware is still an N3");
  assert.deepEqual(g3.can, { ramInstall: true, usbMode: true });
  assert.deepEqual(n3.can, { ramInstall: false, usbMode: false });
});

test("the Goggles 3 backend never opens the service channel", async () => {
  const commands: string[] = [];
  const dev: Device = {
    label: "fake-g3", firmware: firmwareInfo("01.00.1600", "zv902"), permissive: true,
    async sh(cmd) { commands.push(cmd); return { out: "TG_NO_TGD", code: 0 }; },
    async push() {}, async pull() { return new Uint8Array(); },
  };
  const service = async () => { throw new Error("opened the service channel"); };
  await backendOf(dev.firmware).uninstall(dev, false, { log: () => {}, service });
  assert.ok(commands.length > 0);
});
