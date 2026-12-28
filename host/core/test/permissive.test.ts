// SELinux permissive policy staging and restore (permissive.ts), on a fake root ADB device.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Device, ShellResult } from "../src/device.ts";
import { makePermissive, restoreEnforcing } from "../src/permissive.ts";

const DIR = "/data/tinkerglass/tmp/selinux";
const STOCK = new Uint8Array([1, 2, 3]);
const PATCHED = new Uint8Array([4, 5, 6]);

function fakeDevice(opts: {
  state?: "permissive" | "enforcing";
  hasStock?: boolean;
  failPush?: string;
  failLoadRc?: boolean;
  failRestore?: boolean;
} = {}) {
  let state = opts.state ?? "enforcing";
  const commands: string[] = [];
  const pushes: string[] = [];
  let cleaned = false;

  const dev: Device = {
    label: "fake-selinux-adb",
    async sh(cmd): Promise<ShellResult> {
      commands.push(cmd);
      if (cmd === "getenforce 2>&1") return { out: `${state}\n`, code: 0 };
      if (cmd.startsWith("test -f ")) return { out: "", code: opts.hasStock === false ? 1 : 0 };
      if (cmd === "setenforce 1") {
        state = "enforcing";
        return { out: "", code: 0 };
      }
      if (cmd.startsWith("setprop ctl.loadrc ")) return { out: "", code: opts.failLoadRc ? 1 : 0 };
      if (cmd === "setprop debug.tg.sepolicy 2") {
        return { out: opts.failRestore ? "restore refused" : "", code: opts.failRestore ? 1 : 0 };
      }
      if (cmd === `setprop debug.tg.sepolicy 0; rm -rf '${DIR}'`) cleaned = true;
      return { out: "", code: 0 };
    },
    async push(path) {
      pushes.push(path);
      if (opts.failPush && path.endsWith(opts.failPush)) throw new Error(`push failed: ${path}`);
    },
    async pull() {
      throw new Error("policy was passed in; no pull expected");
    },
  };
  return { dev, commands, pushes, get state() { return state; }, get cleaned() { return cleaned; } };
}

test("makePermissive rolls back when staging a policy file fails", async () => {
  const fake = fakeDevice({ failPush: "/stock" });
  await assert.rejects(
    () => makePermissive(fake.dev, () => {}, { stock: STOCK, patched: PATCHED }),
    /push failed/,
  );
  assert.ok(fake.pushes.some((path) => path.endsWith("/policy")));
  assert.ok(fake.commands.includes("setprop debug.tg.sepolicy 2"));
  assert.ok(fake.commands.includes(`setprop debug.tg.sepolicy 0; rm -rf '${DIR}'`));
});

test("restoreEnforcing registers the restore action again and cleans up after it succeeds", async () => {
  const fake = fakeDevice({ state: "permissive" });
  const logs: string[] = [];
  await restoreEnforcing(fake.dev, (s) => logs.push(s));

  assert.equal(fake.state, "enforcing");
  assert.ok(fake.pushes.includes(`${DIR}/permissive.rc`), "restages the restore rc after a power-on load");
  const loadRc = fake.commands.findIndex((cmd) => cmd.startsWith("setprop ctl.loadrc "));
  const restore = fake.commands.findIndex((cmd) => cmd === "setprop debug.tg.sepolicy 2");
  const clean = fake.commands.findIndex((cmd) => cmd.startsWith("setprop debug.tg.sepolicy 0; rm -rf "));
  assert.ok(loadRc >= 0 && restore > loadRc && clean > restore, "loads the restore rc before triggering it, then cleans");
  assert.equal(fake.cleaned, true);
  assert.ok(logs.some((line) => line.includes("enforcing with the stock policy")));
});

test("restoreEnforcing reports a failed restore request and keeps the staged stock policy", async () => {
  const fake = fakeDevice({ state: "permissive", failRestore: true });
  await assert.rejects(() => restoreEnforcing(fake.dev, () => {}), /could not ask init to restore the stock policy/);
  assert.equal(fake.cleaned, false);
});

test("restoreEnforcing reports a failed restore rc load and keeps the staged stock policy", async () => {
  const fake = fakeDevice({ state: "permissive", failLoadRc: true });
  await assert.rejects(() => restoreEnforcing(fake.dev, () => {}), /could not have init read the restore \.rc/);
  assert.equal(fake.cleaned, false);
});
