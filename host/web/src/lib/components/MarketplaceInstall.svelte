<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { app, localMods, type MarketplacePreview } from "#web/app.svelte.ts";
  import type { KnownMod } from "#core/mod/proxy.ts";
  import type { InstalledMods } from "#core/mod/installed.ts";
  import {
    DEFAULT_MODS,
    isLegacyMod,
    localCheckoutSha256,
    marketplaceSelection,
    modSelectionKey,
    modVariantKey,
  } from "#web/mod-catalog.ts";
  import AddRepository from "./AddRepository.svelte";
  import ModCatalog from "./ModCatalog.svelte";
  import ErrorNote from "./ErrorNote.svelte";
  import ExperimentalWarning from "./ExperimentalWarning.svelte";
  import InstallSpace from "./InstallSpace.svelte";
  import ModReview from "./ModReview.svelte";
  import UsbClaimNote from "./UsbClaimNote.svelte";
  import UsbHeld from "./UsbHeld.svelte";

  let selectedMods = $state<KnownMod[]>([]);
  let selectedLocal = $state<string[]>([]);
  let files = $state<File[]>([]);
  let remove = $state<string[]>([]);
  let busy = $state(false);
  let adding = $state(false);
  let error = $state("");
  let catalogRevision = $state(0);
  let preview = $state<MarketplacePreview | null>(null);
  let snapshot = $state<InstalledMods | null>(null);
  let snapshotLoading = $state(true);
  let snapshotError = $state("");
  const installed = $derived(snapshot?.mods ?? []);
  const locals = $derived(
    localMods.map(({ id, directory }) => ({
      id,
      directory,
      manifest: app.localBundle?.meta.mods.find((mod) => mod.manifest.id === id)
        ?.manifest,
      sha256: localCheckoutSha256(app.localBundle, id, app.fw?.platform),
    })),
  );
  const selected = $derived(selectedMods.map(modSelectionKey));
  const selectedVariants = $derived(
    Object.fromEntries(
      selectedMods.map((mod) => [modSelectionKey(mod), modVariantKey(mod)]),
    ),
  );
  const sources = $derived([
    ...new Set(selectedMods.map((mod) => mod.source.url)),
  ]);
  async function loadInstalled() {
    snapshotLoading = true;
    snapshotError = "";
    try {
      snapshot = await app.installedSnapshot();
      // a plan is only valid for the installed mods it was prepared for
      preview = null;
    } catch (e) {
      snapshotError = e instanceof Error ? e.message : String(e);
    } finally {
      snapshotLoading = false;
    }
  }
  // a rebuild while the page is open shows when the user comes back to it
  const loadLocalMods = (ifChanged = false) => {
    if (localMods.length) void app.loadLiveBundle(ifChanged).catch(() => {});
  };
  onMount(() => {
    void loadInstalled();
    loadLocalMods();
  });
  onDestroy(() => {
    void app.releaseMarketplace();
  });

  function toggleMod(mod: KnownMod, isSelected: boolean) {
    const next = marketplaceSelection(
      mod,
      isSelected,
      installed,
      selectedMods,
      remove,
    );
    selectedMods = next.requests;
    remove = next.removed;
    selectedLocal = selectedLocal.filter((id) => id !== mod.id);
    preview = null;
  }
  function toggleLocal(id: string) {
    const wasSelected = selectedLocal.includes(id);
    selectedLocal = wasSelected
      ? selectedLocal.filter((item) => item !== id)
      : [...selectedLocal, id];
    selectedMods = selectedMods.filter((item) => item.id !== id);
    remove =
      wasSelected && installed.some((item) => item.id === id)
        ? [...new Set([...remove, id])]
        : remove.filter((item) => item !== id);
    preview = null;
  }
  function selectVersion(mod: KnownMod) {
    const key = modSelectionKey(mod);
    const previous = installed.find(
      (item) =>
        item.id === mod.id && item.release?.identity.source === mod.source.url,
    );
    if (
      selected.includes(key) ||
      (previous && !remove.includes(mod.id) && !selectedLocal.includes(mod.id))
    ) {
      selectedMods = selectedMods.filter((item) => item.id !== mod.id);
      if (
        !previous?.release ||
        previous.release.identity.tag !== mod.tag ||
        previous.release.identity.sha256 !== mod.sha256
      )
        selectedMods = [...selectedMods, mod];
    }
    preview = null;
  }
  function addMods(mods: KnownMod[]) {
    for (const mod of mods) {
      selectedMods = [
        ...selectedMods.filter((item) => item.id !== mod.id),
        mod,
      ];
      selectedLocal = selectedLocal.filter((id) => id !== mod.id);
      remove = remove.filter((id) => id !== mod.id);
      selectedLocal = selectedLocal.filter((id) => id !== mod.id);
    }
    preview = null;
    catalogRevision++;
  }
  function removeSource(url: string) {
    selectedMods = selectedMods.filter((mod) => mod.source.url !== url);
    preview = null;
  }
  function keepVersion(id: string) {
    selectedMods = selectedMods.filter((mod) => mod.id !== id);
    selectedLocal = selectedLocal.filter((item) => item !== id);
    remove = remove.filter((item) => item !== id);
    preview = null;
  }
  async function prepare() {
    busy = true;
    error = "";
    preview = null;
    const requested = selectedMods, removals = remove, chosenFiles = files, installed = snapshot, local = selectedLocal;
    try {
      const ready = await app.previewMarketplace(requested, removals, chosenFiles, installed, local);
      // a selection that changed while it ran makes this review stale
      if (requested !== selectedMods || removals !== remove || chosenFiles !== files || installed !== snapshot || local !== selectedLocal) return;
      preview = ready;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
      catalogRevision++;
    }
  }
  function install() {
    if (!preview) return;
    const selected = preview.prepared.plan.mods
      .filter((mod) => !mod.manifest.id.startsWith("core."))
      .map((mod) => mod.manifest.id);
    // whatever happened, a plan is prepared again for the goggles as they are now
    void app.install(selected, {
      marketplace: preview,
      downgrade: !!preview.downgrade,
    }).finally(() => {
      preview = null;
    });
  }
