import { authorNames, isCore, modMaturity, supportsFirmware, supportsPlatform, type Manifest, type ModMaturity } from "#core/mod/manifest.ts";
import { selectedCore } from "#core/plan.ts";
import type { Bundle } from "#core/bundle.ts";
import { device, KNOWN_PLATFORMS, platformName } from "#core/contract.ts";
import { compareModCounts, type KnownMod } from "#core/mod/proxy.ts";
import { modSource, type ModSource } from "#core/mod/source.ts";
import { installedFrom, type InstalledMod } from "#core/mod/installed.ts";
import { isTrusted, matchesTrust, TRUST_POLICY, type ModTrust, type TrustRole } from "#core/mod/trust.ts";
import { compare, gt, prerelease, rcompare, satisfies, valid } from "semver";

export interface LocalCheckout { id: string; directory: string; manifest?: Manifest; sha256?: string }

export type ListedMod =
  | { kind: "local"; mod: LocalCheckout }
  | { kind: "installed"; mod: InstalledMod }
  | { kind: "remote"; mod: KnownMod & { trust?: ModTrust }; local?: LocalCheckout };

export const LOCAL_VERSION = "local";
export const INSTALLED_LOCAL_VERSION = "installed-local";

/** The core modules that an install brings on these goggles. `firmware` "": not known, the platform decides. */
export function coreModules(bundle: Pick<Bundle, "meta">, platform: string, firmware: string): Manifest[] {
  const { ids } = selectedCore(bundle, firmware || null, platform);
  return bundle.meta.mods.flatMap(({ manifest }) => ids.has(manifest.id) ? [manifest] : []);
}

/** The mods that are part of tinkerglass, each with the name of the core module that `provides` it: the marketplace
 *  still lists them, but there is nothing to choose. */
export function builtInMods(core: readonly Manifest[] | null): Map<string, string> {
  return new Map((core ?? []).flatMap((m) =>
    m.schema === 3 ? Object.keys(m.provides ?? {}).map((id): [string, string] => [id, m.name]) : []));
}

export interface VersionOption { value: string; label: string; disabled?: boolean; note?: string }

/** The digest a local install of this checkout records. Release archives are built for one goggles model: a live
 *  bundle built for another model says nothing about the installed build. */
