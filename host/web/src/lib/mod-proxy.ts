import {
  announceProxiedMod, downloadProxiedMod, fetchProxiedAttestations, listKnownMods as listMods,
  modProxyArchiveUrl, modProxyImageUrl, type KnownMod, type ModVariantSelection, type ProxiedDownloadOptions,
} from "#core/mod/proxy.ts";
import { modSource, type ModSource } from "#core/mod/source.ts";
import { device, targetPlatform } from "#core/contract.ts";
import { compatibleManifest } from "#web/mod-catalog.ts";
import { assessTrust, isTrusted, NO_TRUST, summaryTrust, untrustedError, type AttestationSummary, type ModTrust } from "#core/mod/trust.ts";
import { cachedAttestations, clearAttestationMemory, forgetAttestations } from "./attestation-cache.ts";

const MAX_TRUST_CACHE = 500;
const trustCache = new Map<string, Promise<ModTrust>>();

/** Clear attestations and verification results held in memory (intended for tests). */
export function clearTrustCache(): void {
  trustCache.clear();
  clearAttestationMemory();
}

/** What the marketplace's attestations of an archive prove, verified here and not taken from the marketplace. */
export async function trustOf(
  source: ModSource, tag: string, id: string, digest: string, listed?: AttestationSummary[],
): Promise<ModTrust> {
  let partial = false;
  const verify = async () => {
    const bundles = await loadAttestations(source, tag, id, digest, listed);
    partial = !!listed && bundles.length < listed.length;
    return (await assessTrust(bundles, source, tag, digest)).trust;
  };
  if (!listed) return verify();
  const prefix = `${proxyUrl()}\0${source.url}\0${tag}\0${id}\0${digest}\0`;
  if (!listed.length) {
    for (const key of trustCache.keys()) if (key.startsWith(prefix)) trustCache.delete(key);
    await loadAttestations(source, tag, id, digest, listed);
    return NO_TRUST;
  }
  const key = prefix + JSON.stringify(listed);
  const cached = trustCache.get(key);
  if (cached) return cached;
  if (trustCache.size >= MAX_TRUST_CACHE) {
    const oldest = trustCache.keys().next().value;
    if (oldest !== undefined) trustCache.delete(oldest);
  }
  const pending: Promise<ModTrust> = verify().then((trust) => {
    // the listing is ahead of the bundles served: this verdict may miss one
    if (partial && trustCache.get(key) === pending) trustCache.delete(key);
    return trust;
  }, (error) => {
    if (trustCache.get(key) === pending) trustCache.delete(key);
    throw error;
  });
  trustCache.set(key, pending);
  return pending;
}

export async function trustedMod(source: ModSource, tag: string, id: string, digest: string): Promise<boolean> {
  return isTrusted(await trustOf(source, tag, id, digest));
}

export function proxyUrl(): string {
  const configured: string = import.meta.env?.VITE_TG_MOD_PROXY || "https://api.tinkerglass.org";
  const base = new URL(import.meta.env?.BASE_URL || "/", location.origin);
  return new URL(configured, base).href.replace(/\/$/, "");
}

async function marketplaceRequest<T>(request: () => Promise<T>): Promise<T> {
  try { return await request(); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replace(/\b(?:mod )?proxy\b/gi, "marketplace"), { cause: error });
  }
}

export type CatalogMod = KnownMod & { trust: ModTrust; trusted: boolean };

/** Lists the marketplace's mods, or one repository's, without verifying any: trust here is what their listed
 *  attestations claim, for filtering. The details page and installs verify. */
export const listKnownMods = async (only?: ModSource): Promise<CatalogMod[]> =>
  (await marketplaceRequest(() => listMods(proxyUrl(), true, only))).map((mod) => {
    const trust = summaryTrust(mod.attestations ?? [], mod.source, mod.tag);
    return { ...mod, trust, trusted: isTrusted(trust) };
  });
export const proxiedArchiveUrl = (source: ModSource, tag: string, id: string, digest: string) =>
  modProxyArchiveUrl(proxyUrl(), source, tag, id, digest);
