// SELinux permissive on goggles whose stock policy knows no selinux_state address (the Goggles
// N3): the root ADB shell as su may tell DJI's init to parse an extra .rc (`setprop ctl.loadrc`),
// and init may load a whole policy into /sys/fs/selinux/load (an rc `copy`), but nobody — not
// even init — holds the setenforce permission (avc on pid 1, live on N3 01.00.1500), so the mode
// can only change through a policy that grants su setenforce. The flow here is zuim's method
// (OpenDJI pull request #131, MIT): pull the unit's own precompiled_sepolicy (never a copy from
// another unit or firmware), add `allow su kernel:security setenforce` plus selinuxfs access for
// su (policydb.ts), stage the patched and the unmodified policy with an .rc that copies either
// into selinuxfs, have init load that .rc, fire the property that copies the patched policy, and
// switch to permissive as su. Both live in RAM only: a reboot restores the stock policy and
// enforcing mode.
//
// The staged files sit under tmp/selinux (contract paths.tmp), the .rc as 0600 because init
// ignores .rc files that others could write. The debug.* properties are not persistent, so
// nothing of this survives a reboot.

import { patchPolicyPermissive } from "./policydb.ts";
import { devPath } from "./contract.ts";
import { pushFile, shq, sleep, type Device } from "./device.ts";

/** Where the stock policy lives on the goggles. */
const STOCK_POLICY = "/vendor/etc/selinux/precompiled_sepolicy";
/** The .rc copies one of the staged policies into selinuxfs when this property says which. */
const PROP = "debug.tg.sepolicy";

export type PermissiveState = "permissive" | "enforcing" | "unknown";

/** What `getenforce` says for the root shell. A nonzero exit under these firmwares is the read
 *  being refused — the stock policy denies it, which itself says enforcing; "unknown" is a mode
 *  that parsed to neither word (not root, or no getenforce). */
export async function permissiveState(dev: Device): Promise<PermissiveState> {
  const r = await dev.sh("getenforce 2>&1");
  const out = r.out.trim().toLowerCase();
  if (r.code === 0 && out.includes("permissive")) return "permissive";
  if (r.code === 0 && out.includes("enforcing")) return "enforcing";
  if (r.code === 0) return "unknown";
  return "enforcing";
}

export interface PermissiveOpts {
  log?: (s: string) => void;
  /** how long the loads and switches may take in total (init runs them for us). */
  switchMs?: number;
}

function rcFile(dir: string): string {
  const rc = [
    `on property:${PROP}=1`,
    `    copy ${dir}policy /sys/fs/selinux/load`,
    `on property:${PROP}=2`,
    `    copy ${dir}stock /sys/fs/selinux/load`,
  ];
  return rc.join("\n") + "\n";
}

/** The permissive copy of the unit's own policy: pulled from the connected goggles and patched,
 *  never from another unit or firmware. Throws when the pull or the patch does not hold. */
export async function patchedPolicyFor(dev: Device): Promise<{ stock: Uint8Array; patched: Uint8Array }> {
  const stock = await dev.pull(STOCK_POLICY);
  return { stock, patched: patchPolicyPermissive(stock) };
}

/** Make the connected goggles permissive until their next restart. Throws when anything along
 *  the chain does not hold, leaving the goggles enforcing (a partial stage cannot load). */
