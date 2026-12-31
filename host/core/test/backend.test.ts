// The border between the backend and everything else: hosts ask backendOf(), never install.ts directly.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { backendOf, requirePart } from "../src/backend.ts";
import { firmwareInfo } from "../src/contract.ts";
import type { LinkGoggles } from "../src/goggles.ts";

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

test("hosts reach install operations through backendOf() only", () => {
  // what is shared by callers outside the backend
  const free = ["BOOT_MODES", "canSwitch", "enterUsbMode", "maybeEnterUsbMode", "usbSwitchWanted"];
  for (const { path, text } of sources) {
    if (path === "core/src/backend.ts") continue;
    assert.deepEqual(imports(text, "install").filter((n) => !free.includes(n)), [], `${path} imports from install.ts`);
    if (path.startsWith("core/")) continue;
    assert.doesNotMatch(text, /\.link\.(start|setBoot|commit|settle|revert|uninstall)\(/, `${path}: ask a backend`);
  }
});

test("every supported platform and firmware uses the unified versioned backend", () => {
  const g3 = backendOf(firmwareInfo("01.00.1600", "zv902"));
  assert.deepEqual(g3.ownPaths, ["/vendor/tinkerglass", "/data/tinkerglass"]);
  assert.equal(backendOf(null), g3);
  assert.equal(backendOf(firmwareInfo(null, "zv902")), g3);
  for (const version of ["01.00.0900", "01.00.1500", null]) {
    const b = backendOf(firmwareInfo(version, "zv300"));
    assert.equal(b, g3, `N3 on ${version}`);
    assert.deepEqual([b.usbMode, b.rollback], [true, true], `N3 parts on ${version}`);
  }
  requirePart(firmwareInfo("01.00.0900", "zv300"), "usbMode", "the tinkerglass USB mode");
  requirePart(null, "rollback", "a rollback");
});

test("backend delegates uninstall, setBootMode and setClock to the control link", async () => {
  let asked = "";
  const status = { installed: false, session: { running: false } };
  const g = { via: "adb", status: async () => status, link: { lost: null, async uninstall() { asked += "uninstall "; return { message: "removed", uninstalled: { left: 0 } }; }, async setBoot() { asked += "boot "; return { message: "off" }; }, async setClock(utc: number, zone: number) { asked += `clock ${utc} ${zone}`; return "clock set"; } } } as unknown as LinkGoggles;
  const o = { log: () => {} };
  const b = backendOf(firmwareInfo("01.00.1600", "zv902"));
  await b.uninstall(g, false, o);
  await b.setBootMode(g, "off", o);
  assert.equal(await b.setClock(g, () => ({ utcMs: 1_800_000_000_000, zoneMin: 60 }), o), "clock set");
  assert.equal(asked, "uninstall boot clock 1800000000000 60");
});
