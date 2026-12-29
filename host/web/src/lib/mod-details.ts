import type { Bundle } from "#core/bundle.ts";
import { device } from "#core/contract.ts";
import type { Manifest } from "#core/mod/manifest.ts";
import type { InstalledMods } from "#core/mod/installed.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import { modSource, type ModSource } from "#core/mod/source.ts";
import type { ModTrust } from "#core/mod/trust.ts";
import { compatibleReleases, modVariantKey } from "#web/mod-catalog.ts";

export type ModDetailsTarget =
  | { kind: "local"; directory: string }
  | { kind: "remote"; source: string; tag?: string; id?: string; sha256?: string }
  | { kind: "installed"; id: string };

export type ModDetails = {
  manifest: Manifest; origin: string; source?: ModSource; tag?: string; id?: string; digest?: string;
  stars?: number | null; downloads?: number; attestations?: number; listed?: KnownMod["attestations"]; yanked?: string; trust?: ModTrust;
  versions?: { tag: string; version: string; sha256: string; manifest: Manifest }[];
  /** variant keys of the releases of this mod that are installed on the connected goggles */
  installedVariants?: string[];
  local?: boolean;
};

export async function loadModDetails(target: ModDetailsTarget, deps: {
  locals: { id: string; directory: string }[]; platform: string; firmware: string;
  /** the marketplace's releases of this repository only */
  listKnownMods: (source: ModSource) => Promise<(KnownMod & { trust?: ModTrust })[]>;
  /** the dev server's live bundle, the one the catalogue shows local checkouts from */
  loadLocalBundle: () => Promise<Bundle | null>;
  /** verifies the attestations of the variant shown */
  verify?: (mod: Pick<KnownMod, "source" | "tag" | "id" | "sha256" | "attestations">) => Promise<ModTrust>;
  installedSnapshot: () => Promise<InstalledMods | null>; currentBundle: () => Bundle | null;
}): Promise<ModDetails> {
  checkTarget(target);
  if (target.kind === "remote") {
    const mods = await deps.listKnownMods(modSource(target.source));
    const releases = mods.filter((item) => item.source.url === target.source && (!target.id || item.id === target.id));
    if (!releases.length) throw new Error("This repository is not in the marketplace catalog.");
    const compatible = compatibleReleases(releases, deps.platform, deps.firmware, true, deps.currentBundle()?.meta.sdk ?? device.sdk);
    const matches = (item: KnownMod) => (!target.tag || item.tag === target.tag) &&
      (!target.sha256 || item.sha256 === target.sha256);
    const mod = compatible.find(matches) ?? (target.tag || target.sha256 ? releases.find(matches) : undefined);
    if (!mod) throw new Error(target.tag ? "This release is not in the marketplace catalog." : "No compatible release is available.");
    const snapshot = await deps.installedSnapshot().catch(() => null);
    const installedVariants = (snapshot?.mods ?? []).flatMap((item) => item.id === mod.id && item.release?.identity.source === mod.source.url
      ? [modVariantKey(item.release.identity)] : []);
    // attestations that cannot be fetched say nothing about the mod: no verdict is shown, their list says why
    const trust = await deps.verify?.(mod).catch(() => undefined);
    return { manifest: mod.manifest, origin: "Remote", installedVariants, source: mod.source, tag: mod.tag, id: mod.id, digest: mod.sha256,
      stars: mod.stars, downloads: mod.downloads, attestations: mod.attestations?.length, listed: mod.attestations, yanked: mod.yanked,
      ...(trust ? { trust } : {}),
      versions: compatible.filter((item) => item.id === mod.id)
        .map(({ tag, version, sha256, manifest }) => ({ tag, version, sha256, manifest })) };
  }
  if (target.kind === "local") {
    const local = deps.locals.find((item) => item.directory === target.directory);
    if (!local) throw new Error("This local checkout is not available on this server.");
    const bundle = await deps.loadLocalBundle();
    const mod = bundle?.meta.mods.find((item) => item.manifest.id === local.id);
    if (!mod) throw new Error("Local mod details are missing from the current bundle.");
    return { manifest: mod.manifest, origin: "Local checkout", local: true };
  }
  const snapshot = await deps.installedSnapshot();
  const mod = snapshot?.mods.find((item) => item.id === target.id);
  if (!mod) throw new Error("This mod is not installed on the connected goggles.");
  const fallback = deps.currentBundle()?.meta.mods.find((item) => item.manifest.id === mod.id && item.manifest.version === mod.version)?.manifest;
  const manifest = mod.release?.manifest ?? mod.local?.meta.manifest ?? fallback;
  if (!manifest) throw new Error("No metadata is available for this installed mod.");
  const identity = mod.release?.identity;
  const release = identity && { source: modSource(identity.source), tag: identity.tag, id: mod.id, sha256: identity.sha256 };
  const trust = release && await deps.verify?.(release).catch(() => undefined);
  return { manifest, origin: "Installed", local: !!mod.local, ...(release ? {
    source: release.source, tag: release.tag, id: release.id, digest: release.sha256,
  } : {}), ...(trust ? { trust } : {}) };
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
