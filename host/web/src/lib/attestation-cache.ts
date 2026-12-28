// Attestation bundles fetched from the marketplace, held in memory and in Cache Storage: fetched when first needed,
// and again once the listing summarizes them differently. They are untrusted input like the network's: every use
// verifies them.
import { parseAttestationBundle } from "#core/mod/attestation.ts";
import type { fetchProxiedAttestations } from "#core/mod/proxy.ts";
import type { AttestationSummary } from "#core/mod/trust.ts";

type ProxiedBundles = Awaited<ReturnType<typeof fetchProxiedAttestations>>;

const NAME = "tg-attestations-v1";
const MAX = 500;
const memory = new Map<string, { revision: string; bundles: Promise<ProxiedBundles> }>();

/** Forget what is held in memory (intended for tests). */
export const clearAttestationMemory = (): void => memory.clear();

/** Drop what is held of `url`: the listing counts none any more. */
export async function forgetAttestations(url: string): Promise<void> {
  memory.delete(url);
  try { await (await caches.open(NAME)).delete(url); }
  catch { /* no Cache Storage here */ }
}

async function stored(url: string, revision: string, digest: string): Promise<ProxiedBundles | null> {
  try {
    const hit = await (await caches.open(NAME)).match(url);
    const value = await hit?.json() as { revision: string; bundles: ProxiedBundles } | undefined;
    if (value?.revision !== revision) return null;
    return value.bundles.map(({ bundle, githubId }) =>
      ({ bundle: parseAttestationBundle(bundle, digest), ...(githubId !== undefined ? { githubId } : {}) }));
  } catch { return null; }     // no Cache Storage here, or a copy that cannot be read
}

async function store(url: string, revision: string, bundles: ProxiedBundles): Promise<void> {
  try { await (await caches.open(NAME)).put(url, Response.json({ revision, bundles })); }
  catch { /* a full or unavailable store only costs a request */ }
}

/** The bundles at `url`, which the listing summarizes as `listed`. */
export function cachedAttestations(
  url: string, listed: AttestationSummary[], digest: string, load: () => Promise<ProxiedBundles>,
): Promise<ProxiedBundles> {
  const revision = JSON.stringify(listed);
  const held = memory.get(url);
  if (held?.revision === revision) return held.bundles;
  if (memory.size >= MAX) memory.delete(memory.keys().next().value!);
  const forget = () => { if (memory.get(url)?.bundles === bundles) memory.delete(url); };
  const bundles: Promise<ProxiedBundles> = stored(url, revision, digest).then(async (found) => {
    if (found) return found;
    const fetched = await load();
    // fewer than listed: the listing is out of date, so ask again next time
    if (fetched.length < listed.length) forget();
    else await store(url, revision, fetched);
    return fetched;
  });
  memory.set(url, { revision, bundles });
  bundles.catch(forget);
  return bundles;
}