export function localCheckoutSha256(bundle: Bundle | null, id: string, platform?: string): string | undefined {
  if (platform && bundle?.meta.platform && bundle.meta.platform !== platform) return undefined;
  const bytes = bundle?.files.get(`mods/${id}/${device.files.mod_release}`);
  if (!bytes) return undefined;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
        "local" in parsed && parsed.local === true &&
        "sha256" in parsed && typeof parsed.sha256 === "string") {
      return parsed.sha256;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** The checkout is the installed local build: same digest, or same version when the checkout's digest is unknown
 *  (no release.json yet, or a live bundle for another goggles model). */
export function isSameLocalBuild(
  installed: Pick<InstalledMod, "version" | "local"> | undefined,
  local: Pick<LocalCheckout, "manifest" | "sha256"> | undefined,
): boolean {
  if (!installed?.local || !local) return false;
  return local.sha256 ? installed.local.sha256 === local.sha256 : installed.version === local.manifest?.version;
}

export type LocalChange = "update" | "rebuild" | "older";

/** How a local checkout differs from the installed local build of the same mod: undefined when it is that build
 *  or no local build is installed. */
export function localChange(
  installed: Pick<InstalledMod, "version" | "local"> | undefined,
  local: Pick<LocalCheckout, "manifest" | "sha256"> | undefined,
): LocalChange | undefined {
  if (!installed?.local || !local?.manifest) return undefined;
  const next = local.manifest.version;
  if (isSameLocalBuild(installed, local)) return undefined;
  const order = valid(next) && valid(installed.version) ? compare(next, installed.version) : next === installed.version ? 0 : 1;
  return order > 0 ? "update" : order === 0 ? "rebuild" : "older";
}

/** A newer version or a rebuild of the installed one. An older build is no update: like a remote downgrade, it is
 *  only offered, not found by the update filter. */
export function hasLocalUpdate(
  installed: Pick<InstalledMod, "version" | "local"> | undefined,
  local: Pick<LocalCheckout, "manifest" | "sha256"> | undefined,
): boolean {
  const change = localChange(installed, local);
  return change === "update" || change === "rebuild";
}

/** What a card says about a local checkout that differs from the installed local build. */
export const localChangeText = (change: LocalChange, next: string): string =>
  change === "rebuild" ? "New local build available" : change === "older" ? `Older local build: ${next}` : `Local build ${next} is available`;

/** The goggles models a release's archive is for, in the contract's order; none for a manifest that names none. */
export const releasePlatforms = (manifest: Manifest | undefined): string[] =>
  manifest?.schema === 3 ? KNOWN_PLATFORMS.filter((id) => id in manifest.platforms) : [];

const goggles = ({ manifest }: { manifest?: Manifest }): string => releasePlatforms(manifest).map(platformName).join(", ");

/** A manifest that names no goggles fits any filter: nothing says where it does not run. */
export function fitsPlatforms(manifest: Manifest | undefined, wanted: readonly string[]): boolean {
  const named = releasePlatforms(manifest);
  return !wanted.length || !named.length || named.some((id) => wanted.includes(id));
}

/** The releases fitting the platform filter, per mod ID; all of a mod none of whose releases fit, so that it still
 *  counts as listed (the card is hidden by fitsPlatforms). */
export function onPlatforms<T extends { id: string; manifest?: Manifest }>(releases: T[], wanted: readonly string[]): T[] {
  const fitting = new Set(releases.filter((release) => fitsPlatforms(release.manifest, wanted)).map((release) => release.id));
  return releases.filter((release) => !fitting.has(release.id) || fitsPlatforms(release.manifest, wanted));
}

export function platformOptions(releases: { manifest?: Manifest }[]): VersionOption[] {
  const listed = new Set(releases.flatMap((release) => releasePlatforms(release.manifest)));
  return KNOWN_PLATFORMS.filter((id) => listed.has(id)).map((id) => ({ value: id, label: platformName(id) }));
}

/** The release to show after choosing a platform: of the same tag, else the newest stable one (`releases` is newest first). */
export function releaseForPlatform<T extends { tag: string; version: string; manifest?: Manifest; yanked?: string }>(
  releases: T[], platform: string, tag: string,
): T | undefined {
  const fitting = releases.filter((release) => releasePlatforms(release.manifest).includes(platform));
  const usable = fitting.filter((release) => release.yanked === undefined);
  return usable.find((release) => release.tag === tag) ?? usable.find((release) => !prerelease(release.version)) ?? usable[0] ?? fitting[0];
}

/** Dropdown entries: the releases of one mod (newest first), then its local checkout / installed local build. With
 *  `platform`, only the releases for it, their labels without goggles names (another dropdown names them).
 *  `unlisted`: the installed build when it is none of the releases, a local one or one the marketplace does not list. */
export function versionOptions(
  releases: (Pick<KnownMod, "tag" | "version" | "sha256"> & { yanked?: string; manifest?: Manifest })[],
  isInstalled: (release: Pick<KnownMod, "tag" | "sha256">) => boolean,
  local?: { manifest?: Manifest; sha256?: string },
  unlisted?: Pick<InstalledMod, "version" | "local">,
  platform?: string,
): VersionOption[] {
  if (platform) releases = releases.filter((mod) => releasePlatforms(mod.manifest).includes(platform));
  const latest = releases.find((mod) => mod.yanked === undefined && !prerelease(mod.version));
  const options = releases.map((mod): VersionOption => {
    const notes = [mod === latest ? "latest" : "", isInstalled(mod) ? "installed" : ""].filter(Boolean);
    const same = releases.filter((other) => other.tag === mod.tag);
    const variants = same.map(goggles);
    const named = !platform && !!goggles(mod) && new Set(variants).size === variants.length;
    const variant = same.length < 2 ? "" : ` · ${named ? goggles(mod) : mod.sha256}`;
    return { value: modVariantKey(mod), label: `v${mod.version}${notes.length ? ` (${notes.join(", ")})` : ""}${variant}` };
  });
  if (local && unlisted?.local && isSameLocalBuild(unlisted, local)) {
    options.push({ value: LOCAL_VERSION, label: `v${local.manifest?.version ?? unlisted.version} (local, installed)` });
  } else {
    if (local) {
      const rebuilt = !!unlisted?.local && local.manifest?.version === unlisted.version;
      options.push({
        value: LOCAL_VERSION,
        label: local.manifest ? `v${local.manifest.version} (${rebuilt ? "local, rebuilt" : "local"})` : "Local checkout",
      });
    }
    if (unlisted) {
      options.push({ value: INSTALLED_LOCAL_VERSION, label: `v${unlisted.version} (${unlisted.local ? "installed, local" : "installed"})` });
    }
  }
  return options;
}

export const modSelectionKey = (mod: Pick<KnownMod, "source" | "id">) => `${mod.source.url}\0${mod.id}`;
export const modVariantKey = (mod: Pick<KnownMod, "tag" | "sha256">) => `${mod.tag}:${mod.sha256}`;

export function isInstalledRelease(mod: KnownMod, installed: InstalledMod[]): boolean {
  return installed.some((item) => item.id === mod.id && item.release?.identity.source === mod.source.url &&
    item.release.identity.tag === mod.tag && item.release.identity.sha256 === mod.sha256);
}

export const availableUpdates = (mod: InstalledMod, choices: readonly KnownMod[]): KnownMod[] =>
  mod.release ? newerReleases({ id: mod.id, version: mod.version, source: mod.release.identity.source }, choices) : [];

/** The archives of the newest release that updates this version from its own repository. */
export function newerReleases(mod: { id: string; version: string; source: string }, choices: readonly KnownMod[]): KnownMod[] {
  if (!valid(mod.version)) return [];
  const updates = choices.filter((choice) => choice.id === mod.id &&
    choice.source.url === mod.source && choice.yanked === undefined &&
    !prerelease(choice.version) && gt(choice.version, mod.version));
  if (!updates.length) return [];
  updates.sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag) || a.sha256.localeCompare(b.sha256));
  return updates.filter((choice) => choice.version === updates[0].version);
}

