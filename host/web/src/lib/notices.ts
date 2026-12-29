// Which banners the user has closed, one localStorage key per banner ID. app.html reads the same
// keys to hide prerendered banners before the first paint.
export const DISMISSED_PREFIX = "tg.dismissed.";

/** an ID from free text (a firmware version): app.html puts IDs into a CSS selector */
export const noticeId = (...parts: string[]) => parts.join("-").replace(/[^\w.-]/g, "_");

export function isDismissed(id: string, store?: Pick<Storage, "getItem">): boolean {
  try { return (store ?? globalThis.localStorage)?.getItem(DISMISSED_PREFIX + id) === "1"; } catch { return false; }
}

export function keepDismissed(id: string, store?: Pick<Storage, "setItem">) {
  try { (store ?? globalThis.localStorage)?.setItem(DISMISSED_PREFIX + id, "1"); } catch { /* private mode, quota */ }
}
