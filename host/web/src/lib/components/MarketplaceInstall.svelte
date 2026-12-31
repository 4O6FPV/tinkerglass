<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { draft } from "#web/mod-draft.svelte.ts";
  import { app, localMods, type MarketplacePreview } from "#web/app.svelte.ts";
  import type { KnownMod } from "#core/mod/proxy.ts";
  import { installedFrom, type InstalledMods } from "#core/mod/installed.ts";
  import { isTrusted, summaryTrust } from "#core/mod/trust.ts";
  import { targetPlatform } from "#core/contract.ts";
  import { platformDowngradeFor } from "#core/plan.ts";
  import { backendOf } from "#core/backend.ts";
  import { storageEstimate } from "#core/sysinfo.ts";
  import { pendingChanges, pendingWarnings, sameSelection, unshown, type Finding, type PendingInput, type Shortage } from "#web/pending.ts";
  import {
    availableUpdates,
    DEFAULT_MODS,
    builtInMods,
    coreModules,
    isLegacyMod,
    localCheckoutSha256,
    marketplaceSelection,
    modSelectionKey,
    modVariantKey,
  } from "#web/mod-catalog.ts";
  import { fittingUpdates, resolveNeeds, updateReason, type Fix, type NeedsInput } from "#web/requirements.ts";
  import { currentHolds, holdsAfter, readHolds, withoutHold, writeHolds, type StoredHolds } from "#web/version-holds.ts";
  import { readZips, withoutModOrZips, type ZipMod } from "#web/without.ts";
  import type { NamedMod } from "#web/mod-review.ts";
  import AddRepository from "./AddRepository.svelte";
  import ModCatalog from "./ModCatalog.svelte";
  import ErrorNote from "./ErrorNote.svelte";
  import ModSkeletons from "./ModSkeletons.svelte";
  import PendingChanges from "./PendingChanges.svelte";

  let fileInput = $state<HTMLInputElement>();
  let busy = $state(false);
  let adding = $state(false);
  let error = $state("");
  let catalogRevision = $state(0);
  /** the checked plan, while the panel asks about it; `found`: what it has that the panel had not shown */
  let preview = $state<MarketplacePreview | null>(null);
  let found = $state<Finding[]>([]);
  let listed = $state.raw<KnownMod[]>([]);
  let storedHolds = $state.raw<StoredHolds>({});
  let left = false;
  let arrived = $state(false);
  /** the catalogue has said what is on offer: before that the number of changes is not known */
  let offersRead = $state(false);
  let snapshot = $state<InstalledMods | null>(null);
  let snapshotLoading = $state(true);
  let snapshotError = $state("");
  const installed = $derived(snapshot?.mods ?? []);
  const holds = $derived(currentHolds(storedHolds, installed));
  const locals = $derived(
    localMods.map(({ id, directory }) => ({
      id,
      directory,
      manifest: app.localBundle?.meta.mods.find((mod) => mod.manifest.id === id)
        ?.manifest,
      sha256: localCheckoutSha256(app.localBundle, id, app.fw?.platform),
    })),
  );
  // a local build brings the tinkerglass of its own bundle, as previewMarketplace does
  const offered = $derived((draft.selectedLocal.length ? app.localBundle : null) ?? app.bundle);
  const core = $derived(offered && coreModules(offered, app.fw?.platform ?? targetPlatform(), app.fw?.version ?? ""));
  const builtIn = $derived(builtInMods(core));
  const needsInput = $derived<NeedsInput>({
    installed, selectedMods: draft.selectedMods, selectedLocal: draft.selectedLocal, locals, remove: draft.remove,
    files: draft.files, choices: draft.choices, core,
  });
  /** the selection as it is applied: with what the chosen mods need */
  const needs = $derived(resolveNeeds(needsInput));
  const updateReasons = $derived(new Map(installed.flatMap((own) => {
    const updates = availableUpdates(own, draft.choices);
    if (updates.length !== 1 || builtIn.has(own.id) || draft.remove.includes(own.id) || [...draft.selectedLocal, ...draft.selectedMods.map(({ id }) => id)].includes(own.id)) return [];
    const reason = updateReason(updates[0], needsInput);
    return reason ? [[own.id, reason] as const] : [];
  })));
  const selected = $derived(needs.selectedMods.map(modSelectionKey));
  const selectedVariants = $derived(
    Object.fromEntries(
      needs.selectedMods.map((mod) => [modSelectionKey(mod), modVariantKey(mod)]),
    ),
  );
  const sources = $derived([
    ...new Set(draft.selectedMods.map((mod) => mod.source.url)),
  ]);
  const input = $derived<PendingInput>({
    installed, selectedMods: needs.selectedMods, selectedLocal: draft.selectedLocal, locals, remove: needs.remove, files: draft.files, addedFor: needs.addedFor,
    builtIn,
    platform: offered && {
      installed: snapshot?.version ?? null,
      offered: offered.meta.version,
      downgrade: !!snapshot && !!platformDowngradeFor({ version: snapshot.version, mods: app.status?.mods }, offered),
    },
  });
  const pending = $derived(snapshotLoading || snapshotError ? [] : pendingChanges(input));
  // which mod a ZIP file replaces shows only in the check
  const kept = $derived(draft.files.length ? [] : installed.filter(({ id }) => !pending.some((line) => line.kind === "mod" && line.id === id))
    .map((own) => ({ id: own.id, name: own.release?.manifest.name ?? own.local?.meta.manifest.name ?? own.id })));
  const download = $derived.by(() => {
    const mods = needs.selectedMods.filter(({ id }) => pending.some((line) => line.id === id && line.source?.kind === "release"));
    // a listing without sizes, and a local build, which is not downloaded from there
    return mods.some(({ size }) => size === undefined) ? null : mods.reduce((sum, { size }) => sum + (size ?? 0), 0);
  });
  const warnings = $derived(pendingWarnings(input, listed));
  const avoided = $derived(draft.avoided && { ...draft.avoided, on: needs.selectedMods.some(({ id }) => id === draft.avoided!.id) ||
    draft.selectedLocal.includes(draft.avoided.id) || installed.some(({ id }) => id === draft.avoided!.id && !needs.remove.includes(id)) });
  const canReset = $derived(
    draft.avoided !== null || draft.remove.length > 0 || draft.selectedLocal.length > 0 || draft.files.length > 0 || !sameSelection(draft.selectedMods, draft.preselected),
  );
  $effect(() => { if (offersRead && !snapshotLoading && !snapshotError) draft.count = pending.length; });
  async function loadInstalled() {
    snapshotLoading = true;
    snapshotError = "";
    try {
      const read = await app.installedSnapshot();
      if (left) return;
      draft.startFrom(read);
      // the setting may have been turned off since: what it hides cannot stay chosen
      if (!app.allowUntrusted) {
        draft.files = [];
        const shown = (mod: KnownMod) => isTrusted(summaryTrust(mod.attestations ?? [], mod.source, mod.tag)) ||
          installedFrom(read?.mods, mod.source.url, mod.id);
        draft.selectedMods = draft.selectedMods.filter(shown);
        draft.preselected = draft.preselected.filter(shown);
      }
      const { without } = draft, zips = without ? await readChosenZips() : [];
      if (left) return;
      snapshot = read;
      storedHolds = readHolds();
      // a plan is only valid for the installed mods it was prepared for
      preview = null;
      // before the list is there: it must not select the mod, or an update that needs it, first
      if (without && draft.without === without) leaveOut(without, zips);
    } catch (e) {
      snapshotError = e instanceof Error ? e.message : String(e);
    } finally {
      snapshotLoading = false;
    }
  }
  /** The user may choose other files while these are read. */
  async function readChosenZips(): Promise<ZipMod[]> {
    let files: File[], zips: ZipMod[];
    do { files = draft.files; zips = await readZips(files); } while (!left && files !== draft.files);
    return zips;
  }
  function leaveOut(mod: NamedMod, zips: ZipMod[]) {
    const { off, kept, files, ...selection } = withoutModOrZips(mod.id, needsInput, zips);
    Object.assign(draft, selection);
    if (files.length < draft.files.length) {
      if (fileInput) fileInput.value = "";
      draft.files = files;
    }
    draft.avoided = { ...mod, off, kept };
    draft.without = null;
    preview = null;
    arrived = true;
  }
  async function leaveOutNow(mod: NamedMod) {
    app.error = app.failed = null;
    // when the user leaves meanwhile, the page does it once it is open again
    draft.without = mod;
    const zips = await readChosenZips();
    if (!left && draft.without === mod) leaveOut(mod, zips);
  }
  function setHolds(next: StoredHolds) {
    storedHolds = next;
    writeHolds(next);
  }
  // a rebuild while the page is open shows when the user comes back to it
  const loadLocalMods = (ifChanged = false) => {
    if (localMods.length) void app.loadLiveBundle(ifChanged).catch(() => {});
  };
  onMount(() => {
    void loadInstalled();
    loadLocalMods();
  });
  // the browser's file field starts out empty: it names the files that are still chosen
  $effect(() => {
    const files = draft.files;
    if (!fileInput) return;
    if (!files.length) { fileInput.value = ""; return; }
    if (fileInput.files?.length) return;
    const list = new DataTransfer();
    for (const file of files) list.items.add(file);
    fileInput.files = list.files;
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
      draft.selectedMods,
      draft.remove,
    );
    draft.selectedMods = next.requests;
    draft.remove = next.removed;
    draft.selectedLocal = draft.selectedLocal.filter((id) => id !== mod.id);
    preview = null;
  }
  const isChosen = (id: string) => (draft.avoided && [draft.avoided, ...draft.avoided.off].some((mod) => mod.id === id)) || draft.remove.includes(id) || draft.selectedLocal.includes(id) || draft.selectedMods.some((item) => item.id === id);
  // a release that needs the mod that was switched off would bring it back
  const brings = (mod: KnownMod) => !!avoided && !avoided.on && resolveNeeds({ ...needsInput,
    selectedMods: [...draft.selectedMods, mod] }).neededBy(avoided.id).includes(mod.id);
  /** What Reset goes back to must be free of problems, and so must the selection as the user left it meanwhile. */
  function preselectUpdates(updates: KnownMod[]) {
    const fitting = fittingUpdates(updates, { ...needsInput, selectedMods: draft.preselected, selectedLocal: [], remove: [], files: [] });
    const now = fittingUpdates(fitting.filter((mod) => !isChosen(mod.id) && !brings(mod)), needsInput);
    for (const mod of fitting) {
      if (now.includes(mod)) preselect(mod);
      else draft.preselected = [...draft.preselected.filter((item) => item.id !== mod.id), mod];
    }
  }
  function preselect(mod: KnownMod) {
    draft.preselected = [...draft.preselected.filter((item) => item.id !== mod.id), mod];
    // found by a later read of the list: what the user chose for this mod meanwhile stays
    if (!isChosen(mod.id) && !brings(mod)) toggleMod(mod, false);
  }
  function reset() {
    draft.selectedMods = draft.preselected;
    draft.selectedLocal = [];
    draft.remove = [];
    draft.files = [];
    draft.avoided = null;
    draft.without = null;
    if (fileInput) fileInput.value = "";
    error = "";
    preview = null;
  }
  function toggleLocal(id: string) {
    const wasSelected = draft.selectedLocal.includes(id);
    draft.selectedLocal = wasSelected
      ? draft.selectedLocal.filter((item) => item !== id)
      : [...draft.selectedLocal, id];
    draft.selectedMods = draft.selectedMods.filter((item) => item.id !== id);
    draft.remove =
      wasSelected && installed.some((item) => item.id === id)
        ? [...new Set([...draft.remove, id])]
        : draft.remove.filter((item) => item !== id);
    preview = null;
  }
  function addMods(mods: KnownMod[]) {
    for (const mod of mods) {
      draft.selectedMods = [
        ...draft.selectedMods.filter((item) => item.id !== mod.id),
        mod,
      ];
      draft.selectedLocal = draft.selectedLocal.filter((id) => id !== mod.id);
      draft.remove = draft.remove.filter((id) => id !== mod.id);
      draft.selectedLocal = draft.selectedLocal.filter((id) => id !== mod.id);
    }
    preview = null;
    catalogRevision++;
  }
  function removeSource(url: string) {
    draft.selectedMods = draft.selectedMods.filter((mod) => mod.source.url !== url);
    preview = null;
  }
  function keepVersion(id: string) {
    draft.selectedMods = draft.selectedMods.filter((mod) => mod.id !== id);
    draft.selectedLocal = draft.selectedLocal.filter((item) => item !== id);
    draft.remove = draft.remove.filter((item) => item !== id);
    preview = null;
  }
  function applyFix(fix: Fix) {
    if ("keep" in fix) return keepVersion(fix.keep);
    draft.selectedMods = draft.selectedMods.filter((mod) => !fix.off.includes(mod.id));
    draft.selectedLocal = draft.selectedLocal.filter((id) => !fix.off.includes(id));
    draft.remove = [...new Set([...draft.remove, ...fix.off.filter((id) => installed.some((mod) => mod.id === id))])];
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
    const shown = { lines: pending, warnings, selectedLocal: draft.selectedLocal };
    const requested = needs, chosenFiles = draft.files, installed = snapshot, local = draft.selectedLocal;
    try {
      const ready = await app.previewMarketplace([...requested.selectedMods], [...requested.remove], chosenFiles, installed, local);
      const short = await shortages(ready);
      // leaving the page takes the click back
      if (left) return;
      // a selection that changed while it ran makes this review stale
      if (!sameSelection(requested.selectedMods, needs.selectedMods) || requested.remove.join() !== needs.remove.join() || chosenFiles !== draft.files || installed !== snapshot || local !== draft.selectedLocal) return;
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
    const requested = needs.selectedMods, offers = draft.choices;
    // whatever happened, a plan is prepared again for the goggles as they are now
    void app.install(selected, {
      marketplace: checked,
      downgrade: !!checked.downgrade,
    }).then((ended) => {
      // it also ends without a throw when it was rolled back (app.error says so) or the firmware question was declined
      if (ended && !app.error) setHolds(holdsAfter(readHolds(), requested, offers, app.status?.mods ?? []));
    }).finally(() => {
      preview = null;
    });
  }
</script>

<svelte:window onfocus={() => loadLocalMods(true)} />

<div class="install-page">
  <header class="intro">
    <h2>{app.status?.installed ? "Mods" : "Choose your first mods"}</h2>
    <p class="muted">Switch on the mods you want on your goggles, then apply everything at once.{installed.length ? " Updates are included." : ""}</p>
    {#if app.allowUntrusted}<p class="note warn">
      Mods run with device privileges. Check each repository or ZIP before
      installing. Settings and data are kept.
    </p>{/if}
  </header>

  <div class="main">

      <div class="section">
        {#if installed.some((mod) => mod.incompatible)}
          <p class="note warn">
            {installed.filter((mod) => mod.incompatible).map((mod) => `${mod.id} ${mod.version}`).join(", ")}
            {installed.filter((mod) => mod.incompatible).length === 1 ? "was" : "were"} built for another tinkerglass version
            and cannot stay installed. Each one is replaced by its current marketplace release; one without a release is
            removed.
          </p>
        {/if}
        {#if installed.some(isLegacyMod)}
          <p class="note info">
            Some installed mods predate the marketplace. Each one is replaced by
            the release of the same mod; switch a mod off to remove it instead.
          </p>
        {/if}
        {#if localMods.length && app.live.error}<ErrorNote
            title="Could not load the local mods"
            text={app.live.error}
            onretry={() => loadLocalMods()}
          />{/if}
        {#if snapshotLoading}<ModSkeletons text="Loading installed mods…" />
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
            onpreselectUpdates={preselectUpdates}
            onchoices={(mods) => {
              draft.choices = mods;
              offersRead = true;
            }}
            seen={draft.seen}
            {holds}
            onupdate={(mod) => setHolds(withoutHold(readHolds(), mod, installed))}
            onkeep={keepVersion}
            onopen={(id) => void goto(`${resolve("/app")}#mod-${id}`)}
            {selectedVariants}
            disabled={busy || adding}
            {selected}
            {installed}
            {locals}
            selectedLocal={draft.selectedLocal}
            onselectLocal={toggleLocal}
            removed={[...needs.remove]}
            onselectInstalled={(id, isSelected) => {
              draft.remove = isSelected
                ? [...new Set([...draft.remove, id])]
                : draft.remove.filter((item) => item !== id);
              draft.selectedMods = draft.selectedMods.filter((item) => item.id !== id);
              draft.selectedLocal = draft.selectedLocal.filter((item) => item !== id);
              preview = null;
            }}
            lines={pending}
            lockedBy={needs.lockedBy}
            {updateReasons}
            revision={catalogRevision}
          />
        {/if}
      </div>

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
                draft.files = Array.from(e.currentTarget.files ?? []);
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
    problems={needs.problems}
    blocked={needs.blocked}
    onfix={applyFix}
    {warnings}
    {preview}
    {found}
    checking={busy}
    localIds={draft.selectedLocal}
    {canReset}
    locked={busy || adding || !!app.busy}
    unready={snapshotLoading || !!snapshotError}
    {error}
    {avoided}
    {arrived}
    onwithout={leaveOutNow}
    ondismiss={() => {
      error = "";
    }}
    onapply={apply}
    onreset={reset}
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
