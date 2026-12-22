import type { DesktopBridge } from "#core/desktop.ts";

/** The desktop app's side of the window (host/desktop), which its preload puts here before the page runs. Read after mount: the
 *  prerendered page never has it. */
export const desktopBridge = (): DesktopBridge | undefined =>
  typeof window === "undefined" ? undefined : (window as { tgDesktop?: DesktopBridge }).tgDesktop;