export const proxiedImageUrls = (source: ModSource, tag: string, id: string, digest: string, images: string[] = [], width?: number) =>
  // a proxy without thumbnails ignores the query and serves the original
  images.map((_, index) => modProxyImageUrl(proxyUrl(), source, tag, id, digest, index) + (width ? `?width=${width}` : ""));
/** An archive's bundles. With `listed` (the listing's summaries), they are cached and fetched only when needed. */
export const loadAttestations = (source: ModSource, tag: string, id: string, digest: string, listed?: AttestationSummary[]) =>
  marketplaceRequest(async () => {
    const load = () => fetchProxiedAttestations(proxyUrl(), source, tag, id, digest);
    if (!listed) return load();
    const url = modProxyArchiveUrl(proxyUrl(), source, tag, id, digest).replace(/archive$/, "attestations");
    if (listed.length) return cachedAttestations(url, listed, digest, load);
    await forgetAttestations(url);
    return [];
  });
export const downloadBrowserMod = async (
  source: ModSource, tag?: string, allowUntrusted = false,
  variant: Partial<Pick<ModVariantSelection, "id" | "sha256">> & Pick<ProxiedDownloadOptions, "compatibility" | "installed"> = {},
) => {
  const release = await marketplaceRequest(() => downloadProxiedMod(proxyUrl(), source, tag, {
    allowUntrusted, ...(variant.id ? { modId: variant.id } : {}), ...(variant.sha256 ? { sha256: variant.sha256 } : {}),
    ...(variant.installed ? { installed: variant.installed } : {}),
    ...(variant.compatibility ? { compatibility: variant.compatibility } : {}),
  }));
  if (!allowUntrusted) {
    const { trust, reasons } = await assessTrust(
      await loadAttestations(source, release.tag, release.mod.meta.manifest.id, release.digest), source, release.tag, release.digest);
    if (!isTrusted(trust)) throw untrustedError(source, release.tag, reasons);
  }
  return release;
};

export function downloadSelectedMod(selection: ModVariantSelection, allowUntrusted = false) {
  return downloadBrowserMod(selection.source, selection.tag, allowUntrusted,
    { id: selection.id, sha256: selection.sha256 });
}

export async function addBrowserRepository(
  input: string, selected: string[], firmware: string, sdk = device.sdk, allowUntrusted = false,
  platform: string = targetPlatform(),
): Promise<KnownMod[]> {
  const url = input.trim();
  if (/\s/.test(url)) throw new Error("Enter one repository URL at a time.");
  const source = modSource(url);
  if (selected.includes(source.url)) throw new Error("This repository is already selected.");
  if (!firmware) throw new Error("Connect goggles with a known firmware version before adding a repository.");
  const proxy = proxyUrl();
  const tag = await marketplaceRequest(() => announceProxiedMod(proxy, source));
  const mods = await marketplaceRequest(() => listMods(proxy, true, source));
  const releaseMods = mods.filter((item) => item.source.url === source.url && item.tag === tag);
  const compatible = releaseMods.filter((mod) => mod.yanked === undefined &&
    compatibleManifest(mod.manifest, platform, firmware, false, sdk));
  if (!compatible.length) {
    const reason = releaseMods.length && releaseMods.every((mod) => mod.yanked !== undefined)
      ? releaseMods[0].yanked : undefined;
    throw new Error(reason !== undefined ? `marketplace: yanked${reason ? `: ${reason}` : ""}` : releaseMods.length
      ? "No non-yanked variants are compatible with the connected goggles and SDK."
      : "The latest release has no mod this version of tinkerglass can read (an older or newer release format).");
  }
  const selectedMods: KnownMod[] = [];
  for (const id of new Set(compatible.map((mod) => mod.id))) {
    const release = await downloadBrowserMod(source, tag, allowUntrusted, {
      id, compatibility: { platform, firmware, sdk },
    });
    const mod = compatible.find((item) => item.id === id && item.sha256 === release.digest);
    if (!mod) throw new Error(`${id}: marketplace catalog changed; select a variant explicitly`);
    selectedMods.push(mod);
  }
  return selectedMods;
}

export type { KnownMod } from "#core/mod/proxy.ts";
