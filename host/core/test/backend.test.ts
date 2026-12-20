// The border between the backends and everything else: hosts ask a backend, never the layout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../leftovers.ts";
import { backendOf, logOf, partOf } from "../src/backend.ts";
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
  assert.deepEqual(found.filter((p) => !allowed.includes(p)), [], "ask backendOf(firmware) instead: an operation, or whether it has the part");
});

test("hosts reach the layout-dependent operations through a backend only", () => {
  const free = ["BOOT_MODES", "usbSwitchWanted", "writeData"];
  for (const { path, text } of sources) {
    if (path === "core/src/backend.ts") continue;
    assert.deepEqual(imports(text, "install").filter((n) => !free.includes(n)), [], `${path} imports from install.ts`);
    if (!path.startsWith("core/src/flat"))
      assert.deepEqual([...imports(text, "flatbackend"), ...imports(text, "flatinstall"), ...imports(text, "flatsession")].filter((n) => n !== "parseFlatIndex"), [], path);
    if (!["core/src/install.ts", "core/src/tgd.ts"].includes(path))
      assert.deepEqual(imports(text, "tgd").filter((n) => n === "log"), [], `${path}: use logOf`);
    if (path.startsWith("core/")) continue;
    assert.deepEqual(imports(text, "installed").filter((n) => n === "readInstalledMods"), [], `${path}: use installedModsOf`);
    assert.deepEqual(imports(text, "tgd").filter((n) => n === "status" || n === "start"), [], `${path}: use statusOf`);
    for (const [, command] of text.matchAll(/\btgd(?:Ok)?\([^"`]*?, ["`]([a-z-]+)/g)) assert.fail(`${path}: tgd ${command} belongs in a backend`);
  }
});

test("the firmware picks the backend; unknown firmware gets the versioned one", () => {
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902")), n3 = backendOf(firmwareInfo("01.00.0900", "zv300"));
  assert.notEqual(g3, n3);
  assert.equal(backendOf(null), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv902")), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv300")), n3, "an unknown N3 firmware is still an N3");
});

test("the optional parts: what each layout has, and an error that names the goggles", () => {
  const parts = (platform: string) => { const b = backendOf(firmwareInfo(null, platform)); return [!!b.ram, !!b.usbMode, !!b.rollback, !!b.killSwitch, !!b.power]; };
  assert.deepEqual(parts("zv902"), [true, true, true, true, true]);
  assert.deepEqual(parts("zv300"), [false, false, false, true, true]);
  const dev = { firmware: firmwareInfo("01.00.0900", "zv300") } as Device;
  assert.throws(() => partOf(dev, "usbMode", "the tinkerglass USB mode"), /^Error: the tinkerglass USB mode is not available on the DJI Goggles N3$/);
  assert.equal(partOf(dev, "power", "a reboot"), backendOf(dev.firmware).power);
});

test("reboot and switch-off go to each layout's tgd: the vendor one, or on the N3 its copy under /data", async () => {
  const calls = (platform: "zv902" | "zv300", version: string) => {
    const commands: string[] = [];
    const dev: Device = {
      label: `fake-${platform}`, firmware: firmwareInfo(version, platform), permissive: platform === "zv902",
      async sh(cmd) { commands.push(cmd); return { out: '{"ok":true}\n', code: 0 }; },
      async push() {}, async pull() { return new Uint8Array(); },
    };
    return { dev, commands };
  };
  const g3 = calls("zv902", "01.00.1600");
  assert.deepEqual(await backendOf(g3.dev.firmware).power!(g3.dev, "reboot"), { ok: true });
  assert.match(g3.commands[0], /^\/vendor\/tinkerglass\/current\/bin\/tgd power reboot /);
  const n3 = calls("zv300", "01.00.0900");
  assert.deepEqual(await backendOf(n3.dev.firmware).power!(n3.dev, "off"), { ok: true });
  assert.doesNotMatch(n3.commands[0], /^\/vendor\/tinkerglass\//, "the N3 has no versioned tgd");
  assert.match(n3.commands[0], /cmp -s \/vendor\/tg_tgd \/data\/tinkerglass\/current\/tgd .*; TG_CURRENT_DIR=\/data\/tinkerglass\/current \/data\/tinkerglass\/current\/tgd power off /);
});

test("a missing tgd on the N3 comes back as the error it is", async () => {
  const dev: Device = {
    label: "fake-n3", firmware: firmwareInfo("01.00.0900", "zv300"), permissive: false,
    async sh() { return { out: "cmp: /vendor/tg_tgd: No such file or directory\n", code: 1 }; },
    async push() {}, async pull() { return new Uint8Array(); },
  };
  const r = await backendOf(dev.firmware).power!(dev, "reboot");
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.error : "", /^tgd power: no answer \(.*No such file/);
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

test("the flat backend reads the log files themselves, the rotated one first", async () => {
  const dir = tmpDir("flat-log-"), log = join(dir, "tinkerglass.log");
  try {
    writeFileSync(`${log}.1`, "one\ntwo\n");
    writeFileSync(log, "three\0\0\nfour\n");
    const dev: Device = {
      label: "fake-n3", firmware: firmwareInfo("01.00.0900", "zv300"), permissive: false,
      async sh(cmd) {
        const r = spawnSync("sh", ["-c", cmd.replaceAll("/data/tinkerglass/log", dir)], { encoding: "utf8" });
        return { out: r.stdout, code: r.status ?? 1 };
      },
      async push() {}, async pull() { return new Uint8Array(); },
    };
    assert.equal(await logOf(dev, 3), "two\nthree\nfour\n");
    rmSync(`${log}.1`);
    assert.equal(await logOf(dev), "three\nfour\n");
    rmSync(log);
    assert.equal(await logOf(dev), "");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