/** The updates that installed mods start out selected for: the newest release of a mod's own repository, where only
 *  one archive has that version. `seen` (mod IDs) keeps each mod from being selected twice, so that skipping an update
 *  sticks when the list is read again. `holds`: the mods that stay at an older version (version-holds.ts). */
export function defaultUpdates(
  installed: readonly InstalledMod[], choices: KnownMod[], seen: Set<string>, holds: Readonly<Record<string, string>> = {},
): KnownMod[] {
  return installed.flatMap((own) => {
    const updates = seen.has(own.id) ? [] : availableUpdates(own, choices);
    if (updates.length !== 1) return [];
    seen.add(own.id);
    return holds[modSelectionKey(updates[0])] === own.version ? [] : updates;
  });
}

/** Installed without a release (legacy, or incompatible with this tinkerglass): replaced by a marketplace release, or removed. */
export const needsReplacement = (mod: InstalledMod): boolean => !mod.release && !mod.local;

/** Installed without a release source (an install from before the marketplace). */
export const isLegacyMod = (mod: InstalledMod): boolean => needsReplacement(mod) && !mod.incompatible;

export function marketplaceSelection(
  mod: KnownMod, selected: boolean, installed: InstalledMod[], requests: KnownMod[], removed: string[],
): { requests: KnownMod[]; removed: string[] } {
  const previous = installed.find((item) => item.id === mod.id);
  const next = requests.filter((item) => item.id !== mod.id);
  // unselecting a mod that is installed from this source, locally, or without a release removes it
  if (selected) return { requests: next, removed: previous && (needsReplacement(previous) || !!previous.local || previous.release?.identity.source === mod.source.url)
    ? [...new Set([...removed, mod.id])] : removed };
  return {
    requests: isInstalledRelease(mod, installed) ? next : [...next, mod],
    removed: removed.filter((id) => id !== mod.id),
  };
}

/** Installed as an alpha release from the same repository: its other alpha releases are offered too. */
const isInstalledAlpha = (mod: KnownMod, installed: InstalledMod[]): boolean =>
  installed.some(({ id, release }) => id === mod.id && !!release &&
    release.identity.source === mod.source.url && modMaturity(release.manifest) === "alpha");

/** `showAlpha` false leaves out alpha releases, except of mods installed as alpha. */
export function catalogChoices<T extends KnownMod & { trusted: boolean }>(
  mods: T[], installed: InstalledMod[], allowUntrusted: boolean, platform: string, firmware: string, allowUnknown = false, sdk = device.sdk,
  showAlpha = true,
): T[] {
  const permitted = mods.filter((mod) => allowUntrusted || mod.trusted || installedFrom(installed, mod.source.url, mod.id));
  const listed = showAlpha ? permitted : permitted.filter((mod) => modMaturity(mod.manifest) !== "alpha" || isInstalledAlpha(mod, installed));
  const compatible = compatibleReleases(listed, platform, firmware, allowUnknown, sdk);
  const selected = new Set(compatible);
  return mods.filter((mod) => selected.has(mod) || permitted.includes(mod) && isInstalledRelease(mod, installed))
    .sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag));
}

export function compatibleManifest(manifest: Manifest, platform: string, firmware: string, allowUnknown = false, sdk = device.sdk): boolean {
  if (!firmware) return allowUnknown;
  if (manifest.schema === 2) return !manifest.firmware || manifest.firmware.includes(firmware);
  if (!satisfies(sdk, manifest.sdk)) return false;
  const normalized = firmware.split(".").map((part) => String(Number(part))).join(".");
  if (!valid(normalized)) throw new Error("The connected goggles have an invalid firmware version.");
  return supportsFirmware(manifest, platform, firmware);
}

