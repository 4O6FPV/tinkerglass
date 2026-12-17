// Session control for the enforcing flat /vendor backend (Goggles N3): the boot launcher
// /vendor/tg_boot.sh starts the modded UI; the host triggers it through dji_services, reads the
// pid from /data/local/tmp/tg/ui.pid and stops it with /data/local/tmp/tg/stop.
import type { FirmwareInfo } from "./contract.ts";
import { shq, type Device } from "./device.ts";
import type { ServiceRunner } from "./vendorpush.ts";

export const FLAT_STATE_DIR = "/data/local/tmp/tg";

export interface FlatSessionStatus {
  running: boolean;
  pid: number | null;
}

export interface FlatSessionOpts {
  timeoutMs?: number;
  pollMs?: number;
  log?: (s: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function flatSessionStatus(dev: Device): Promise<FlatSessionStatus> {
  const r = await dev.sh(`cat ${shq(`${FLAT_STATE_DIR}/ui.pid`)} 2>/dev/null`);
  const pid = Number.parseInt(r.out.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return { running: false, pid: null };
  const alive = await dev.sh(`test -d /proc/${pid}`);
  return alive.code === 0 ? { running: true, pid } : { running: false, pid: null };
}

/** Ask dji_services to run /vendor/tg_boot.sh detached (it waits for the stock UI itself) and wait
 *  until the launcher reports the modded UI's pid. */
export async function startFlatSession(
  dev: Device, fw: FirmwareInfo, runService: ServiceRunner, opts: FlatSessionOpts = {},
): Promise<FlatSessionStatus> {
  const cfg = fw.flat;
  if (fw.installLayout !== "vendor_flat" || !cfg) throw new Error(`${fw.platform} does not use the flat /vendor layout`);
  const log = opts.log ?? (() => {});
  const timeoutMs = opts.timeoutMs ?? 20000;
  const pollMs = opts.pollMs ?? 250;
  let st = await flatSessionStatus(dev);
  if (st.running) return st;
  log("starting the mods through /vendor/tg_boot.sh…");
  const cmd = `/system/bin/sh ${cfg.boot_script} </dev/null >/dev/null 2>&1 &`;
  await runService(cmd);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    await defaultSleep(pollMs);
    st = await flatSessionStatus(dev);
    if (st.running) {
      log(`modded UI running (pid ${st.pid})`);
      return st;
    }
  }
  throw new Error(`the flat session did not start within ${timeoutMs} ms (see ${FLAT_STATE_DIR}/boot.log and ui.log)`);
}

/** Stop the modded UI through the launcher's stop file and wait for its pid to disappear. */
export async function stopFlatSession(dev: Device, opts: FlatSessionOpts = {}): Promise<boolean> {
  const log = opts.log ?? (() => {});
  const timeoutMs = opts.timeoutMs ?? 15000;
  const pollMs = opts.pollMs ?? 250;
  if (!(await flatSessionStatus(dev)).running) return false;
  log("stopping the modded UI…");
  await dev.sh(`touch ${shq(`${FLAT_STATE_DIR}/stop`)}`);
  const deadline = Date.now() + timeoutMs;
  let gone = false;
  while (Date.now() <= deadline) {
    await defaultSleep(pollMs);
    if (!(await flatSessionStatus(dev)).running) { gone = true; break; }
  }
  await dev.sh(`rm -f ${shq(`${FLAT_STATE_DIR}/stop`)}`).catch(() => undefined);
  if (!gone) throw new Error(`the modded UI did not stop within ${timeoutMs} ms`);
  return true;
}

/** Boot kill switch (/data/local/tmp/tg/DISABLED): true disables the boot launcher, false clears it. */
export async function setFlatBootDisabled(dev: Device, disabled: boolean): Promise<void> {
  if (disabled) await dev.sh(`mkdir -p ${shq(FLAT_STATE_DIR)} && touch ${shq(`${FLAT_STATE_DIR}/DISABLED`)}`);
  else await dev.sh(`rm -f ${shq(`${FLAT_STATE_DIR}/DISABLED`)}`);
}
