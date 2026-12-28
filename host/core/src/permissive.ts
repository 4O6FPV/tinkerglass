// SELinux permissive on goggles without a known selinux_state address (the Goggles N3). The stock
// policy denies setenforce to everyone, init included, so the mode can only change through another
// policy. The method is zuim's (OpenDJI pull request #131, MIT): patch the unit's own
// precompiled_sepolicy (policydb.ts), have init load it from an .rc (`setprop ctl.loadrc`, which the
// root ADB shell may set, and an rc `copy` into selinuxfs, which init may do), then `setenforce 0`
// as su. It lives in RAM only: a restart restores the stock policy and enforcing.
import { devPath } from "./contract.ts";
import { pushFile, shq, sleep, type Device } from "./device.ts";
import { patchPolicyPermissive } from "./policydb.ts";

type Log = (s: string) => void;

const STOCK_POLICY = "/vendor/etc/selinux/precompiled_sepolicy";
/** Says which staged policy the .rc copies: 1 = patched, 2 = stock. */
const PROP = "debug.tg.sepolicy";
const DIR = devPath("tmp", "selinux");
const PATCHED = `${DIR}/policy`;
const STOCK = `${DIR}/stock`;
const RC = `${DIR}/permissive.rc`;

const RC_TEXT = `on property:${PROP}=1
    copy ${PATCHED} /sys/fs/selinux/load
on property:${PROP}=2
    copy ${STOCK} /sys/fs/selinux/load
`;

/** A policy taken from the connected goggles, and its permissive copy. Never one of another unit. */
export interface UnitPolicy {
  stock: Uint8Array;
  patched: Uint8Array;
}

export async function readUnitPolicy(dev: Device): Promise<UnitPolicy> {
  const stock = await dev.pull(STOCK_POLICY);
  return { stock, patched: patchPolicyPermissive(stock) };
}

export type PermissiveState = "permissive" | "enforcing" | "unknown";

/** The stock policy denies reading the mode, so a refused `getenforce` means enforcing. */
export async function permissiveState(dev: Device): Promise<PermissiveState> {
  const result = await dev.sh("getenforce 2>&1");
  if (result.code !== 0 || /enforcing/i.test(result.out)) return "enforcing";
  return /permissive/i.test(result.out) ? "permissive" : "unknown";
}

async function preparePolicyDir(dev: Device): Promise<void> {
  await dev.sh(`rm -rf ${shq(DIR)}; mkdir -p ${shq(DIR)}`);
}

async function stagePolicyFiles(dev: Device, { stock, patched }: UnitPolicy): Promise<void> {
  await pushFile(dev, PATCHED, patched, 0o600);
  await pushFile(dev, STOCK, stock, 0o600);
  // init ignores an .rc others could write
  await pushFile(dev, RC, new TextEncoder().encode(RC_TEXT), 0o600);
}

async function waitForPermissiveMode(dev: Device): Promise<string> {
  let answer = "";
  for (let tries = 0; tries < 2 && !/permissive/i.test(answer); tries++) {
    await sleep(2000);
    answer = (await dev.sh("setenforce 0; getenforce")).out;
  }
  return answer;
}

async function loadPatchedPolicy(dev: Device): Promise<void> {
  const load = await dev.sh(`setprop ${PROP} 0; setprop ctl.loadrc ${shq(RC)}`);
  if (load.code !== 0) {
    throw new Error(`could not have init read the .rc: ${load.out.trim().slice(-200) || `exit ${load.code}`}`);
  }

  await sleep(1000); // init has to know the .rc before the property triggers it
  await dev.sh(`setprop ${PROP} 1`);

  const answer = await waitForPermissiveMode(dev);
  if (!/permissive/i.test(answer)) {
    throw new Error(`the patched policy did not take: ${answer.trim().slice(0, 200) || "no answer from getenforce"}`);
  }
}

const clean = (dev: Device) => dev.sh(`setprop ${PROP} 0; rm -rf ${shq(DIR)}`);

async function rollbackPolicy(dev: Device): Promise<void> {
  await dev.sh(`setprop ${PROP} 2`).catch(() => undefined);
  await clean(dev).catch(() => undefined);
}

/** Makes the goggles permissive until their next restart. Throws when they stay enforcing.
 *  `policy` saves reading it when the caller has it. */
export async function makePermissive(dev: Device, log: Log, policy?: UnitPolicy): Promise<void> {
  const before = await permissiveState(dev);
  if (before === "permissive") {
    log("already permissive");
    return;
  }
  if (before === "unknown") {
    throw new Error("cannot tell the SELinux mode of the goggles (getenforce said neither permissive nor enforcing)");
  }

  if (!policy) log("reading the goggles' own SELinux policy…");
  const unitPolicy = policy ?? await readUnitPolicy(dev);

  await preparePolicyDir(dev);
  try {
    await stagePolicyFiles(dev, unitPolicy);
    log("loading the patched policy, then switching to permissive…");
    await loadPatchedPolicy(dev);
    log("permissive; a restart restores the stock policy and enforcing mode");
  } catch (error) {
    await rollbackPolicy(dev);
    throw error;
  }
}

/** makePermissive for an install or a start: these work under enforcing too, so a switch that
 *  does not take is only a warning. */
export async function ensurePermissive(dev: Device, log: Log, policy?: UnitPolicy): Promise<void> {
  try {
    await makePermissive(dev, log, policy);
  } catch (error: unknown) {
    log(`warning: the goggles stay enforcing: ${error instanceof Error ? error.message : error}`);
  }
}

async function restoreStockPolicy(dev: Device): Promise<void> {
  // After a power-on load, init knows only the power-on rc, not the restore action in this one.
  await pushFile(dev, RC, new TextEncoder().encode(RC_TEXT), 0o600);
  const load = await dev.sh(`setprop ctl.loadrc ${shq(RC)}`);
  if (load.code !== 0) {
    throw new Error(`could not have init read the restore .rc: ${load.out.trim().slice(-200) || `exit ${load.code}`}`);
  }
  await sleep(1000); // init has to know the .rc before the property triggers it
  const restore = await dev.sh(`setprop ${PROP} 2`);
  if (restore.code !== 0) {
    throw new Error(`could not ask init to restore the stock policy: ${restore.out.trim().slice(-200) || `exit ${restore.code}`}`);
  }
  await sleep(2000); // init copies the policy asynchronously
}

/** Back to enforcing with the stock policy, without a restart. */
export async function restoreEnforcing(dev: Device, log: Log): Promise<void> {
  const permissive = await permissiveState(dev) === "permissive";
  if ((await dev.sh(`test -f ${shq(STOCK)}`)).code !== 0) {
    if (permissive) throw new Error("cannot switch back: no staged stock policy (restart the goggles)");
    log("enforcing; no policy of ours was loaded");
    return;
  }
  if (permissive) {
    const back = await dev.sh("setenforce 1");
    if (back.code !== 0) {
      throw new Error(`setenforce 1 failed: ${back.out.trim().slice(-200) || `exit ${back.code}`}`);
    }
  }
  await restoreStockPolicy(dev);
  await clean(dev);
  log("enforcing with the stock policy; the staged files are gone");
}
