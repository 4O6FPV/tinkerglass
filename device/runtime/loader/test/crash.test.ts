// The loader's crash record (run/crash), which names the suspect in last_crash.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { fileURLToPath } from "node:url";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = tmpDir("loader-crash-");
const BIN = join(TMP, "crash");
before(() => {
  execFileSync("cc", ["-DTG_HOST", "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-format-truncation", "-Wno-infinite-recursion", "-std=gnu11",
    "-I", resolve(HERE, "../../../sdk"), "-I", resolve(HERE, "../../common"), "-o", BIN, resolve(HERE, "crash_driver.c"),
    resolve(HERE, "../../common/tgc.c"), "-ldl", "-lpthread"]);
});
after(() => rmSync(TMP, { recursive: true, force: true }));

for (const how of ["null", "stack"])
  test(`a crash is recorded, and still ends the process: ${how}`, () => {
    const root = join(TMP, how);
    mkdirSync(join(root, "data/tinkerglass/run"), { recursive: true });
    const r = spawnSync(BIN, [how], { env: { ...process.env, TG_ROOT: root } });
    assert.equal(r.signal, "SIGSEGV");
    assert.match(readFileSync(join(root, "data/tinkerglass/run/crash"), "utf8"), /^sig=11 pc=.* lib=/);
  });
