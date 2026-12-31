// SELinux permissive policy staging, rollback and restore (permissive.ts), on a fake root ADB device.
import assert from "node:assert/strict";
import { test } from "node:test";
import { device } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { makePermissive, permissiveState, restoreEnforcing } from "../src/permissive.ts";

const DIR = "/data/tinkerglass/tmp/selinux";
const STOCK_POLICY = "/vendor/etc/selinux/precompiled_sepolicy";
const STOCK = new Uint8Array([1, 2, 3]);
const PATCHED = new Uint8Array([4, 5, 6]);

function fakeDevice(opts: {
  state?: "permissive" | "enforcing";
  patched?: boolean;
  failPush?: string;
  failLoadRc?: boolean;
  failRestore?: boolean;
  failPermissiveAnswer?: boolean;
  stockAfter?: number;
  stockStuck?: boolean;
  incompleteProbes?: number;
} = {}) {
  let state = opts.state ?? "enforcing";
  let patched = opts.patched ?? state === "permissive";
  const commands: string[] = [];
  const pushes: string[] = [];
  const pulls: string[] = [];
  let cleaned = false, stockPolls = -1, incompleteLeft = opts.incompleteProbes ?? 0;

  const dev: Device = {
    label: "fake-selinux-adb",
    async sh(cmd): Promise<ShellResult> {
      commands.push(cmd);
      if (cmd === "getenforce 2>&1") {
        if (incompleteLeft > 0) { incompleteLeft--; return { out: `${state}\n`, code: -1 }; }
        if (stockPolls !== -1) {
          if (stockPolls === 0) { patched = false; stockPolls = -1; }
          else if (Number.isFinite(stockPolls)) stockPolls--;
        }
        // The stock policy denies the root shell reading selinuxfs; the patched one allows it.
        return patched ? { out: `${state}\n`, code: 0 } : { out: "getenforce: Permission denied\n", code: 1 };
      }
      if (cmd === "setprop debug.tg.sepolicy 1") {
        patched = true;
        return { out: "", code: 0 };
      }
      if (cmd === "setenforce 0; getenforce") {
        state = "permissive";
        if (opts.failPermissiveAnswer) throw new Error("ADB dropped after setenforce");
        return { out: "Permissive\n", code: 0 };
      }
      if (cmd === "setenforce 1") {
        state = "enforcing";
        return { out: "", code: 0 };
      }
      if (cmd.startsWith("setprop ctl.loadrc ")) return { out: "", code: opts.failLoadRc ? 1 : 0 };
      if (cmd === "setprop debug.tg.sepolicy 2") {
        if (opts.failRestore) return { out: "restore refused", code: 1 };
        if (opts.stockStuck) stockPolls = Infinity;
        else if (opts.stockAfter !== undefined) stockPolls = opts.stockAfter;
        else patched = false; // init copied the stock policy
        return { out: "", code: 0 };
      }
      if (cmd === `setprop debug.tg.sepolicy 0; rm -rf '${DIR}'`) cleaned = true;
      return { out: "", code: 0 };
    },
    async push(path) {
      pushes.push(path);
      if (opts.failPush && path.endsWith(opts.failPush)) throw new Error(`push failed: ${path}`);
    },
    async pull(path) {
      pulls.push(path);
      if (path === STOCK_POLICY) return STOCK;
      throw new Error(`unexpected pull: ${path}`);
    },
  };
  return {
    dev, commands, pushes, pulls,
    get state() { return state; },
    get patched() { return patched; },
    get cleaned() { return cleaned; },
  };
}

test("staging gives a data root that no install has made yet the contract's mode", async () => {
  const fake = fakeDevice({});
  await makePermissive(fake.dev, () => {}, { stock: STOCK, patched: PATCHED });
  const { data_root } = device.paths, prepare = fake.commands.find((c) => c.includes("mkdir -p"));
  assert.ok(prepare?.includes(`[ -d '${data_root}' ] || { mkdir '${data_root}' && chmod ${device.tree.data.mode} '${data_root}'; }`), prepare);
});

test("makePermissive rolls back when staging a policy file fails", async () => {
  const fake = fakeDevice({ failPush: "/stock" });
  await assert.rejects(
    () => makePermissive(fake.dev, () => {}, { stock: STOCK, patched: PATCHED }),
    /push failed/,
  );
  assert.ok(fake.pushes.some((path) => path.endsWith("/policy")));
  assert.ok(fake.commands.includes(`setprop debug.tg.sepolicy 0; rm -rf '${DIR}'`));
  assert.equal(fake.cleaned, true);
});

