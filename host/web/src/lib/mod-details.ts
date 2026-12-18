import type { Bundle } from "#core/bundle.ts";
import { device } from "#core/contract.ts";
import { modMaturity, type Manifest } from "#core/mod/manifest.ts";
import type { InstalledMods } from "#core/mod/installed.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import { modSource, type ModSource } from "#core/mod/source.ts";
import { isTrusted, NO_TRUST, type ModTrust } from "#core/mod/trust.ts";
import { rcompare } from "semver";
import { compatibleReleases, migrationIds, modVariantKey, visibleReleases } from "#web/mod-catalog.ts";

export type ModDetailsTarget =
  | { kind: "local"; directory: string }
  | { kind: "remote"; source: string; tag?: string; id?: string; sha256?: string }
  | { kind: "installed"; id: string };

export type ModDetails = {
  manifest: Manifest; origin: string; source?: ModSource; tag?: string; id?: string; digest?: string;
  stars?: number | null; downloads?: number; attestations?: number; yanked?: string; trust?: ModTrust;
  versions?: { tag: string; version: string; sha256: string }[];
  /** variant keys of the releases of this mod that are installed on the connected goggles; absent when that is unknown */
  installedVariants?: string[];
  /** why the installed mods could not be read: which releases are installed is then unknown, not none */
  installedError?: string;
};

export async function loadModDetails(target: ModDetailsTarget, deps: {
  locals: { id: string; directory: string }[]; platform: string; firmware: string;
  /** alpha releases are listed (Developer mode or a PR preview); otherwise only installed ones and migration targets are */
  showAlpha: boolean; allowUntrusted: boolean;
  listKnownMods: () => Promise<(KnownMod & { trust?: ModTrust })[]>; loadBundle: () => Promise<Bundle>;
  /** The installed set; null: confirmed that nothing is installed. A rejection means the state is unknown, not empty. */
  installedSnapshot: () => Promise<InstalledMods | null>; currentBundle: () => Bundle | null;
}): Promise<ModDetails> {
  checkTarget(target);
  if (target.kind === "remote") {
    const mods = await deps.listKnownMods();
    const sdk = deps.currentBundle()?.meta.sdk ?? device.sdk;
    const scoped = mods.filter((item) => item.source.url === target.source && (!target.id || item.id === target.id));
    const matches = (item: KnownMod) => (!target.tag || item.tag === target.tag) &&
      (!target.sha256 || item.sha256 === target.sha256);
    const explicit = !!(target.tag || target.sha256);
    // what no installed state can change is rejected before the goggles are asked
    if (!scoped.length) throw new Error("This repository is not in the marketplace catalog.");
    if (explicit ? !scoped.some(matches) : !compatibleReleases(scoped, deps.platform, deps.firmware, true, sdk).length)
      throw new Error(explicit ? "This release is not in the marketplace catalog." : "No compatible release is available.");
    let installed: InstalledMods["mods"] = [], unavailable: string | undefined;
    try { installed = (await deps.installedSnapshot())?.mods ?? []; }
    catch (error) { unavailable = error instanceof Error ? error.message : String(error ?? "unknown error"); }
    let releases: typeof scoped, compatible: typeof scoped, mod: typeof scoped[number];
    try {
      // the alpha policy sees every repository, as the catalogue does: a stable release elsewhere can outrank a migration alpha
      releases = visibleReleases(
        mods, installed, migrationIds(installed, deps.allowUntrusted, deps.locals),
        (item) => deps.allowUntrusted || isTrusted(item.trust ?? NO_TRUST), deps.showAlpha, deps.platform, deps.firmware, true, sdk,
      ).filter((item) => scoped.includes(item));
      if (!releases.length) throw new Error("This repository is not in the marketplace catalog.");
      compatible = compatibleReleases(releases, deps.platform, deps.firmware, true, sdk);
      const found = compatible.find(matches) ?? (explicit ? releases.find(matches) : undefined);
      if (!found) throw new Error(explicit ? "This release is not in the marketplace catalog." : "No compatible release is available.");
      mod = found;
    } catch (error) {
      // alpha releases are hidden unless installed or migrating: with the installed set unknown, that is not why this one is missing
      if (unavailable !== undefined && scoped.some((item) => modMaturity(item.manifest) === "alpha"))
        throw new Error(`The installed mods could not be read (${unavailable}), ` +
          "and an alpha release opens only in Developer mode, in a pull-request preview, or while it is installed or being migrated. " +
          "Reconnect the goggles in the app and retry.", { cause: error });
      throw error;
    }
    const installedVariants = installed.flatMap((item) => item.id === mod.id && item.release?.identity.source === mod.source.url
      ? [modVariantKey(item.release.identity)] : []);
    return { manifest: mod.manifest, origin: "Remote", source: mod.source, tag: mod.tag, id: mod.id, digest: mod.sha256,
      ...(unavailable === undefined ? { installedVariants } : { installedError: unavailable }),
      stars: mod.stars, downloads: mod.downloads, attestations: mod.attestations, yanked: mod.yanked,
      ...(mod.trust ? { trust: mod.trust } : {}),
      versions: [...new Set([...compatible, ...releases.filter((item) => installedVariants.includes(modVariantKey(item)))])]
        .filter((item) => item.id === mod.id)
        .sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag))
        .map(({ tag, version, sha256 }) => ({ tag, version, sha256 })) };
  }
  if (target.kind === "local") {
    const local = deps.locals.find((item) => item.directory === target.directory);
    if (!local) throw new Error("This local checkout is not available on this server.");
    const bundle = await deps.loadBundle();
    const mod = bundle.meta.mods.find((item) => item.manifest.id === local.id);
    if (!mod) throw new Error("Local mod details are missing from the current bundle.");
    return { manifest: mod.manifest, origin: "Local checkout" };
  }
  const snapshot = await deps.installedSnapshot();
  const mod = snapshot?.mods.find((item) => item.id === target.id);
  if (!mod) throw new Error("This mod is not installed on the connected goggles.");
  const fallback = deps.currentBundle()?.meta.mods.find((item) => item.manifest.id === mod.id && item.manifest.version === mod.version)?.manifest;
  const manifest = mod.release?.manifest ?? mod.local?.meta.manifest ?? fallback;
  if (!manifest) throw new Error("No metadata is available for this installed mod.");
  return { manifest, origin: "Installed", ...(mod.release ? {
    source: modSource(mod.release.identity.source), tag: mod.release.identity.tag, digest: mod.release.identity.sha256,
  } : {}) };
}

/** Route parameters are untrusted: accept only what a link to a canonical source can produce. */
function checkTarget(target: ModDetailsTarget): void {
  if (target.kind === "remote") {
    const parsed = modSource(target.source);
    if (parsed.url !== target.source || parsed.owner.includes("/")) throw new Error("Invalid mod repository.");
    if (target.tag !== undefined && !/^v?\d[0-9A-Za-z.+-]{0,63}$/.test(target.tag)) throw new Error("Invalid release tag.");
    if (target.id !== undefined && !/^[a-z][a-z0-9_]{1,31}$/.test(target.id)) throw new Error("Invalid mod ID.");
    if (target.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(target.sha256)) throw new Error("Invalid archive digest.");
  } else if (target.kind === "local") {
    if (target.directory === "." || target.directory === ".." || /[\/\0]/.test(target.directory))
      throw new Error("Invalid local mod directory.");
  } else if (!/^[a-z][a-z0-9_]{1,31}$/.test(target.id)) throw new Error("Invalid mod ID.");
}
