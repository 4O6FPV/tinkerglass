// Updates are selected by themselves, which would undo going back to an older version on the next visit: a mod
// stays at an older version that was applied until the user asks for the update. The browser remembers it.
import type { InstalledMod } from "#core/mod/installed.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import { modSelectionKey, newerReleases } from "./mod-catalog.ts";

export const HOLDS_KEY = "tg.heldVersions";

/** the held version by repository and mod ID (modSelectionKey) */
export type Holds = Readonly<Record<string, string>>;
/** The held versions of every pair of goggles this browser was used with: it cannot tell which is which, so one pair
 *  never drops what another holds. */
export type StoredHolds = Readonly<Record<string, readonly string[]>>;

export function readHolds(store?: Pick<Storage, "getItem">): StoredHolds {
  try {
    const parsed: unknown = JSON.parse((store ?? globalThis.localStorage)?.getItem(HOLDS_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, versions]) =>
      Array.isArray(versions) && versions.every((version) => typeof version === "string")));
  } catch { return {}; }
}

export function writeHolds(holds: StoredHolds, store?: Pick<Storage, "setItem">) {
  try { (store ?? globalThis.localStorage)?.setItem(HOLDS_KEY, JSON.stringify(holds)); } catch { /* private mode, quota */ }
}

/** The holds of the versions that are installed; the others say nothing about these goggles. */
export function currentHolds(holds: StoredHolds, installed: readonly InstalledMod[]): Holds {
  return Object.fromEntries(installed.flatMap((mod) => {
    const key = mod.release && `${mod.release.identity.source}\0${mod.id}`;
    return key && holds[key]?.includes(mod.version) ? [[key, mod.version]] : [];
  }));
}

/** Without the hold of the installed version that this release replaces. */
export function withoutHold(holds: StoredHolds, mod: Pick<KnownMod, "source" | "id">, installed: readonly InstalledMod[]): StoredHolds {
  const key = modSelectionKey(mod), version = currentHolds(holds, installed)[key];
  if (version === undefined) return holds;
  const { [key]: held, ...others } = holds, rest = held.filter((item) => item !== version);
  return rest.length ? { ...others, [key]: rest } : others;
}

/** The holds after an install that succeeded: of the selected releases that an update would replace, those that the
 *  goggles now report. */
export function holdsAfter(
  holds: StoredHolds, selected: readonly KnownMod[], choices: readonly KnownMod[], reported: readonly { id: string; version: string }[],
): StoredHolds {
  const older = selected.filter((mod) => newerReleases({ id: mod.id, version: mod.version, source: mod.source.url }, choices).length > 0 &&
    reported.some(({ id, version }) => id === mod.id && version === mod.version));
  return { ...holds, ...Object.fromEntries(older.map((mod) => {
    const key = modSelectionKey(mod);
    return [key, [...new Set([...holds[key] ?? [], mod.version])]];
  })) };
}