</script>

<svelte:window onfocus={() => loadLocalMods(true)} />

<div class="install-page">
  <header class="card intro">
    <div class="heading">
      <span class="eyebrow">Marketplace</span>
      <h2>{installed.length ? "Install or remove mods" : "Install mods"}</h2>
      <p class="muted">
        Check mods to install or keep them, uncheck installed mods to remove them, then review the changes.
      </p>
    </div>
    {#if !app.status?.installed}<ExperimentalWarning />{/if}
    <p class="note warn">
      Mods run with device privileges. Check each repository or ZIP before
      installing. Settings and data are kept.
    </p>
  </header>

  <section class="section" aria-labelledby="marketplace-heading">
    <div class="section-heading">
      <h3 id="marketplace-heading">Available mods</h3>
    </div>
    <p class="small muted">
      Click on a title for details and manifest.
    </p>
    {#if installed.some((mod) => mod.incompatible)}
      <p class="note warn">
        {installed.filter((mod) => mod.incompatible).map((mod) => `${mod.id} ${mod.version}`).join(", ")}
        {installed.filter((mod) => mod.incompatible).length === 1 ? "was" : "were"} built for another tinkerglass version
        and cannot stay installed. Each one is selected with its current marketplace release; one without a release is
        removed.
      </p>
    {/if}
    {#if installed.some(isLegacyMod)}
      <p class="note info">
        Some installed mods predate the marketplace. Each one is selected with
        the release of the same mod and will be migrated to it; unselect a mod
        to remove it instead.
      </p>
    {/if}
    {#if localMods.length && app.live.error}<ErrorNote
        title="Could not load the local mods"
        text={app.live.error}
        onretry={() => loadLocalMods()}
      />{/if}
    {#if snapshotLoading}<p class="small muted" role="status">
        Loading installed mods…
      </p>
    {:else if snapshotError}<ErrorNote
        title="Could not read the installed mods"
        text={snapshotError}
        onretry={loadInstalled}
      />
    {:else}
      <ModCatalog
        recommended={app.status?.installed ? [] : DEFAULT_MODS}
        onselect={toggleMod}
        onversion={selectVersion}
        onkeep={keepVersion}
        {selectedVariants}
        disabled={busy || adding}
        {selected}
        {installed}
        {locals}
        {selectedLocal}
        onselectLocal={toggleLocal}
        removed={remove}
        onselectInstalled={(id, isSelected) => {
          remove = isSelected
            ? [...new Set([...remove, id])]
            : remove.filter((item) => item !== id);
          selectedMods = selectedMods.filter((item) => item.id !== id);
          selectedLocal = selectedLocal.filter((item) => item !== id);
          preview = null;
        }}
        revision={catalogRevision}
      />
    {/if}
  </section>

  {#if app.allowUntrusted}
    <AddRepository
      {sources}
      disabled={busy || !!app.busy || snapshotLoading || !!snapshotError}
      onadd={addMods}
      onremove={removeSource}
      onbusychange={(value) => {
        adding = value;
      }}
    />
  {/if}

  {#if app.allowUntrusted}<section
      class="card options"
      aria-labelledby="zip-heading"
    >
      <div>
        <h3 id="zip-heading">Add Mod from ZIP file</h3>
        <p class="small muted">Choose mod release ZIPs not listed above.</p>
      </div>
      <label class="source-input">
        Mod ZIP files
        <input
          type="file"
          accept=".zip,application/zip"
          multiple
          disabled={busy || adding}
          onchange={(e) => {
            files = Array.from(e.currentTarget.files ?? []);
            preview = null;
          }}
        />
      </label>
    </section>{/if}

  {#if !preview}
    <section class="card options" aria-labelledby="review-heading">
      <div class="heading">
        <span class="eyebrow">Next step</span>
        <h2 id="review-heading">Review changes</h2>
        <p class="small muted">See exactly what changes before anything is installed.</p>
      </div>
      <div class="row">
        <button
          class="primary"
          onclick={prepare}
          disabled={busy ||
            adding ||
            !!app.busy ||
            snapshotLoading ||
            !!snapshotError}
        >
          Review
        </button>
        {#if app.status?.installed}<button
            class="ghost"
            onclick={() => {
              app.screen = "overview";
              void goto(resolve("/app"));
            }}
            disabled={busy || adding || !!app.busy}
          >
            Cancel
          </button>{/if}
      </div>
      {#if error}<ErrorNote
          title="Could not prepare the review"
          text={error}
          ondismiss={() => {
            error = "";
          }}
          scroll
        />{/if}
      {#if app.claimError !== null}<UsbClaimNote scroll />{/if}
      {#if app.error}<ErrorNote
          text={app.error}
          report
          ondismiss={() => {
            app.error = null;
          }}
          scroll
        ><UsbHeld /></ErrorNote>{/if}
    </section>
  {:else}
    <section class="card options" aria-label="Review">
      {#if preview.downgrade}
        <p class="note warn" role="alert">
          Platform downgrade: {preview.downgrade.from} → {preview.downgrade.to}.
          Review the retained mods before installing.
        </p>
      {/if}
      <ModReview
        prepared={preview.prepared}
        localIds={selectedLocal}
        trustedIds={preview.trustedIds}
        currentVersion={preview.snapshot?.version ?? null}
        downgrade={!!preview.downgrade}
      />
      <InstallSpace plan={preview.prepared.plan} />
      {#if preview.localBuild && preview.bootStart}<p class="note warn">
          Start at power-on stays on, so this local build also starts at the next power-on. To have a restart bring back
          the stock goggles, turn it off in the overview first.
        </p>{/if}
      <div class="row">
        <button
          class:primary={!preview.downgrade}
          class:danger={!!preview.downgrade}
          onclick={install}
          disabled={busy || adding || !!app.busy}
        >
          {preview.downgrade ? "Downgrade permanently" : "Install"}
        </button>
        <button
          class="ghost"
          onclick={() => {
            preview = null;
          }}
          disabled={busy || !!app.busy}
        >
          Cancel
        </button>
      </div>
      {#if app.claimError !== null}<UsbClaimNote scroll />{/if}
      {#if app.error}<ErrorNote
          text={app.error}
          report
          ondismiss={() => {
            app.error = null;
          }}
          scroll
        ><UsbHeld /></ErrorNote>{/if}
    </section>
  {/if}
</div>

<style>
  .install-page,
  .section {
    display: grid;
    gap: 18px;
    min-width: 0;
  }
  .intro,
  .options {
    gap: 14px;
  }
  .section-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .options h3 + p {
    margin-top: 5px;
  }
  .heading {
    display: grid;
    gap: 6px;
  }
  .heading p {
    margin: 0;
  }
  .source-input {
    display: grid;
    gap: 6px;
    min-width: 0;
    font-weight: 620;
  }
  input[type="file"] {
    width: 100%;
    min-width: 0;
  }
</style>
