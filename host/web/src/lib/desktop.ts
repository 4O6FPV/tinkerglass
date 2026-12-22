import { device } from "#core/contract.ts";
import type { DesktopBridge } from "#core/desktop.ts";
import { makeUsb0 } from "#core/usb0.ts";

/** The desktop app's side of the window (host/desktop), which its preload puts here before the page runs. Read after mount: the
 *  prerendered page never has it. */
export const desktopBridge = (): DesktopBridge | undefined =>
  typeof window === "undefined" ? undefined : (window as { tgDesktop?: DesktopBridge }).tgDesktop;

/** WebUSB for the DUML interface: the page's own, or in the desktop app on Windows DJI Assistant's driver when that has it. */
export async function dumlUsb(): Promise<USB> {
  const ops = desktopBridge()?.usb0, usb0 = ops && makeUsb0(ops, device.usb.vid);
  return usb0 && (await usb0.getDevices().catch(() => [])).length ? usb0 : navigator.usb;
}
