// The Motion 3 pointer: the ext_touch decoder, and the console driven by POINT and CLICK.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../../host/testing.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { buildConsole } from "../../../core/settings/test/rig.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("motion-");
const BIN = join(TMP, "tinkerglass_settings");
const DECODER = join(TMP, "motion");

before(() => {
  buildConsole(BIN);
  execFileSync("cc", ["-Wall", "-Wextra", "-Werror", "-std=gnu11", "-I", join(REPO, "device/lib/ui"),
    "-o", DECODER, join(REPO, "device/lib/ui/test/motion_driver.c")], { stdio: "inherit" });
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("positions move without a contact; a click is on the release, aimed where the trigger was pressed", () => {
  const p = spawnSync(DECODER, [], { encoding: "utf8" });
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout, "move -200 50\nmove 300 400\nmove 320 430\nclick 300 400\n");
});

// the popup: 1240x940 at 340,70; the rail's tabs from y 188 every 110. System's rows: Reboot at 221,
// Power off at 327, a header, Stop until reboot at 479. A dialog's buttons: ok at 787,663.
const SYSTEM = `CLICK@500:${188 + 3 * 110 + 50}`;
const POWER_OFF = "900:375", STOP = "900:527", DIALOG_OK = "787:663";

function drive(keys: string) {
  const r = mkdtempSync(join(TMP, "root-"));
  mkdirSync(join(r, "vendor/tinkerglass/v1"), { recursive: true });
  symlinkSync("v1", join(r, "vendor/tinkerglass/current"));
  writeFileSync(join(r, "vendor/tinkerglass/v1/settings"), "");
  for (const d of ["config", "run/display", "log"]) mkdirSync(join(r, "data/tinkerglass", d), { recursive: true });
  const text = join(r, "screens");
  const p = spawnSync(BIN, [], {
    env: { ...process.env, TG_ROOT: r, TG_UI_KEYS: keys, TG_UI_TEXT: text, TG_UI_FONTS: join(REPO, "device/lib/ui/font") },
    encoding: "utf8", timeout: 20000,
  });
  assert.equal(p.status, 0, p.stderr);
  return { screen: readFileSync(text, "utf8").split("\nscreen\t").at(-1)!, stop: existsSync(join(r, "data/tinkerglass/run", device.files.stop_req)) };
}
const selected = (screen: string) => screen.split("\n").find((l) => l.endsWith("\t*"))?.split("\t")[2];

test("a click on a category shows it, pointing at a row selects it", () => {
  assert.match(drive(SYSTEM).screen, /^System\t/);
  assert.equal(selected(drive(`${SYSTEM},POINT@${POWER_OFF}`).screen), "Power off");
});

test("a click opens a row's dialog; a click picks its button, one off the card cancels", () => {
  assert.ok(drive(`${SYSTEM},CLICK@${STOP},CLICK@${DIALOG_OK}`).stop);
  assert.ok(!drive(`${SYSTEM},CLICK@${STOP},CLICK@5:5`).stop);
});

test("pointing and clicking off every target changes nothing", () => {
  assert.equal(drive("CLICK@5:5,POINT@-2000:40").screen.replace(/^screen\t/, ""), drive("").screen.replace(/^screen\t/, ""));
});

