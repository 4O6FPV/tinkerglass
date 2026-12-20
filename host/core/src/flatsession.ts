// tgd on the flat layout (Goggles N3). The ADB shell asks the copy under /data (contract.ts,
// tgdPath). What needs the session's domain, a start and everything in /cache, runs the one in
// /vendor through dji_services: with SELinux enforcing that shell can't enter the domain.
import { device, devPath, type FirmwareInfo, type FlatInstallConfig } from "./contract.ts";
import { shOk, shq, sleep, type Device } from "./device.ts";
import { FLAT_INDEX, flatBinName, parseFlatIndex } from "./flat.ts";
import { parseTgd, type TgdResult, type TgdStatus } from "./tgd.ts";
import type { ServiceRunner } from "./vendorpush.ts";

export function flatLayout(fw: FirmwareInfo | null | undefined): FlatInstallConfig {
  if (fw?.installLayout !== "vendor_flat" || !fw.flat)
    throw new Error(`${fw?.platform ?? "this platform"} firmware ${fw?.version ?? "unknown"} does not use the flat /vendor layout`);
  return fw.flat;
}

/** A tgd command in the session's domain. The channel answers with a status only and runs a command
 *  twice, so the answer comes back in a file that appears complete. */
export async function domainTgd(dev: Device, run: ServiceRunner, args: string): Promise<TgdResult> {
  const bin = flatBinName(device.files.tgd, flatLayout(dev.firmware)), out = devPath("run", "host.out");
  await shOk(dev, `rm -f ${shq(out)}`);
  await run(`${bin} ${args} </dev/null > ${out}.$$ 2>&1; mv -f ${out}.$$ ${out}`);
  for (let i = 0; i < 20; i++) {
    const r = await dev.sh(`cat ${shq(out)} 2>/dev/null`);
    if (r.code === 0) return parseTgd(args, r);
    await sleep(250);
  }
  return { ok: false, error: `tgd ${args.split(" ")[0]}: no answer from dji_services` };
}

/** Test builds of 2026-12 started the mods with a shell launcher that had its state here, and have no
 *  tgd the ADB shell could ask. */
const OLD_LAUNCHER = "/data/local/tmp/tg";
/** What such a build installed, so that an update keeps its mods and start at power-on. */
export async function oldBuildStatus(dev: Device): Promise<TgdStatus | null> {
  const dir = flatLayout(dev.firmware).data_current;
  const index = parseFlatIndex((await dev.sh(`cat ${shq(`${dir}/${FLAT_INDEX}`)} 2>/dev/null`)).out);
  if (!index) return null;
  return {
    ok: true, tgd: "none (update)", installed: true, version: index.version, dir, mods: index.mods, other_versions: [],
    boot_start_installed: true, boot_trigger: null, armed: (await dev.sh(`test -e ${OLD_LAUNCHER}/BOOT`)).code === 0, disabled: false,
    attempts: 0, attempts_max: device.limits.boot_attempts_max, build: { current: "", installed: null }, last_boot: null, last_crash: null,
    session: { running: false, info: null, health: null }, stock_ui: "", vendor_ro: null, ram: false, tree: null,
  };
}
/** End its session and forget it: an install would replace files in use. */
export async function endOldLauncher(dev: Device, log: (s: string) => void): Promise<void> {
  if ((await dev.sh(`test -d ${OLD_LAUNCHER}`)).code !== 0) return;
  log("ending the launcher of an older test build…");
  await dev.sh(`cd ${OLD_LAUNCHER} && [ -e launch.lock ] && touch stop && n=0 && while [ -e launch.lock ] && [ $n -lt 45 ]; do sleep 1; n=$((n+1)); done`);
  await shOk(dev, `rm -rf ${OLD_LAUNCHER}`);
}
