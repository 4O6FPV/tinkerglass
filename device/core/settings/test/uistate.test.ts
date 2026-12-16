// tg_ui's state file (contract files.ui_state): written only while a host's request is fresh, so
// the console writes nothing to flash on its own (safety.md I7).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../../host/testing.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("uistate-");
const BIN = join(TMP, "tinkerglass_settings");

before(() => {
  execFileSync("cc", ["-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Wno-unused-parameter", "-Wno-format-truncation", "-std=gnu11",
    "-I", join(REPO, "device/sdk"), "-I", join(REPO, "device/runtime/common"), "-I", join(REPO, "device/lib/ui"),
    "-o", BIN, join(REPO, "device/core/settings/settings.c"), join(REPO, "device/lib/ui/ui.c"),
    join(REPO, "device/lib/ui/draw.c"), join(REPO, "device/runtime/common/tgc.c"), "-lm", "-lpthread"], { stdio: "inherit" });
});
after(() => rmSync(TMP, { recursive: true, force: true }));

function root() {
  const r = mkdtempSync(join(TMP, "root-"));
  mkdirSync(join(r, "vendor/tinkerglass/v1"), { recursive: true });
  symlinkSync("v1", join(r, "vendor/tinkerglass/current"));
  writeFileSync(join(r, "vendor/tinkerglass/v1/settings"), "");
  for (const d of ["config", "run/display", "log"]) mkdirSync(join(r, "data/tinkerglass", d), { recursive: true });
  return r;
}
const run = (r: string) => join(r, "data/tinkerglass/run");

function openConsole(r: string, keys: string) {
  const p = spawnSync(BIN, [], { env: { ...process.env, TG_ROOT: r, TG_UI_KEYS: keys, TG_UI_FONTS: join(REPO, "device/lib/ui/font") }, encoding: "utf8", timeout: 20000 });
  assert.equal(p.status, 0, p.stderr);
}

const KEYS = "DOWN,DOWN,DOWN,RIGHT,OK,RIGHT,BACK,BACK,BACK";   // System, a dialog, out, closed

test("without a request the console writes no state at all", () => {
  const r = root();
  openConsole(r, KEYS);
  assert.deepEqual(readdirSync(run(r)).filter((f) => f.startsWith(device.files.ui_state)), []);
});

test("a request older than limits.ui_state_req_s counts as none (a host that went away)", () => {
  const r = root();
  const req = join(run(r), device.files.ui_state_req);
  writeFileSync(req, "old\n");
  const t = Date.now() / 1000 - device.limits.ui_state_req_s - 5;
  utimesSync(req, t, t);
  openConsole(r, KEYS);
  assert.ok(!existsSync(join(run(r), device.files.ui_state)));
});

test("with a request: the state carries its token, follows the screen and ends closed", () => {
  const r = root();
  writeFileSync(join(run(r), device.files.ui_state_req), "tok-1\n");
  openConsole(r, KEYS);
  const s = readFileSync(join(run(r), device.files.ui_state), "utf8");
  assert.match(s, /^tgui\t1\nseq\t\d+\nreq\ttok-1\npid\t\d+\napp\tsettings\nopen\t0\nkeys\t9\ndropped\t0\n$/);
  assert.deepEqual(readdirSync(run(r)).filter((f) => f.startsWith(`${device.files.ui_state}.`) && f !== device.files.ui_state_req), [], "no temp files left");
});
