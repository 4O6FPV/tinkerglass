// SELinux for host connections: goggles that booted stock are made permissive by the host's own
// server (core.link --socket) before it serves, through the kernel's enforce byte (docs/safety.md,
// I8); it refuses to serve when that does not take. The Goggles N3's server serves in either mode
// (permissive.ts switches there). Here: the firmware a connection records, and the refusal hosts
// show (once, without retrying: a retry cannot change it).
import { detectPlatform, firmwareFromBuild, firmwareFromIncremental, firmwareInfo, firmwareListText, platformName, targetPlatform, type FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";

/** Why goggles that stayed enforcing are refused: everything of ours needs permissive (the
 *  server may not run tgd in the session's domain, remount /vendor, write /cache or reach our tree). */
export function stayedEnforcing(fw: FirmwareInfo | undefined): string {
  const platform = fw && fw.platform !== targetPlatform() ? `${platformName(fw.platform)} ` : "";
  const tested = fw?.supported.length ? firmwareListText(fw.supported) : fw?.latest ?? "?";
  const advice = fw?.status === "supported"
    ? "Restart the goggles and connect again."
    : `It is tested on firmware ${tested}: update the goggles to it with DJI Fly, or wait for a tinkerglass that knows this firmware.`;
  return `SELinux stays enforcing: ${platform}firmware ${fw?.version ?? "unknown"} has no known selinux_state address, ` +
    "so tinkerglass cannot switch it to permissive and does not work with these goggles. " + advice;
}

/** The host's server refused to serve: SELinux stayed enforcing (it said `enforcing`, exit 3). */
export class StaysEnforcing extends Error {
  constructor(fw: FirmwareInfo | undefined) {
    super(stayedEnforcing(fw));
    this.name = "StaysEnforcing";
  }
}

/** The goggles' platform from their Android product properties. The hint, from the last DUML handshake,
 *  counts only when they say nothing: with two goggles it can be about the other ones. */
export async function detectDevicePlatform(dev: Device, hint?: string | null): Promise<string> {
  const fromDevice = detectPlatform((await dev.sh("getprop ro.product.device")).out);
  if (fromDevice) return fromDevice;
  const fromName = detectPlatform((await dev.sh("getprop ro.product.name")).out);
  return fromName ?? detectPlatform(hint) ?? targetPlatform();
}

/** Once per ADB connection: records the firmware. `firmware` is set only once it finished, so a
 *  transport can mark a connection that is not set up yet (no `firmware`). */
export async function connected(dev: Device, platformHint?: string | null): Promise<void> {
  const platform = await detectDevicePlatform(dev, platformHint);
  const version = firmwareFromBuild((await dev.sh("getprop ro.dji.build.version")).out.trim(), platform)
    ?? firmwareFromIncremental((await dev.sh("getprop ro.build.version.incremental")).out.trim(), platform);
  dev.firmware = firmwareInfo(version, platform);
}

/** The mods install and run under enforcing too, so a connection never refuses these goggles for it
 *  (the Goggles N3; firmware with policyLoad is made permissive all the same). */
export const installsEnforcing = (fw: FirmwareInfo | null | undefined): boolean =>
  fw?.installLayout === "vendor_flat" && fw.flat !== null;
