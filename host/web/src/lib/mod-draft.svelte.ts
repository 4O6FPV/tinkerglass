// The changes chosen on the Mods page and not applied yet: they stay while the user looks at "My goggles".
import { isCore } from "#core/mod/manifest.ts";
import type { InstalledMod } from "#core/mod/installed.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import type { NamedMod } from "./mod-review.ts";
import type { Avoided } from "./without.ts";

/** What the catalogue has selected by itself already: it does so once, and the user's choice stays. */
export interface Seen { migrated: Set<string>; updates: Set<string>; recommended: Set<string> }
export const nothingSeen = (): Seen => ({ migrated: new Set(), updates: new Set(), recommended: new Set() });

/** What is installed, from the goggles' status or read from them (InstalledMods, which leaves the core modules out). */
interface Installed { dir?: string; version?: string; mods?: readonly { id: string; version: string }[] }
/** Not only its directory: a flat install (Goggles N3) always has the same one. */
const installedKey = (on: Installed | null | undefined): string | null => on?.dir ? [on.dir, on.version,
  ...(on.mods ?? []).flatMap(({ id, version }) => isCore(id) ? [] : [`${id}@${version}`])].join(" ") : null;
/** Tells builds of one version apart, which the goggles' status cannot. */
const buildsKey = (mods: readonly Partial<InstalledMod>[] = []): string =>
  mods.map(({ id, local, release }) => `${id}@${local?.sha256 ?? release?.identity.sha256}`).join(" ");

export class ModDraft {
  selectedMods = $state<KnownMod[]>([]);
  selectedLocal = $state<string[]>([]);
  remove = $state<string[]>([]);
  files = $state<File[]>([]);
  /** what the catalogue selected by itself: Reset goes back to it */
  preselected = $state<KnownMod[]>([]);
  seen = $state.raw(nothingSeen());
  /** the releases the catalogue offers for these goggles */
  choices = $state.raw<KnownMod[]>([]);
  /** how many changes Apply would make; null until the page has read what is installed and what is on offer */
  count = $state<number | null>(null);
  /** the installed set the changes were chosen for (installedKey); null: nothing installed, undefined: not read yet */
  on = $state<string | null | undefined>(undefined);
  /** the mod to switch off once the page has read what is installed ("Apply without") */
  without = $state.raw<NamedMod | null>(null);
  /** the mod that was switched off that way: nothing selects it by itself again */
  avoided = $state.raw<Avoided | null>(null);
  private builds = "";
  /** how often the changes were dropped: what was asked for before that no longer belongs here */
  drops = 0;

  /** The changes were chosen for what is installed now. */
  fits(installed: Installed | null | undefined): boolean { return this.on !== undefined && this.on === installedKey(installed); }

  /** The page read what is installed: changes chosen for another set of mods do not fit it. */
  startFrom(installed: Installed & { mods?: readonly Partial<InstalledMod>[] } | null) {
    const { without } = this, builds = buildsKey(installed?.mods);
    if (this.on !== undefined && (!this.fits(installed) || this.builds !== builds)) this.drop();
    this.without = without;
    this.builds = builds;
    this.on = installedKey(installed);
  }

  drop() {
    this.drops++;
    this.selectedMods = [];
    this.selectedLocal = [];
    this.remove = [];
    this.files = [];
    this.preselected = [];
    this.seen = nothingSeen();
    this.choices = [];
    this.count = null;
    this.on = undefined;
    this.without = null;
    this.avoided = null;
  }
}

export const draft = new ModDraft();