export function compatibleReleases<T extends KnownMod>(mods: T[], platform: string, firmware: string, allowUnknown = false, sdk = device.sdk): T[] {
  return mods.filter((mod) => mod.yanked === undefined &&
    compatibleManifest(mod.manifest, platform, firmware, allowUnknown, sdk))
    .sort((a, b) => rcompare(a.version, b.version) || a.tag.localeCompare(b.tag));
}

export function catalogReleases(mods: KnownMod[], variants: Record<string, string>): KnownMod[] {
  const grouped = new Map<string, KnownMod[]>();
  for (const mod of mods) {
    const key = modSelectionKey(mod);
    const releases = grouped.get(key) ?? [];
    releases.push(mod);
    grouped.set(key, releases);
  }
  return [...grouped.entries()].map(([key, releases]) =>
    releases.find((mod) => modVariantKey(mod) === variants[key]) ?? releases[0]);
}

export function spdxLicenseUrl(license: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(license) ||
      /^(?:LicenseRef-|DocumentRef-|NONE$|NOASSERTION$)/i.test(license)) return null;
  return `https://spdx.org/licenses/${license}.html`;
}

export function safeModLink(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function isGitHubSource(source: ModSource | undefined, url: string | null): boolean {
  return !!source || !!url && new URL(url).hostname === "github.com";
}

type OneOrMany<T extends string> = T | "all" | readonly T[];

/** A marketplace release that is not trusted: shown only with untrusted mods allowed, after the rest. */
export const isUntrustedItem = (item: ListedMod): boolean =>
  item.kind === "remote" && !!item.mod.trust && !isTrusted(item.mod.trust);

type Listed = Pick<KnownMod, "source" | "id">;

const orgOwned = (mod: Listed, org: string) => mod.source.owner.toLowerCase() === org.toLowerCase();

/** The owner a card names under its title: the manifest's name and authors are the publisher's own claim, so a fork
 *  can copy both. Only the organization's own mods need no label. */
export const sourceLabel = (mod: Listed, org = TRUST_POLICY.org): string | null =>
  orgOwned(mod, org) ? null : mod.source.owner;

/** One release per mod ID, so that forks of a mod share a card: from the repository `preferred` names for the ID,
 *  else the organization's, else the first listed. Keeps the order of the first release of each ID. */
export function mergeRepositories<T extends Listed>(
  mods: readonly T[], preferred: (id: string) => string | undefined, org = TRUST_POLICY.org,
): T[] {
  const merged = new Map<string, T>();
  for (const mod of mods) {
    const kept = merged.get(mod.id);
    if (!kept) { merged.set(mod.id, mod); continue; }
    const wanted = preferred(mod.id);
    const rank = (item: T) => item.source.url === wanted ? 0 : orgOwned(item, org) ? 1 : 2;
    if (rank(mod) < rank(kept)) merged.set(mod.id, mod);
  }
  return [...merged.values()];
}

/** Dropdown entries: every repository that lists this mod ID, the organization's first. */
export function repositoryOptions(mods: readonly Listed[], id: string, org = TRUST_POLICY.org): VersionOption[] {
  const sources = new Map<string, Listed>();
  for (const mod of mods) if (mod.id === id) sources.set(mod.source.url, mod);
  return [...sources.values()]
    .sort((a, b) => Number(orgOwned(b, org)) - Number(orgOwned(a, org)) || a.source.url.localeCompare(b.source.url))
    .map((mod) => ({ value: mod.source.url, label: `${mod.source.owner}/${mod.source.repo}` }));
}

/** The owner of the repository of an installed mod that this release, with the same ID but from another repository,
 *  would replace. */
export function replacedOwner(mod: Listed, installed: readonly InstalledMod[]): string | null {
  const other = installed.find((item) => item.id === mod.id && item.release && item.release.identity.source !== mod.source.url);
  if (!other?.release) return null;
  try { return modSource(other.release.identity.source).owner; }
  catch { return other.release.identity.source; }
}

/** The values a filter allows; null when it allows everything ("all", or nothing checked). */
const allowed = <T extends string>(value: OneOrMany<T>): readonly T[] | null =>
  typeof value === "string" ? value === "all" ? null : [value as T] : value.length ? value : null;

/** The manifest of the listed entry itself, whatever version its card shows. */
export const listedManifest = (item: ListedMod): Manifest | undefined =>
  item.kind === "installed" ? item.mod.release?.manifest ?? item.mod.local?.meta.manifest : item.mod.manifest;

/** A filter takes one value or several; a mod passes when it matches any of them. `manifestOf`: what a card shows,
 *  so that the search finds what can be read on it. */
export function filterMods(
  mods: ListedMod[], query: string, origin: OneOrMany<"local" | "remote">,
  status: OneOrMany<ModMaturity>, sort: "name" | "stars" | "downloads" | "attestations" | "author",
  attested: "all" | "yes" | "no" = "all",
  trust: OneOrMany<TrustRole> = "all",
  untrusted: (item: ListedMod) => boolean = isUntrustedItem,
  manifestOf: (item: ListedMod) => Manifest | undefined = listedManifest,
): ListedMod[] {
  const origins = allowed(origin), statuses = allowed(status), trusts = allowed(trust);
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return mods.filter((item) => {
    const { kind, mod } = item;
    const local = item.kind === "remote" ? item.local : undefined;
    const itemOrigin = kind === "installed" ? (mod.release ? "remote" : "local") : kind;
    const hasLocal = kind === "remote" && !!local;
    if (origins && !origins.some((wanted) => wanted === itemOrigin || wanted === "local" && hasLocal)) return false;
    const manifest = manifestOf(item);
    if (statuses && (!manifest || !statuses.includes(modMaturity(manifest)))) return false;
    const count = kind === "remote" ? mod.attestations?.length : 0;
    if (attested === "yes" && !count || attested === "no" && count) return false;
    if (trusts && !(kind === "remote" && mod.trust && trusts.some((wanted) => matchesTrust(mod.trust!, wanted)))) return false;
    const text = [
      mod.id, manifest?.name, manifest?.summary, manifest?.description, manifest?.version,
      manifest?.license, ...(manifest ? authorNames(manifest) : []),
      ...(manifest?.schema === 3 ? Object.entries(manifest.platforms).flat() : manifest?.firmware ?? []),
      ...(manifest?.capabilities ?? []), manifest?.schema === 3 ? manifest.sdk : undefined,
      ...Object.entries(manifest?.requires ?? {}).flat(), ...Object.entries(manifest?.conflicts ?? {}).flat(),
      kind === "remote" ? mod.source.url : undefined,
    ].filter((value): value is string => typeof value === "string").join(" ").toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  }).sort((a, b) => {
    const group = Number(untrusted(a)) - Number(untrusted(b));
    if (group) return group;
    if (sort === "attestations") {
      const order = compareModCounts(a.kind === "remote" ? a.mod.attestations?.length ?? null : null, b.kind === "remote" ? b.mod.attestations?.length ?? null : null);
      if (order) return order;
    }
    if (sort === "stars" || sort === "downloads") {
      const order = compareModCounts(a.kind === "remote" ? a.mod[sort] : null, b.kind === "remote" ? b.mod[sort] : null);
      if (order) return order;
    }
    if (sort === "author") {
      const aManifest = manifestOf(a), bManifest = manifestOf(b);
      const aAuthor = aManifest && authorNames(aManifest)[0];
      const bAuthor = bManifest && authorNames(bManifest)[0];
      if (!aAuthor && bAuthor) return 1;
      if (aAuthor && !bAuthor) return -1;
      if (aAuthor && bAuthor) {
        const order = aAuthor.localeCompare(bAuthor);
        if (order) return order;
      }
    }
    return (manifestOf(a)?.name ?? a.mod.id).localeCompare(manifestOf(b)?.name ?? b.mod.id)
      || a.mod.id.localeCompare(b.mod.id)
      || a.kind.localeCompare(b.kind)
      || (a.kind === "remote" && b.kind === "remote" ? a.mod.source.url.localeCompare(b.mod.source.url) : 0);
  });
}

export const maturityLabel = (maturity: ModMaturity) =>
  maturity === "eol" ? "End of Life" : maturity[0].toUpperCase() + maturity.slice(1);

/** Repositories of the mods preselected on the first installation. */
export const DEFAULT_MODS = [
  "https://github.com/tinkerglass-org/tinkerglass-mod-analog",
  "https://github.com/tinkerglass-org/tinkerglass-mod-osd-fonts",
  "https://github.com/tinkerglass-org/tinkerglass-mod-background",
  "https://github.com/tinkerglass-org/tinkerglass-mod-sounds",
];

/** The release whose pictures stand for this one: older releases often have none, and a card that goes back to one
 *  (Skip) keeps its picture. `versions`: newest first. */
export const picturedRelease = <T extends KnownMod>(mod: T, versions: readonly T[]): T =>
  mod.manifest.images?.length ? mod : versions.find(({ manifest }) => manifest.images?.length) ?? mod;
