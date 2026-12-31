<script lang="ts">
  // The facts row of a mod, shared by the catalog cards and the detail page.
  import { modMaturity, type Manifest } from "#core/mod/manifest.ts";
  import { modReleaseUrl, type ModSource } from "#core/mod/source.ts";
  import { platformShortName } from "#core/contract.ts";
  import { maturityLabel, isGitHubSource, releasePlatforms, safeModLink } from "#web/mod-catalog.ts";
  import Icon from "./Icon.svelte";
  import { isTrusted, trustReason, type ModTrust } from "#core/mod/trust.ts";
  import ModStats from "./ModStats.svelte";

  let { manifest, source, tag, stars = null, downloads = null, attestations = null, trust, local = false, platforms = false, plain = false }: {
    manifest: Manifest;
    local?: boolean;
    /** badges for the goggles models the manifest names */
    platforms?: boolean;
    /** without the pill around each number and link */
    plain?: boolean;
    source?: ModSource;
    tag?: string;
    stars?: number | null;
    downloads?: number | null;
    attestations?: number | null;
    trust?: ModTrust;
  } = $props();

  const sourceUrl = $derived(source?.url ?? safeModLink(manifest.links?.source));
  const github = $derived(isGitHubSource(source, sourceUrl));
  const maturity = $derived(modMaturity(manifest));
</script>

<div class="facts" class:plain>
  <ModStats {stars} {downloads} {attestations} {trust} {plain} />
  {#each platforms ? releasePlatforms(manifest) : [] as id (id)}<span class="fact"><Icon name="chip" size={14} /> {platformShortName(id)}</span>{/each}
  {#if sourceUrl}<a class="fact link" href={source && tag ? modReleaseUrl(source, tag) : sourceUrl}
    target={github ? "_blank" : undefined} rel={github ? "noopener noreferrer" : undefined}>{#if github}<Icon name="github" size={14} />{/if} {github ? "GitHub" : "Source"} ↗</a>{/if}
  {#if local}<span class="fact" title="Installed from a local build">Local</span>{/if}
  {#if maturity !== "stable"}<span class="fact warn"><Icon name="flag" size={14} /> {maturityLabel(maturity)}</span>{/if}
  {#if trust && !isTrusted(trust)}<span class="fact bad" title={trustReason(trust, attestations)}>{plain ? "Not from a maintainer" : "Untrusted"}</span>{/if}
</div>

<style>
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; position: relative; z-index: 2; }
  .fact { display: inline-flex; align-items: center; gap: 4px; padding: 4px 9px; border-radius: 6px; background: var(--surface-2);
    color: var(--muted); font-size: 12px; font-weight: 600; }
  .fact.warn { background: var(--warn-soft); color: var(--warn); }
  .fact.bad { background: var(--bad-soft); color: var(--bad); }
  .plain { gap: 4px 14px; color: var(--muted); font-size: 13.5px; font-weight: 600; }
  .plain .fact { padding: 1px 8px; font-size: inherit; font-weight: 650; }
  .plain .fact.link { min-width: 0; min-height: 0; padding: 0; background: none; font-weight: 600; }
  .link { color: var(--accent); text-decoration: none; }
  .link:hover { text-decoration: underline; }
</style>