export async function makePermissive(dev: Device, opts: PermissiveOpts = {}): Promise<void> {
  const log = opts.log ?? (() => {});
  const dir = `${devPath("tmp")}/selinux/`;

  const before = await permissiveState(dev);
  if (before === "permissive") { log("already permissive"); return; }
  if (before === "unknown") throw new Error("cannot tell the SELinux mode of the goggles (getenforce said neither permissive nor enforcing)");

  log("pulling the goggles' own SELinux policy…");
  const { stock, patched } = await patchedPolicyFor(dev);
  log("patching it (su gets setenforce and selinuxfs)…");

  await dev.sh(`rm -rf ${shq(dir)}; mkdir -p ${shq(dir)}`);
  try {
    // 0600: init ignores an .rc that others could write
    await pushFile(dev, `${dir}policy`, patched, 0o600);
    await pushFile(dev, `${dir}stock`, stock, 0o600);
    await pushFile(dev, `${dir}permissive.rc`, new TextEncoder().encode(rcFile(dir)), 0o600);

    log("having init read the staged .rc…");
    const load = await dev.sh(`setprop ${PROP} 0; setprop ctl.loadrc ${shq(`${dir}permissive.rc`)}`);
    if (load.code !== 0) throw new Error(`could not have init read the .rc: ${load.out.trim().slice(-200) || `exit ${load.code}`}`);
    await sleep(1000); // init parses the .rc for the next triggers to have something to run

    log("loading the patched policy, then switching to permissive…");
    await dev.sh(`setprop ${PROP} 1`);
    await sleep(2000);
    let enforce = await dev.sh("setenforce 0; getenforce");
    if (!/permissive/i.test(enforce.out)) {
      await sleep(2000); // the copy can lag the property trigger; one more try
      enforce = await dev.sh("setenforce 0; getenforce");
      if (!/permissive/i.test(enforce.out)) throw new Error(`the patched policy did not take: ${enforce.out.trim().slice(0, 200) || "no answer from getenforce"}`);
    }
    log("permissive; a restart restores the stock policy and enforcing mode");
  } catch (e) {
    // best effort: back to the stock policy, so nothing half-loaded stays
    await dev.sh(`setprop ${PROP} 2`).catch(() => undefined);
    await clean(dev, dir).catch(() => undefined);
    throw e;
  }
}

/** What an install and a session start do first (flatbackend.ts) on firmware with policyLoad: the N3's server cannot
 *  switch SELinux as the Goggles 3's does — no selinux_state address, and the stock policy lets
 *  only this method through — so the host switches it with the policy method above, as its own
 *  server does on the Goggles 3 before it serves. Already permissive costs one `getenforce`.
 *  A switch that does not take is a warning, not a refusal: the flat session is validated under
 *  enforcing too, so a start goes on (parity with what works today) and the log says why. */
export async function ensurePermissive(dev: Device, opts: PermissiveOpts = {}): Promise<void> {
  const log = opts.log ?? (() => {});
  try {
    await makePermissive(dev, { ...opts, log });
  } catch (e) {
    log(`warning: the goggles stay enforcing: ${e instanceof Error ? e.message : e}`);
  }
}

/** Restore enforcing with the stock policy and remove everything this flow staged. A restart
 *  does the same by itself; this is the version without one. */
export async function restoreEnforcing(dev: Device, opts: PermissiveOpts = {}): Promise<void> {
  const log = opts.log ?? (() => {});
  const dir = `${devPath("tmp")}/selinux/`;
  const staged = (await dev.sh(`test -f ${shq(`${dir}stock`)}`)).code === 0;
  if (!staged) {
    // nothing of ours staged: a reboot is the only way back off an untracked policy
    if (await permissiveState(dev) === "permissive")
      throw new Error("cannot switch back: no staged stock policy (restart the goggles)");
    log("enforcing; nothing of the permissive flow was staged");
    return;
  }
  if (await permissiveState(dev) === "permissive") {
    const back = await dev.sh("setenforce 1");
    if (back.code !== 0) throw new Error(`setenforce 1 failed: ${back.out.trim().slice(-200) || `exit ${back.code}`}`);
  }
  await dev.sh(`setprop ${PROP} 2`);
  await sleep(2000);
  await clean(dev, dir);
  log("enforcing with the stock policy; the staged files are gone");
}

async function clean(dev: Device, dir: string): Promise<void> {
  await dev.sh(`setprop ${PROP} 0; rm -rf ${shq(dir)}`);
}

/** The staged directory this module owns (for tests and diagnostics). */
export const stagedDir = (): string => `${devPath("tmp")}/selinux/`;