test("makePermissive rolls back to enforcing and the stock policy after a lost answer", async () => {
  const fake = fakeDevice({ failPermissiveAnswer: true });
  await assert.rejects(
    () => makePermissive(fake.dev, () => {}, { stock: STOCK, patched: PATCHED }),
    /ADB dropped after setenforce/,
  );
  assert.equal(fake.state, "enforcing");
  assert.equal(fake.patched, false);
  assert.ok(fake.commands.includes("setenforce 1"));
  assert.ok(fake.commands.includes("setprop debug.tg.sepolicy 2"));
  assert.equal(fake.cleaned, true);
  assert.ok(fake.commands.some((cmd) => cmd.includes("chmod 700")));
});

test("restoreEnforcing pulls the stock copy, registers the restore action and verifies it", async () => {
  const fake = fakeDevice({ state: "permissive", patched: true });
  const logs: string[] = [];
  await restoreEnforcing(fake.dev, (s) => logs.push(s));

  assert.equal(fake.state, "enforcing");
  assert.equal(fake.patched, false);
  assert.deepEqual(fake.pulls, [STOCK_POLICY], "uses the unit's stock policy even without a staged copy");
  assert.ok(fake.pushes.includes(`${DIR}/stock`));
  assert.ok(fake.pushes.includes(`${DIR}/permissive.rc`), "restages the restore rc after a power-on load");
  const loadRc = fake.commands.findIndex((cmd) => cmd.startsWith("setprop ctl.loadrc "));
  const restore = fake.commands.findIndex((cmd) => cmd === "setprop debug.tg.sepolicy 2");
  const clean = fake.commands.findIndex((cmd) => cmd.startsWith("setprop debug.tg.sepolicy 0; rm -rf "));
  assert.ok(loadRc >= 0 && restore > loadRc && clean > restore, "loads the restore rc before triggering it, then cleans");
  assert.equal(fake.cleaned, true);
  assert.ok(logs.some((line) => line.includes("enforcing with the stock policy")));
});

test("restoreEnforcing reports a failed restore request and keeps the staged stock policy", async () => {
  const fake = fakeDevice({ state: "permissive", patched: true, failRestore: true });
  await assert.rejects(() => restoreEnforcing(fake.dev, () => {}), /could not ask init to restore the stock policy/);
  assert.equal(fake.cleaned, false);
});

test("restoreEnforcing reports a failed restore rc load and keeps the staged stock policy", async () => {
  const fake = fakeDevice({ state: "permissive", patched: true, failLoadRc: true });
  await assert.rejects(() => restoreEnforcing(fake.dev, () => {}), /could not have init read the restore \.rc/);
  assert.equal(fake.cleaned, false);
});

test("restoreEnforcing waits for a delayed stock copy before cleanup", async () => {
  const fake = fakeDevice({ state: "permissive", patched: true, stockAfter: 2 });
  await restoreEnforcing(fake.dev, () => {});
  assert.equal(fake.cleaned, true);
  assert.equal(fake.patched, false);
  const restore = fake.commands.findIndex((cmd) => cmd === "setprop debug.tg.sepolicy 2");
  const clean = fake.commands.findIndex((cmd) => cmd.startsWith("setprop debug.tg.sepolicy 0; rm -rf "));
  const probes = fake.commands.slice(restore + 1, clean).filter((cmd) => cmd === "getenforce 2>&1");
  assert.ok(probes.length >= 3, `waited through ${probes.length} probes`);
});

test("restoreEnforcing keeps the staged stock policy when the copy never takes", async () => {
  const fake = fakeDevice({ state: "permissive", patched: true, stockStuck: true });
  await assert.rejects(() => restoreEnforcing(fake.dev, () => {}), /the stock policy did not take/);
  assert.equal(fake.cleaned, false);
});

test("restoreEnforcing restores stock when getenforce loses its exit marker", async () => {
  const fake = fakeDevice({ state: "permissive", patched: true, incompleteProbes: 2 });
  assert.equal(await permissiveState(fake.dev), "unknown", "an incomplete reply is not a denial");
  // the second incomplete reply is for restoreEnforcing
  const logs: string[] = [];
  await restoreEnforcing(fake.dev, (s) => logs.push(s));
  assert.equal(fake.cleaned, true);
  assert.equal(fake.patched, false);
  assert.ok(!logs.some((line) => line.includes("no policy of ours was loaded")));
});
