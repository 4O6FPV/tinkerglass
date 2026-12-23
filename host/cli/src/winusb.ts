// Why the goggles are on USB but not usable: on Windows, libusb (the `usb`
// package, and Chrome's WebUSB) can only open an interface bound to WinUSB.
// DJI Assistant binds the DUML interfaces to libusb-win32 (libusb0) instead:
// libusb0.ts opens those.
import { spawnSync } from "node:child_process";

/** The way to a driver that works: DJI's own, which tg and the desktop app use. */
export const DRIVER_HELP = "Install DJI Assistant 2, which brings the driver, then replug the goggles. If that does not help, give the interface WinUSB with Zadig (https://zadig.akeo.ie; see docs/dev.md).";

/** Whether a service is DJI Assistant's driver: `libusb0`, or `libusb0_device` in some versions. */
export const isUsb0 = (service: string): boolean => /^libusb0(_device)?$/i.test(service);

export interface UsbInterfaceDriver { iface: number | null; service: string }

/** The driver Windows bound to each interface of the device (iface null = the device node). */
export function windowsDrivers(vid: number, pid: number): UsbInterfaceDriver[] {
  const id = `USB\\VID_${hex4(vid)}&PID_${hex4(pid)}*`;
  const ps = `@(Get-PnpDevice -PresentOnly | ? InstanceId -like '${id}' | % { [pscustomobject]@{ id = $_.InstanceId; service = $_.Service } }) | ConvertTo-Json -Compress`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", timeout: 20_000 });
  if (r.status !== 0 || !r.stdout.trim()) return [];
  let rows: { id: string; service: string | null }[];
  try { rows = JSON.parse(r.stdout); } catch { return []; }
  return rows.map((row) => {
    const mi = /&MI_([0-9A-F]{2})\\/i.exec(row.id);
    return { iface: mi ? parseInt(mi[1], 16) : null, service: row.service ?? "" };
  }).sort((a, b) => (a.iface ?? -1) - (b.iface ?? -1));
}

/**
 * Explain a device that is enumerated but cannot be opened. `iface` is the
 * interface the caller needs (DUML: 4).
 */
export function explainUnopenable(vid: number, pid: number, iface: number, openError: string): string {
  if (process.platform !== "win32")
    return `the goggles are on USB but cannot be opened (${openError}); on Linux check the udev rule in docs/dev.md`;
  const drivers = windowsDrivers(vid, pid);
  const mine = drivers.find((d) => d.iface === iface);
  const list = drivers.filter((d) => d.iface !== null).map((d) => `${d.iface}=${d.service || "none"}`).join(", ");
  const head = `the goggles are on USB but Windows does not let libusb open them (${openError})`;
  if (!mine) return `${head}. Interface ${iface} has no driver entry${list ? ` (interfaces: ${list})` : ""}; see docs/dev.md (Windows).`;
  if (/^winusb$/i.test(mine.service)) return `${head}, although interface ${iface} uses WinUSB (interfaces: ${list}). Unplug and replug the goggles.`;
  if (isUsb0(mine.service)) return `${head}; interface ${iface} uses DJI Assistant's driver (libusb0), which did not answer either. Close DJI Assistant, then unplug and replug the goggles.`;
  return `${head}: interface ${iface} (DUML) uses ${mine.service || "no driver"}. ${DRIVER_HELP} Interfaces: ${list}`;
}

function hex4(n: number): string {
  return n.toString(16).toUpperCase().padStart(4, "0");
}
