// Provisioning of /data/dji/boot-adb.sh on a fresh Goggles N3 (fw 01.00.0900) over the
// dji_blackbox service channel, before the one allowed ADB command runs it. The channel
// executes each command twice (DUML retransmit) and only reports system()'s exit code, so
// every line is written through a grep-guard: present lines are never re-appended, and a
// hand-made boot-adb.sh (e.g. analog-n3's v2) is never touched — provisioning only runs
// when the file is missing. Pure command planning over a ServiceRunner (unit-testable).
// Script per the OpenDJI/analog-n3 findings (TamairNV/analog-n3, findings/root-and-security):
// free port 5037, root seclabel, then the USB composition through a `none` phase — a direct
// switch to the adb composition does not rebind the gadget (verified on real hardware).
import type { ServiceRunner } from "./vendorpush.ts";

export const BOOT_ADB_FILE = "/data/dji/boot-adb.sh";

export const BOOT_ADB_SCRIPT = [
  "#!/system/bin/sh",
  "/system/bin/adb kill-server",
  "setprop service.adb.root 1",
  "setprop sys.usb.config none",
  "sleep 1",
  "setprop sys.usb.config rndis,mass_storage,bulk,acm,adb",
];

function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** The idempotent command that appends `line` to the file unless it is already there. */
export function bootAdbLineCommand(file: string, line: string): string {
  return `grep -qxF ${shq(line)} ${shq(file)} 2>/dev/null || echo ${shq(line)} >> ${shq(file)}`;
}

/** All commands that create the script when it is missing, in order. */
export function bootAdbProvisionCommands(file: string = BOOT_ADB_FILE): string[] {
  return BOOT_ADB_SCRIPT.map((line) => bootAdbLineCommand(file, line));
}

export interface BootAdbProvisionOpts {
  log?: (s: string) => void;
}

export interface BootAdbProvisionResult {
  /** true when the file is on the goggles now (already there or provisioned) */
  present: boolean;
  provisioned: boolean;
}

/**
 * Make sure /data/dji/boot-adb.sh exists on a fresh N3 before the allowed ADB command
 * runs it. The caller answers `opts.exists` with a raw status exchange (`test -f` over
 * the link: 0x00 exists, 0xe8 not), because a ServiceRunner accepts both. Only writes
 * when the file is missing.
 */
export async function provisionBootAdb(
  run: ServiceRunner,
  opts: BootAdbProvisionOpts & { exists: boolean },
): Promise<BootAdbProvisionResult> {
  const log = opts.log ?? (() => {});
  const file = BOOT_ADB_FILE;
  if (opts.exists) return { present: true, provisioned: false };
  log(`provisioning ${file} over the dji_services channel…`);
  for (const c of bootAdbProvisionCommands()) await run(c);
  log(`${file} written`);
  return { present: true, provisioned: true };
}
