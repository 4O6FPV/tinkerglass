// An app's own pointer targets (tg_ui_target_add, targets_driver.c). Run: pnpm test
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("tg-targets-");
const BIN = join(TMP, "targets");

before(() => {
  execFileSync("cc", [
    "-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-unused-parameter", "-Wno-format-truncation", "-std=gnu11",
    "-I", join(REPO, "device/sdk"), "-I", join(REPO, "device/runtime/common"), "-I", join(REPO, "device/lib/ui"),
    "-o", BIN, join(REPO, "device/lib/ui/test/targets_driver.c"), join(REPO, "device/lib/ui/ui.c"),
    join(REPO, "device/lib/ui/draw.c"), join(REPO, "device/runtime/common/tgc.c"), "-lm", "-lpthread",
  ], { stdio: "inherit" });
});
after(() => rmSync(TMP, { recursive: true, force: true }));

test("pointing reports each of an app's targets once, the upper one where they overlap, until they are cleared", () => {
  const root = join(TMP, "root"), run = join(root, "data/tinkerglass/run");
  mkdirSync(join(run, "display"), { recursive: true });
  mkdirSync(join(root, "data/tinkerglass/log"), { recursive: true });
  const p = spawnSync(BIN, [], {
    env: {
      ...process.env, TG_ROOT: root, TG_RUN_ROOT: run, TG_UI_FONTS: join(REPO, "device/lib/ui/font"),
      TG_UI_KEYS: "POINT@120:150,POINT@130:150,POINT@170:150,POINT@900:900,POINT@120:150,CLICK@170:150,OK,CLICK@120:150",
    },
    encoding: "utf8", timeout: 20000,
  });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.equal(p.stdout, "point 1 7\npoint 1 8\npoint 1 7\nclick 1 8\nclick 0 0\n");
});
