<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { app, localMods, type MarketplacePreview } from "#web/app.svelte.ts";
  import type { KnownMod } from "#core/mod/proxy.ts";
  import type { InstalledMods } from "#core/mod/installed.ts";
  import { platformDowngradeFor } from "#core/plan.ts";
  import { backendOf } from "#core/backend.ts";
  import { storageEstimate } from "#core/sysinfo.ts";
  import { pendingChanges, pendingWarnings, sameSelection, unshown, type Finding, type PendingInput, type Shortage } from "#web/pending.ts";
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
  import PendingChanges from "./PendingChanges.svelte";

  let selectedMods = $state<KnownMod[]>([]);
  let selectedLocal = $state<string[]>([]);
  /** what the catalogue selected by itself: Reset goes back to it */
  let preselected = $state<KnownMod[]>([]);
  let files = $state<File[]>([]);
  let fileInput = $state<HTMLInputElement>();
  let remove = $state<string[]>([]);
  let busy = $state(false);
  let adding = $state(false);
  let error = $state("");
  let catalogRevision = $state(0);
  /** the checked plan, while the panel asks about it; `found`: what it has that the panel had not shown */
  let preview = $state<MarketplacePreview | null>(null);
  let found = $state<Finding[]>([]);
  let listed = $state.raw<KnownMod[]>([]);
  let left = false;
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
  // a local build brings the tinkerglass of its own bundle, as previewMarketplace does
  const offered = $derived((selectedLocal.length ? app.localBundle : null) ?? app.bundle);
  const input = $derived<PendingInput>({
    installed, selectedMods, selectedLocal, locals, remove, files,
    platform: offered && {
      installed: snapshot?.version ?? null,
      offered: offered.meta.version,
      downgrade: !!snapshot && !!platformDowngradeFor({ version: snapshot.version, mods: app.status?.mods }, offered),
    },
  });
  const pending = $derived(snapshotLoading || snapshotError ? [] : pendingChanges(input));
  // which mod a ZIP file replaces shows only in the check
  const kept = $derived(files.length ? [] : installed.filter(({ id }) => !pending.some((line) => line.kind === "mod" && line.id === id))
    .map((own) => ({ id: own.id, name: own.release?.manifest.name ?? own.local?.meta.manifest.name ?? own.id })));
  const download = $derived.by(() => {
    const mods = selectedMods.filter(({ id }) => pending.some((line) => line.id === id && line.source?.kind === "release"));
    // a listing without sizes, and a local build, which is not downloaded from there
    return mods.some(({ size }) => size === undefined) ? null : mods.reduce((sum, { size }) => sum + (size ?? 0), 0);
  });
  const warnings = $derived(pendingWarnings(input, listed));
  const canReset = $derived(
    remove.length > 0 || selectedLocal.length > 0 || files.length > 0 || !sameSelection(selectedMods, preselected),
  );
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
    left = true;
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
  function preselect(mod: KnownMod) {
    preselected = [...preselected.filter((item) => item.id !== mod.id), mod];
    toggleMod(mod, false);
  }
  function reset() {
    selectedMods = preselected;
    selectedLocal = [];
    remove = [];
    files = [];
    if (fileInput) fileInput.value = "";
    error = "";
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
  /** Where the files to install are larger than the free space; nothing when it cannot be read (`tgd` refuses then). */
  async function shortages({ prepared }: MarketplacePreview): Promise<Shortage[]> {
    try {
      if (!app.fw || !app.g) return [];
      const [bytes, { disks }] = await Promise.all([backendOf(app.fw).installBytes(prepared.plan, app.fw), app.g.systemInfo()]);
      return storageEstimate(bytes, disks).flatMap(({ mount, sizeKb, freeKb }) =>
        freeKb !== undefined && sizeKb > freeKb ? [{ mount, sizeKb, freeKb }] : []);
    } catch { return []; }
  }
  /** The full check, then the install; stops in between when the check found what the panel had not shown. */
  async function apply() {
    if (busy) return;
    busy = true;
    error = "";
    preview = null;
    // what the user agreed to: later changes of the panel do not count
    const shown = { lines: pending, warnings, selectedLocal };
    const requested = selectedMods, removals = remove, chosenFiles = files, installed = snapshot, local = selectedLocal;
    try {
      const ready = await app.previewMarketplace(requested, removals, chosenFiles, installed, local);
      const short = await shortages(ready);
      // leaving the page takes the click back
      if (left) return;
      // a selection that changed while it ran makes this review stale
      if (requested !== selectedMods || removals !== remove || chosenFiles !== files || installed !== snapshot || local !== selectedLocal) return;
      found = unshown(shown, ready, short);
      if (found.length || app.busy) preview = ready;
      else install(ready);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
      catalogRevision++;
    }
  }
  function install(checked: MarketplacePreview) {
    const selected = checked.prepared.plan.mods
      .filter((mod) => !mod.manifest.id.startsWith("core."))
      .map((mod) => mod.manifest.id);
    // whatever happened, a plan is prepared again for the goggles as they are now
    void app.install(selected, {
      marketplace: checked,
      downgrade: !!checked.downgrade,
    }).finally(() => {
      preview = null;
    });
  }
</script>

<svelte:window onfocus={() => loadLocalMods(true)} />

<div class="install-page">
  <header class="intro">
    <h2>{app.status?.installed ? "Mods" : "Choose your first mods"}</h2>
    <p class="muted">Check mods to install or keep them, uncheck installed mods to remove them, then apply the changes.</p>
    {#if app.allowUntrusted}<p class="note warn">
      Mods run with device privileges. Check each repository or ZIP before
      installing. Settings and data are kept.
    </p>{/if}
  </header>

  <div class="main">
    {#if !app.status?.installed}<ExperimentalWarning />{/if}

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
            onlist={(mods) => {
              listed = mods;
            }}
            recommended={app.status?.installed ? [] : DEFAULT_MODS}
            onselect={toggleMod}
            onpreselect={preselect}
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
              bind:this={fileInput}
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

  </div>

  <PendingChanges
    lines={pending}
    {kept}
    {download}
    {warnings}
    {preview}
    {found}
    checking={busy}
    localIds={selectedLocal}
    {canReset}
    locked={busy || adding || !!app.busy}
    unready={snapshotLoading || !!snapshotError}
    {error}
    ondismiss={() => {
      error = "";
    }}
    onapply={apply}
    onreset={reset}
    oncancel={app.status?.installed
      ? () => {
          app.screen = "overview";
          void goto(resolve("/app"));
        }
      : undefined}
    onconfirm={() => {
      if (preview) install(preview);
    }}
    onback={() => {
      preview = null;
    }}
  />
</div>

<style>
  .install-page,
  .main,
  .section {
    display: grid;
    gap: 18px;
    min-width: 0;
  }
  @media (min-width: 900px) {
    .install-page {
      grid-template-columns: minmax(0, 1fr) 330px;
      column-gap: 24px;
      align-items: start;
    }
    .intro {
      grid-column: 1 / -1;
    }
  }
  .options {
    gap: 14px;
  }
  .intro {
    display: grid;
    gap: 6px;
  }
  .intro h2 {
    font-size: 28px;
    font-weight: 740;
    letter-spacing: -0.02em;
  }
  .intro .note {
    margin-top: 12px;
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
