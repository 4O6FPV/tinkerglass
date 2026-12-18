// boot-adb provisioning: command shapes (254-byte cap, idempotent grep-guards) and the
// provision-when-missing sequence, over a fake ServiceRunner.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BOOT_ADB_FILE, BOOT_ADB_SCRIPT, bootAdbLineCommand, bootAdbProvisionCommands, provisionBootAdb } from "../src/bootadb.ts";
import type { ServiceRunner } from "../src/vendorpush.ts";
import { serviceCommandBytes } from "../src/vendorpush.ts";

const N3 = { command_prefix: "foo;", max_client_bytes: 254 } as const;

test("every provision command fits the 254-byte blackbox client cap", () => {
  for (const c of bootAdbProvisionCommands())
    assert.ok(serviceCommandBytes(c, N3) <= N3.max_client_bytes, `${c.length} B: ${c}`);
});

test("each line command is a grep-guard: appending only what is not there yet", () => {
  const c = bootAdbLineCommand(BOOT_ADB_FILE, BOOT_ADB_SCRIPT[5]);
  assert.match(c, /^grep -qxF 'setprop /);
  assert.ok(c.includes(" >> "));
  // quoting survives: a line with a single quote is still one shell argument
  const q = bootAdbLineCommand("/f", "it's");
  assert.ok(q.includes("'it'\\''s'"), q);
});

test("the script switches USB through a none phase and arms the root seclabel", () => {
  assert.ok(BOOT_ADB_SCRIPT.includes("setprop sys.usb.config none"));
  assert.ok(BOOT_ADB_SCRIPT.some((l, i) => l === "sleep 1" && BOOT_ADB_SCRIPT[i + 1]?.startsWith("setprop sys.usb.config rndis")));
  assert.ok(BOOT_ADB_SCRIPT.includes("setprop service.adb.root 1"));
});

test("provisionBootAdb writes nothing when the file exists", async () => {
  const ran: string[] = [];
  const run: ServiceRunner = async (cmd) => { ran.push(cmd); };
  const r = await provisionBootAdb(run, { exists: true });
  assert.deepEqual(r, { present: true, provisioned: false });
  assert.equal(ran.length, 0);
});

test("provisionBootAdb writes every line exactly once when the file is missing", async () => {
  const ran: string[] = [];
  const run: ServiceRunner = async (cmd) => { ran.push(cmd); };
  const r = await provisionBootAdb(run, { exists: false });
  assert.equal(r.provisioned, true);
  assert.deepEqual(ran, bootAdbProvisionCommands());
  assert.equal(new Set(ran).size, ran.length);
});
