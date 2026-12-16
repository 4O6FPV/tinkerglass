import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { settingsText } from "../../../../host/core/src/plan.ts";
import { validateManifest } from "../../../../host/core/src/mod/manifest.ts";
import type { BundleMod } from "../../../../host/core/src/bundle.ts";
import { buildConsole } from "./rig.ts";

const { before, after, test } = linuxC;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const tmp = tmpDir("settings-sound-");
const consoleBin = join(tmp, "settings"), driver = join(tmp, "sounds");

before(() => {
  buildConsole(consoleBin);
  execFileSync("cc", ["-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Wno-format-truncation", "-std=gnu11",
    "-I", join(root, "device/sdk"), "-I", join(root, "device/runtime/common"),
    "-o", driver, join(root, "device/core/settings/test/sound_driver.c"),
    join(root, "device/runtime/common/tgc.c")]);
});
after(() => rmSync(tmp, { recursive: true, force: true }));

function run(keys: string, shortcut = false, log = "") {
  const dir = mkdtempSync(join(tmp, "root-"));
  const ver = join(dir, "vendor/tinkerglass/v1");
  mkdirSync(ver, { recursive: true });
  symlinkSync("v1", join(dir, "vendor/tinkerglass/current"));
  for (const d of ["config", "run/display", "log"]) mkdirSync(join(dir, "data/tinkerglass", d), { recursive: true });
  if (log) writeFileSync(join(dir, "data/tinkerglass/log/tinkerglass.log"), log);
  const manifest = validateManifest({
    schema: 2, id: "example", name: "Example", version: "1", summary: "s",
    build: { preload: { src: ["example.c"] } },
    config: {
      volume: { type: "int", label: "Volume", default: 10, min: 10, max: 20, step: 10, live: true },
      choice: { type: "enum", label: "Choice", default: "a", options: ["a", "b", "c", "d", "e", "f", "g"], live: true },
    },
  });
  writeFileSync(join(ver, "settings"), settingsText([{ manifest, files: [] } as BundleMod]));
  return execFileSync(driver, [consoleBin, ...(shortcut ? ["--console-key"] : [])], {
    env: { ...process.env, TG_ROOT: dir, TG_UI_KEYS: keys, TG_UI_FONTS: join(root, "device/lib/ui/font") },
    encoding: "utf8", timeout: 20000,
  });
}

test("rail boundaries and ignored keys sound", () => {
  assert.equal(run("UP,DOWN,DOWN,DOWN,DOWN,DOWN,UP,LEFT,BACK"), "s".repeat(9));
});

test("menu boundaries sound", () => {
  assert.equal(run("DOWN,DOWN,OK,UP,DOWN,DOWN,OK,BACK,BACK,BACK"), "s".repeat(10));
});

test("slider and dropdown keys sound at boundaries", () => {
  assert.equal(run("DOWN,DOWN,OK,OK,LEFT,RIGHT,RIGHT,DOWN,OK,UP,DOWN,DOWN,DOWN,DOWN,DOWN,DOWN,DOWN,OK,BACK,BACK"),
    "s".repeat(20));
});

test("every dialog key sounds once", () => {
  assert.equal(run("DOWN,DOWN,DOWN,OK,OK,RIGHT,LEFT,LEFT,RIGHT,RIGHT,BACK,BACK,BACK"), "s".repeat(13));
});

test("a short log detail sounds when scrolling cannot move", () => {
  const log = "2026-12-06T05:30:09.000Z E menu[9] short\n";
  assert.equal(run("DOWN,DOWN,DOWN,OK,DOWN,OK,UP,DOWN,LEFT,LEFT,BACK", false, log), "s".repeat(11));
});

test("home shortcut sounds only after the console opens", () => {
  assert.equal(run("BACK", true), "ss");
  assert.equal(run("BACK"), "s");
  assert.equal(run("EXIT"), "s");
  assert.equal(run("TIMEOUT,BACK"), "s");
});
