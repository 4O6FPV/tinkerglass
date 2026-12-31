<script lang="ts">
  import { untrack } from "svelte";
  import { resolve } from "$app/paths";
  import { goto } from "$app/navigation";
  import AuthorLinks from "./AuthorLinks.svelte";
  import { platformName, targetPlatform } from "#core/contract.ts";
  import { app, localMods } from "#web/app.svelte.ts";
  import { modVariantKey, safeModLink, spdxLicenseUrl, versionOptions } from "#web/mod-catalog.ts";
  import { loadModDetails, type ModDetails, type ModDetailsTarget } from "#web/mod-details.ts";
  import { listKnownMods, proxiedArchiveUrl, proxiedImageUrls, trustOf } from "#web/mod-proxy.ts";
  import ImageCarousel from "#web/components/ImageCarousel.svelte";
  import ErrorNote from "#web/components/ErrorNote.svelte";
  import ModFacts from "#web/components/ModFacts.svelte";
  import VersionSelect from "#web/components/VersionSelect.svelte";
  import ModAttestations from "#web/components/ModAttestations.svelte";
  import { isCore, type Manifest } from "#core/mod/manifest.ts";
  import { highlightJson } from "#web/json-highlight.ts";

  // `ontarget`: shown in a dialog over the page: another release replaces the target there instead of
  // opening its page, and the dialog has no back link or page title. `picker` false: the dialog has its own choice
  // of versions
  let { target, ontarget, picker = true, onmanifest, pictures = [] }: {
    target: ModDetailsTarget; ontarget?: (target: ModDetailsTarget) => void; picker?: boolean;
    /** the dialog names the mod in its header */
    onmanifest?: (manifest: Manifest) => void;
    /** in a dialog, where this version has none */
    pictures?: string[];
  } = $props();

  let detail = $state<ModDetails | null>(null);
  let loading = $state(true);
  let error = $state("");
  let retry = $state(0);
  const installed = $derived(target.kind === "installed");
  /** Another release of this mod: in place in a dialog, else its own page instead of this one in the history. */
  const showRelease = (source: NonNullable<ModDetails["source"]>, id: string, tag: string, sha256: string) => {
    if (ontarget) ontarget({ kind: "remote", source: source.url, tag, id, sha256 });
    else void goto(`${resolve("/mod/[host]/[owner]/[repo]/[tag]", {
      host: new URL(source.url).hostname, owner: source.owner, repo: source.repo, tag,
    })}?mod=${encodeURIComponent(id)}&sha256=${sha256}`, { replace: true });
  };
  const manifest = $derived(detail?.manifest);
  const licenseUrl = $derived(
    manifest?.license ? spdxLicenseUrl(manifest.license) : null,
  );
  const versionChoices = $derived.by(() => {
    if (!detail?.versions || !detail.tag || !detail.digest) return [];
    const options = versionOptions(detail.versions, (release) => !!detail?.installedVariants?.includes(modVariantKey(release)));
    const current = modVariantKey({ tag: detail.tag, sha256: detail.digest });
    return options.some((option) => option.value === current)
      ? options : [{ value: current, label: `${detail.tag} (not compatible)`, disabled: true }, ...options];
  });
  const homepage = $derived(safeModLink(manifest?.links?.homepage));
  const settings = $derived([...new Set(Object.values(manifest?.config ?? {}).map(({ label }) => label))].join(", "));
  const relations = $derived(([["Needs", manifest?.requires], ["Can't be with", manifest?.conflicts]] as const).map(([title, field]) => ({ title,
    text: (Array.isArray(field) ? field.map((id) => [id, ""]) : Object.entries(field ?? {}))
      .filter(([id]) => !isCore(id)).map(([id, range]) => range && range !== "*" ? `${id} ${range}` : id).join(", ") })).filter(({ text }) => text));
  const issues = $derived(safeModLink(manifest?.links?.issues));

  // the bundles loaded after all: give the header the verdict it could not get
  function showTrust() {
    const shown = detail;
    if (!shown || shown.trust || !shown.source || !shown.tag || !shown.id || !shown.digest) return;
    trustOf(shown.source, shown.tag, shown.id, shown.digest, shown.listed)
      .then((trust) => { shown.trust = trust; }, () => {});
  }

  $effect(() => {
    const current = target;
    void retry;
    let active = true;
    loading = true;
    error = "";
    detail = null;
    untrack(() => loadModDetails(current, {
      locals: localMods,
      platform: app.fw?.platform ?? targetPlatform(),
      firmware: app.fw?.version ?? "",
      listKnownMods,
      loadLocalBundle: () => app.loadLiveBundle(),
      verify: (mod) => trustOf(mod.source, mod.tag, mod.id, mod.sha256, mod.attestations),
      installedSnapshot: () => app.installedSnapshot(),
      currentBundle: () => app.bundle,
    }))
      .then(
        (value) => {
          if (!active) return;
          detail = value;
          onmanifest?.(value.manifest);
          if (current.kind === "remote" && !current.tag && value.source && value.tag && value.digest)
            showRelease(value.source, value.id ?? value.manifest.id, value.tag, value.digest);
        },
        (e) => {
          if (active) error = e instanceof Error ? e.message : String(e);
        },
      )
      .finally(() => {
        if (active) loading = false;
      });
    return () => {
      active = false;
    };
  });
</script>

<svelte:head>
  {#if !ontarget}<title
    >{manifest
      ? `${manifest.name} — tinkerglass`
      : "Mod details — tinkerglass"}</title
  >{/if}
</svelte:head>

{#snippet versionPicker()}
  {#if picker && detail?.source && detail.tag && detail.digest && detail.versions?.length}
        <div class="version-box"><VersionSelect options={versionChoices} value={modVariantKey({ tag: detail.tag, sha256: detail.digest })} onchange={(value) => {
          if (!detail?.source) return;
          const selected = detail.versions?.find((version) => modVariantKey(version) === value);
          if (!selected) return;
          showRelease(detail.source, detail.id ?? detail.manifest.id, selected.tag, selected.sha256);
        }} /></div>
  {/if}
{/snippet}
{#snippet completeManifest()}
  {#if manifest}
      <details class="manifest">
        <summary>Complete manifest</summary>
        <p class="small muted">Includes build, settings, data slots, menu entries and declared links.</p>
        <pre><code>{#each highlightJson(manifest) as token}<span class={token.kind}>{token.text}</span>{/each}</code></pre>
      </details>
  {/if}
{/snippet}
{#snippet proofs()}
    {#if detail?.digest && detail.source && detail.tag && detail.id}
      <ModAttestations source={detail.source} id={detail.id} digest={detail.digest}
        archiveUrl={proxiedArchiveUrl(detail.source, detail.tag, detail.id, detail.digest)}
        repoUrl={detail.source.url} tag={detail.tag} listed={detail.listed} onloaded={showTrust} />
    {/if}
{/snippet}

<section class:stack={!ontarget} class:wrap={!ontarget} class:page={!ontarget}>
  {#if !ontarget}<div>
    <a href={installed ? resolve("/app") : resolve("/mods")}>
      ← {installed ? "Back to app" : "All mods"}
    </a>
  </div>{/if}
  {#if loading}
    <p role="status" class="muted" class:wait={!!ontarget}>Loading mod details…</p>
  {:else if error}
    <div class:wait={!!ontarget}><ErrorNote title="Could not load the mod" text={error} onretry={() => retry++} /></div>
  {:else if ontarget && detail && manifest}
    <div class="sheet">
      {#if detail.source && detail.tag && detail.digest && manifest.images?.length}
        <ImageCarousel name={manifest.name} thumbs
          images={proxiedImageUrls(detail.source, detail.tag, manifest.id, detail.digest, manifest.images)} />
      {:else if pictures.length}
        <ImageCarousel name={manifest.name} thumbs images={pictures} />
      {/if}
      <div class="body">
        <div class="about">
          <ModFacts {manifest} source={detail.source} tag={detail.tag} stars={detail.stars} downloads={detail.downloads} attestations={detail.attestations} trust={detail.trust} local={detail.local} plain />
          <p class="lead">{manifest.summary}</p>
          {@render versionPicker()}
          {#if detail.yanked !== undefined}<p class="note warn" role="alert">Yanked{detail.yanked ? `: ${detail.yanked}` : ""}</p>{/if}
        </div>
        {#if settings}<section><h3>What you can set</h3><p class="muted">{settings}</p></section>{/if}
        {#if manifest.description}<section><h3>About</h3><p class="description">{manifest.description}</p></section>{/if}
        {#if manifest.capabilities?.length}<section><h3>What it does on the goggles</h3>
          <ul>{#each manifest.capabilities as capability}<li>{capability}</li>{/each}</ul></section>{/if}
        <section>
          <h3>Details</h3>
          <dl>
            <div><dt>Version</dt><dd>{detail.tag ?? manifest.version}</dd></div>
            {#if manifest.schema === 3}
              <div><dt>Works with</dt><dd>{Object.entries(manifest.platforms).map(([platform, range]) => `${platformName(platform)}, firmware ${range}`).join("; ")}; tinkerglass SDK {manifest.sdk}</dd></div>
            {:else if manifest.firmware?.length}<div><dt>Works with</dt><dd>Firmware {manifest.firmware.join(", ")}</dd></div>{/if}
            {#each relations as { title, text } (title)}<div><dt>{title}</dt><dd>{text}</dd></div>{/each}
            {#if detail.source || homepage || issues || manifest.links?.companions?.length}<div><dt>Links</dt><dd class="links">
              {#if detail.source}<a href={detail.source.url}>Source on {new URL(detail.source.url).hostname === "github.com" ? "GitHub" : new URL(detail.source.url).hostname}</a>{/if}
              {#if issues}<a href={issues}>Report an issue</a>{/if}
              {#if homepage}<a href={homepage}>Homepage</a>{/if}
              {#each manifest.links?.companions ?? [] as { label, url } (url)}{#if safeModLink(url)}<a href={safeModLink(url)}>{label}</a>{:else}<span>{label}</span>{/if}{/each}
            </dd></div>{/if}
            {#if manifest.authors?.length}<div><dt>Authors</dt><dd><AuthorLinks authors={manifest.authors} /></dd></div>{/if}
            {#if manifest.license}<div><dt>License</dt><dd>{#if licenseUrl}<a href={licenseUrl}>{manifest.license}</a>{:else}{manifest.license}{/if}</dd></div>{/if}
            <div><dt>Mod ID</dt><dd><code>{manifest.id}</code></dd></div>
            {#if detail.digest}<div><dt>Archive SHA-256</dt><dd><code>{detail.digest}</code></dd></div>{/if}
          </dl>
          {@render completeManifest()}
        </section>
        {@render proofs()}
      </div>
    </div>
  {:else if detail && manifest}
    <header class="card hero">
      {#if detail.source && detail.tag && detail.digest && manifest.images?.length}
        <div class="screenshots"><ImageCarousel name={manifest.name}
          images={proxiedImageUrls(detail.source, detail.tag, manifest.id, detail.digest, manifest.images)} /></div>
      {/if}
      <div class="title">
        <h1>{manifest.name}</h1>
        {#if manifest.authors?.length}<p class="muted byline">by <AuthorLinks authors={manifest.authors} /></p>{/if}
      </div>
      <p class="lead">{manifest.summary}</p>
      {@render versionPicker()}
      <ModFacts {manifest} source={detail.source} tag={detail.tag} stars={detail.stars} downloads={detail.downloads} attestations={detail.attestations} trust={detail.trust} local={detail.local} />
      {#if detail.yanked !== undefined}<p class="note warn" role="alert">
          Yanked{detail.yanked ? `: ${detail.yanked}` : ""}
        </p>{/if}
    </header>

    {#if manifest.description}
      <section class="card section">
        <h2>About</h2>
        <p class="description">{manifest.description}</p>
      </section>
    {/if}
    <section class="card section">
      <h2>Mod details</h2>
      <dl>
        <div>
          <dt>Mod ID</dt>
          <dd><code>{manifest.id}</code></dd>
        </div>
        <div>
          <dt>Manifest schema</dt>
          <dd>{manifest.schema}</dd>
        </div>
        {#if manifest.authors?.length}<div>
            <dt>Authors</dt>
            <dd>
              <AuthorLinks authors={manifest.authors} />
            </dd>
          </div>{/if}
        {#if manifest.license}<div>
            <dt>License</dt>
            <dd>
              {#if licenseUrl}<a href={licenseUrl}>
                  {manifest.license}
                </a>{:else}{manifest.license}{/if}
            </dd>
          </div>{/if}
        {#if manifest.schema === 3}<div>
            <dt>SDK compatibility</dt>
            <dd><code>{manifest.sdk}</code></dd>
          </div>{/if}
        {#if manifest.schema === 3}<div>
            <dt>Compatible platforms / firmware</dt>
            <dd>{Object.entries(manifest.platforms).map(([platform, range]) => `${platform} ${range}`).join(", ")}</dd>
          </div>
        {:else if manifest.firmware?.length}<div>
            <dt>Tested firmware</dt>
            <dd>{manifest.firmware.join(", ")}</dd>
          </div>{/if}
        {#if detail.tag}<div>
            <dt>Release tag</dt>
            <dd><code>{detail.tag}</code></dd>
          </div>{/if}
        {#if detail.digest}<div>
            <dt>Archive SHA-256</dt>
            <dd><code>{detail.digest}</code></dd>
          </div>{/if}
        {#if homepage}<div>
            <dt>Homepage</dt>
            <dd><a href={homepage}>{homepage}</a></dd>
          </div>{/if}
        {#if issues}<div>
            <dt>Issues</dt>
            <dd><a href={issues}>{issues}</a></dd>
          </div>{/if}
        {#if manifest.links?.companions?.length}
          <div>
            <dt>Companions</dt>
            <dd>
              {#each manifest.links.companions as companion, i}{i
                  ? ", "
                  : ""}{#if safeModLink(companion.url)}<a
                    href={safeModLink(companion.url) ?? undefined}
                  >
                    {companion.label}
                  </a>{:else}{companion.label}{/if}{/each}
            </dd>
          </div>
        {/if}
      </dl>
      {@render completeManifest()}
    </section>
    {#if manifest.capabilities?.length}
      <section class="card section">
        <h2>Declared behavior</h2>
        <ul>
          {#each manifest.capabilities as capability}<li>
              {capability}
            </li>{/each}
        </ul>
      </section>
    {/if}
    {#if (manifest.requires && Object.keys(manifest.requires).length) || (manifest.conflicts && Object.keys(manifest.conflicts).length)}
      <section class="card section">
        <h2>Compatibility</h2>
        {#if manifest.requires && Object.keys(manifest.requires).length}
          <h3>Requires</h3>
          <ul>
            {#each manifest.schema === 3 ? Object.entries(manifest.requires) : manifest.requires.map( (id) => [id, ""], ) as [id, range]}<li>
                <code>{id}</code>{range ? ` ${range}` : ""}
              </li>{/each}
          </ul>
        {/if}
        {#if manifest.conflicts && Object.keys(manifest.conflicts).length}
          <h3>Conflicts</h3>
          <ul>
            {#each manifest.schema === 3 ? Object.entries(manifest.conflicts) : manifest.conflicts.map( (id) => [id, ""], ) as [id, range]}<li>
                <code>{id}</code>{range ? ` ${range}` : ""}
              </li>{/each}
          </ul>
        {/if}
      </section>
    {/if}
    {@render proofs()}
  {/if}
</section>

<style>
  .wait { padding: 24px; }
  .sheet { line-height: 1.5; }
  .body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 22px; padding: 18px 24px 26px; }
  .about { display: grid; gap: 10px; }
  .sheet .lead { font-size: 17px; }
  .sheet h3 { margin-bottom: 6px; font-weight: 700; letter-spacing: normal; line-height: 1.5; }
  .sheet section > p { max-width: 72ch; line-height: 1.6; }
  .sheet ul { max-width: 72ch; padding-left: 20px; color: var(--muted); }
  .sheet li { margin: 4px 0; }
  .sheet dl { gap: 0; font-size: 14.5px; }
  .sheet dl div { display: flex; flex-wrap: wrap; gap: 2px 16px; padding: 8px 0; border-top: 1px solid var(--line); }
  .sheet dt { flex: 0 0 130px; }
  .sheet dd { flex: 1 1 220px; min-width: 0; }
  .sheet .links { display: flex; flex-wrap: wrap; gap: 4px 16px; }
  .sheet .manifest { padding-top: 8px; border-top: 1px solid var(--line); }
  .sheet :global(.card) { padding: 0; border: 0; box-shadow: none; background: none; }
  .page {
    max-width: 880px;
    padding-block: 32px 40px;
  }
  .hero,
  .section {
    grid-template-columns: minmax(0, 1fr);
    gap: 14px;
    min-width: 0;
  }
  .hero h1,
  .hero p,
  .section h2,
  .section h3,
  .section p {
    margin: 0;
  }
  .lead {
    font-size: 1.08rem;
  }
  .screenshots { overflow: hidden; border-radius: var(--r-sm); }
  .version-box { max-width: 280px; }
  .title { display: grid; gap: 4px; }
  .title h1, .byline { margin: 0; }
  .byline { font-size: 13px; }
  .description {
    white-space: pre-wrap;
  }
  dl {
    display: grid;
    gap: 10px;
    margin: 0;
  }
  dl div {
    display: grid;
    grid-template-columns: minmax(110px, 0.3fr) minmax(0, 1fr);
    gap: 12px;
  }
  dt {
    color: var(--muted);
  }
  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  ul {
    margin: 0;
    padding-left: 22px;
  }
  summary { cursor: pointer; color: var(--muted); font-weight: 600; }
  /* not a grid: the details content slot would size its column to the widest manifest line */
  .manifest { min-width: 0; }
  .manifest p { margin: 8px 0 10px; }
  pre {
    box-sizing: border-box;
    width: 100%;
    max-width: 100%;
    margin: 0;
    padding: 16px;
    overflow-x: auto;
    border-radius: 10px;
    background: var(--surface-2);
    font-size: 13px;
  }
  pre code { font-size: inherit; overflow-wrap: normal; }
  .key { color: var(--accent); }
  .string { color: var(--accent-2); }
  .number { color: var(--warn); }
  .literal { color: var(--bad); }
  @media (max-width: 600px) {
    dl div {
      grid-template-columns: 1fr;
      gap: 3px;
    }
  }
</style>
