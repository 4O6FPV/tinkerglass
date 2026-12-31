<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { resolve } from "$app/paths";
  import { app } from "#web/app.svelte.ts";
  import { PREVIEW_PR } from "#web/site.ts";
  import { device, KNOWN_PLATFORMS, platformName, targetPlatform } from "#core/contract.ts";
  import type { Manifest, ModMaturity } from "#core/mod/manifest.ts";
  import { installedFrom, type InstalledMod } from "#core/mod/installed.ts";
  import {
    listKnownMods,
    proxiedImageUrls,
    type CatalogMod,
    type KnownMod,
  } from "#web/mod-proxy.ts";
  import { modSource } from "#core/mod/source.ts";
  import {
    availableUpdates,
    builtInMods,
    catalogChoices,
    catalogReleases,
    compatibleManifest,
    filterMods,
    INSTALLED_LOCAL_VERSION,
    fitsPlatforms,
    hasLocalUpdate,
    isInstalledRelease,
    isSameLocalBuild,
    localChange,
    localChangeText,
    onPlatforms,
    platformOptions,
    releaseForPlatform,
    releasePlatforms,
    type LocalChange,
    needsReplacement,
    isUntrustedItem,
    listedManifest,
    mergeRepositories,
    modSelectionKey,
    modVariantKey,
    replacedOwner,
    repositoryOptions,
    sourceLabel,
    versionOptions,
    LOCAL_VERSION,
    type ListedMod,
    type LocalCheckout,
  } from "#web/mod-catalog.ts";
  import AvailableMod from "./AvailableMod.svelte";
  import { TRUST_POLICY, type TrustRole } from "#core/mod/trust.ts";
  import ErrorNote from "./ErrorNote.svelte";
  import MultiSelect from "./MultiSelect.svelte";
  import Icon from "./Icon.svelte";
  import ModDetailDialog from "./ModDetailDialog.svelte";
  import type { ModDetailsTarget } from "#web/mod-details.ts";

  let {
    onselect,
    onversion,
    onkeep,
    selectedVariants = {},
    disabled = false,
    selected = [],
    revision = 0,
    locals = [],
    selectedLocal = [],
    onselectLocal,
    browseAllWhenDisconnected = false,
    installed = [],
    removed = [],
    onselectInstalled,
    recommended = [],
  }: {
    onselect?: (mod: KnownMod, selected: boolean) => void;
    onversion?: (mod: KnownMod) => void;
    onkeep?: (id: string) => void;
    selectedVariants?: Record<string, string>;
    disabled?: boolean;
    selected?: string[];
    revision?: number;
    locals?: LocalCheckout[];
    selectedLocal?: string[];
    onselectLocal?: (id: string) => void;
    browseAllWhenDisconnected?: boolean;
    installed?: InstalledMod[];
    removed?: string[];
    onselectInstalled?: (id: string, selected: boolean) => void;
    recommended?: string[];
  } = $props();
  let mods = $state<CatalogMod[]>([]);
  const firmwareVersion = $derived(app.fw?.version ?? "");
  const platform = $derived(app.fw?.platform ?? targetPlatform());
  // the /mods page without goggles lists every platform's releases: platform and version are chosen apart
  const offline = $derived(browseAllWhenDisconnected && !firmwareVersion);
  let chosenPlatforms = $state<Record<string, string>>({});
  const sdk = $derived(app.bundle?.meta.sdk ?? device.sdk);
  const builtIn = $derived(new Set(builtInMods(app.bundle, platform, firmwareVersion)));
  let variants = $state<Record<string, string>>({});
  // the repository a card shows for a mod ID that more than one repository lists
  let repositories = $state<Record<string, string>>({});
  let loading = $state(true);
  // the list stays as it is while a reload runs, and stays hidden until the first load is done
  let loaded = $state(false);
  let error = $state("");
  let query = $state("");
  // each filter is the set of checked values; none checked means no restriction
  let origin = $state<("local" | "remote" | "installed" | "updates")[]>([]);
  let status = $state<ModMaturity[]>([]);
  let trust = $state<TrustRole[]>([]);
  let platformFilter = $state<string[]>([]);
  let sort = $state<"name" | "stars" | "downloads" | "attestations" | "author">(
    "stars",
  );
  let loadRevision = 0;
  /** the mod whose details show in a dialog over the catalogue */
  let details = $state<ModDetailsTarget | null>(null);
  const permitted = $derived(
    mods.filter((mod) => app.allowUntrusted || mod.trusted || installedFrom(installed, mod.source.url, mod.id)),
  );
  const choices = $derived(
    catalogChoices(
      mods,
      installed,
      app.allowUntrusted,
      platform,
      firmwareVersion,
      browseAllWhenDisconnected,
      sdk,
      app.devMode || PREVIEW_PR !== undefined,
    ),
  );
  // the platform filter narrows each card's releases, not just the cards
  const wantedPlatforms = $derived(offline ? platformFilter : []);
  const listed = $derived(onPlatforms(choices, wantedPlatforms));
  const choicesByMod = $derived.by(() => {
    const map = new Map<string, CatalogMod[]>();
    for (const choice of listed) {
      const key = modSelectionKey(choice);
      const list = map.get(key);
      if (list) list.push(choice);
      else map.set(key, [choice]);
    }
    return map;
  });
  const installedBySourceKey = $derived.by(() => {
    const map = new Map<string, InstalledMod>();
    for (const mod of installed) {
      if (mod.release) map.set(`${mod.release.identity.source}\0${mod.id}`, mod);
    }
    return map;
  });
  const installedReleaseKeys = $derived(
    new Set(
      installed.flatMap((mod) =>
        mod.release
          ? [`${mod.release.identity.source}\0${mod.id}\0${modVariantKey(mod.release.identity)}`]
          : [],
      ),
    ),
  );
  const installedVariants = $derived(
    Object.fromEntries(
      choices
        .filter((mod) => isInstalledRelease(mod, installed))
        .map((mod) => [modSelectionKey(mod), modVariantKey(mod)]),
    ),
  );
  function versionsFor(mod: KnownMod) {
    return choicesByMod.get(modSelectionKey(mod)) ?? [];
  }
  function installedLocalOf(id: string): InstalledMod | undefined {
    return installed.find((mod) => mod.id === id && !!mod.local);
  }
  function localChosen(id: string): boolean {
    return selectedLocal.includes(id);
  }
  function installedLocalKept(id: string): boolean {
    return (
      !!installedLocalOf(id) &&
      !removed.includes(id) &&
      !selectedLocal.includes(id) &&
      !selected.some((key) => key.endsWith(`\0${id}`))
    );
  }
  function installedImages({ id, release }: InstalledMod): string[] {
    if (!release) return [];
    const { source, tag, sha256 } = release.identity;
    return proxiedImageUrls(modSource(source), tag, id, sha256, release.manifest.images, 640);
  }
  // a local build counts as chosen when picked, or when it is installed and nothing else replaces it
  function localActive(id: string): boolean {
    return localChosen(id) || installedLocalKept(id);
  }
  type Shown = { build: "release" | "checkout" | "installed"; manifest?: Manifest };
  /** The build a card shows: the one its version dropdown names. Its text and links, the search and the sorting
   *  all describe this one. */
  function shownBuild(item: ListedMod): Shown {
    const id = item.mod.id;
    if (item.kind === "installed") return { build: "installed", manifest: listedManifest(item) };
    const checkout = item.kind === "local" ? item.mod : item.local;
    if (!checkout || (item.kind === "remote" && !localActive(id)))
      return { build: "release", manifest: item.mod.manifest };
    const own = installedLocalOf(id);
    return own?.local && !localChosen(id) && localChange(own, checkout)
      ? { build: "installed", manifest: own.local.meta.manifest }
      : { build: "checkout", manifest: checkout.manifest };
  }
  /** Where the details of the build a card shows are: in the dialog, and as a page of their own. */
  function detailsOf(item: ListedMod, build: Shown["build"]): { target: ModDetailsTarget; href: string } {
    const id = item.mod.id;
    const directory = item.kind === "local" ? item.mod.directory : item.kind === "remote" ? item.local?.directory : undefined;
    if (build === "checkout" && directory !== undefined)
      return {
        target: { kind: "local", directory },
        href: resolve("/mod/local/[[dir]]", directory ? { dir: encodeURIComponent(directory) } : {}),
      };
    if (build === "release" && item.kind === "remote") {
      const { source, tag, sha256 } = item.mod;
      const page = resolve("/mod/[host]/[owner]/[repo]/[tag]", {
        host: new URL(source.url).hostname, owner: source.owner, repo: source.repo, tag,
      });
      return {
        target: { kind: "remote", source: source.url, tag, id, sha256 },
        href: `${page}?mod=${encodeURIComponent(id)}&sha256=${sha256}`,
      };
    }
    return { target: { kind: "installed", id }, href: resolve("/mod/installed/[id]", { id }) };
  }
  function toggleLocalItem(id: string) {
    if (!selectedLocal.includes(id) && localActive(id))
      onselectInstalled?.(id, true);
    else onselectLocal?.(id);
  }
  function chooseVersion(mod: KnownMod) {
    variants = { ...variants, [modSelectionKey(mod)]: modVariantKey(mod) };
    if (localActive(mod.id)) onselect?.(mod, false);
    else onversion?.(mod);
  }
  // installed before the marketplace or built for another tinkerglass version (both without a release): replaced by a
  // marketplace release, or removed
  const legacyIds = $derived(
    new Set(installed.filter(needsReplacement).map((mod) => mod.id)),
  );
  const localMods = $derived(
    locals.filter(
      (mod) =>
        !!mod.manifest &&
        compatibleManifest(
          mod.manifest,
          platform,
          firmwareVersion,
          browseAllWhenDisconnected,
          sdk,
        ),
    ),
  );
  // one release per repository and mod ID
  const releases = $derived(
    loaded && !error
      ? catalogReleases(listed, {
          ...variants,
          ...installedVariants,
          ...selectedVariants,
        })
      : [],
  );
  const releaseItems = $derived(
    releases.map(
      (mod): ListedMod => ({
        kind: "remote",
        mod,
        local: localMods.find((item) => item.id === mod.id),
      }),
    ),
  );
  // a card shows the repository that is selected, else the installed one while it stays installed, its release is one
  // of the choices and no local checkout is active (cancelling a replacement returns to it), else the one picked in
  // its dropdown
  function shownRepository(id: string): string | undefined {
    const key = selected.find((value) => value.split("\0")[1] === id);
    if (key) return key.split("\0")[0];
    const own = installed.find((mod) => mod.id === id);
    const source = own?.release?.identity.source ?? own?.incompatible?.source;
    if (source && !removed.includes(id) && !localActive(id) && `${source}\0${id}` in installedVariants) return source;
    return repositories[id] || source;
  }
  const available = $derived.by<ListedMod[]>(() => {
    if (!loaded) return [];
    const remote = mergeRepositories(releases, shownRepository);
    return [
      // a local checkout of a listed mod is one more version in that mod's dropdown
      ...localMods
        .filter((mod) => !remote.some((item) => item.id === mod.id))
        .map((mod): ListedMod => ({ kind: "local", mod })),
      ...(onselectInstalled
        ? installed
            .filter((mod) =>
              needsReplacement(mod)
                ? !remote.some((item) => item.id === mod.id) &&
                  !localMods.some((item) => item.id === mod.id)
                : !(mod.local && localMods.some((item) => item.id === mod.id)) &&
                  !permitted.some(
                    (item) =>
                      item.id === mod.id &&
                      item.source.url === mod.release?.identity.source &&
                      item.tag === mod.release.identity.tag &&
                      item.sha256 === mod.release.identity.sha256,
                  ),
            )
            .map((mod): ListedMod => ({ kind: "installed", mod }))
        : []),
      ...remote.map(
        (mod): ListedMod => ({
          kind: "remote",
          mod,
          local: localMods.find((item) => item.id === mod.id),
        }),
      ),
    ];
  });
  const previousOf = (mod: KnownMod) => installedBySourceKey.get(modSelectionKey(mod));
  const updatesOf = (mod: KnownMod) => {
    if (builtIn.has(mod.id)) return [];
    const previous = previousOf(mod);
    return previous ? availableUpdates(previous, versionsFor(mod)) : [];
  };
  type PendingUpdate = { kind: "remote"; mod: KnownMod } | { kind: "local"; id: string };
  // a local build that differs from the installed local build of the same mod, not chosen yet
  const pendingLocal = (id: string, local: LocalCheckout) =>
    !!onselectLocal &&
    !removed.includes(id) &&
    !localChosen(id) &&
    !selected.some((key) => key.endsWith(`\0${id}`)) &&
    hasLocalUpdate(installedLocalOf(id), local);
  // updates not chosen yet: one release or local build each, only where the update is unambiguous
  const pendingUpdates = $derived<PendingUpdate[]>([
    ...localMods
      .filter((mod) => pendingLocal(mod.id, mod))
      .map((mod): PendingUpdate => ({ kind: "local", id: mod.id })),
    ...releases.flatMap((mod): PendingUpdate[] => {
      if (localMods.some((local) => local.id === mod.id && pendingLocal(mod.id, local))) return [];
      const updates = onversion ? updatesOf(mod) : [];
      return updates.length === 1 &&
        selectedVariants[modSelectionKey(mod)] !== modVariantKey(updates[0])
        ? [{ kind: "remote", mod: updates[0] }]
        : [];
    }),
  ]);
  function matchesState(
    item: ListedMod,
    state: "installed" | "updates",
  ): boolean {
    if (state === "installed")
      return (
        item.kind === "installed" ||
        (item.kind === "remote" &&
          installed.some((mod) => mod.id === item.mod.id && (!!mod.release || (!!item.local && !!mod.local)))) ||
        (item.kind === "remote" && legacyIds.has(item.mod.id)) ||
        (item.kind === "local" &&
          installed.some((mod) => mod.id === item.mod.id))
      );
    if (item.kind === "local")
      return hasLocalUpdate(installedLocalOf(item.mod.id), item.mod);
    if (item.kind === "remote" && item.local && hasLocalUpdate(installedLocalOf(item.mod.id), item.local))
      return true;
    return (
      item.kind === "remote" &&
      releases.some(
        (mod) => mod.id === item.mod.id && updatesOf(mod).length > 0,
      )
    );
  }
  const stateFiltered = $derived.by(() => {
    if (!origin.length) return available;
    const sources = origin.filter((value) => value === "local" || value === "remote");
    const bySource = sources.length
      ? new Set(filterMods(available, "", sources, "all", "name"))
      : new Set<ListedMod>();
    const states = origin.filter(
      (value) => value === "installed" || value === "updates",
    );
    return available.filter(
      (item) =>
        bySource.has(item) || states.some((state) => matchesState(item, state)),
    );
  });
  // a card switched to its local checkout installs the user's own build, not the untrusted release
  const shownUntrusted = (item: ListedMod) =>
    isUntrustedItem(item) && !(item.kind === "remote" && item.local && localActive(item.mod.id));
  const visible = $derived(
    filterMods(stateFiltered, query, "all", status, sort, "all", trust, shownUntrusted, (item) => shownBuild(item).manifest)
      .filter((item) => fitsPlatforms(shownBuild(item).manifest, wantedPlatforms)),
  );
  const trustedVisible = $derived(visible.filter((item) => !shownUntrusted(item)));
  const untrustedVisible = $derived(visible.filter(shownUntrusted));
  const itemKey = (item: ListedMod) =>
    item.kind === "local"
      ? `local:${item.mod.id}`
      : item.kind === "installed"
        ? `installed:${item.mod.id}`
        : `remote:${item.mod.id}`;
  // switching to a local checkout or another repository can move a card between the lists, which draws it anew
  function keepFocus(item: ListedMod, dropdown: "version" | "repository" | "platform") {
    const card = encodeURIComponent(itemKey(item));
    void tick().then(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      document.querySelector<HTMLSelectElement>(`li[data-card="${card}"] select[name="${dropdown}"]`)?.focus();
    });
  }
  function chooseRepository(item: ListedMod, url: string) {
    const id = item.mod.id;
    const mod = releases.find((release) => release.id === id && release.source.url === url);
    if (!mod) return;
    keepFocus(item, "repository");
    const moves = itemSelected(item) && !localActive(id);
    repositories = { ...repositories, [id]: url };
    if (moves) onselect?.(mod, false);
  }
  const filtered = $derived(
    !!query.trim() ||
      origin.length > 0 ||
      status.length > 0 ||
      trust.length > 0 ||
      wantedPlatforms.length > 0,
  );
  // a legacy or incompatible mod starts out migrating to its marketplace release
  const preselected = new Set<string>();
  $effect(() => {
    if (!onselect || loading || error) return;
    for (const item of available) {
      if (
        item.kind !== "remote" ||
        item.mod.yanked !== undefined ||
        !legacyIds.has(item.mod.id) ||
        builtIn.has(item.mod.id) ||
        preselected.has(item.mod.id)
      )
        continue;
      preselected.add(item.mod.id);
      untrack(() => onselect(item.mod, false));
    }
  });
  // recommended: repository URLs; their mods start out selected (once, so unselecting one sticks)
  const recommendedDone = new Set<string>();
  $effect(() => {
    if (!onselect || loading || error || !recommended.length) return;
    for (const item of releaseItems) {
      if (
        item.kind !== "remote" ||
        !recommended.includes(item.mod.source.url) ||
        recommendedDone.has(modSelectionKey(item.mod))
      )
        continue;
      recommendedDone.add(modSelectionKey(item.mod));
      if (item.mod.yanked === undefined && !untrack(() => itemSelected(item)))
        untrack(() => onselect(item.mod, false));
    }
  });
  function migration(
    item: ListedMod,
    isSelected: boolean,
  ): "migrate" | "remove" | "unlisted" | "incompatible" | "built-in" | undefined {
    const id = item.mod.id;
    if (builtIn.has(id)) return "built-in";
    if (removed.includes(id)) return "remove";
    if (item.kind === "installed" && item.mod.incompatible) return "incompatible";
    if (legacyIds.has(id))
      return !isSelected ? "remove" : item.kind === "installed" ? "unlisted" : "migrate";
    return undefined;
  }
  function itemSelected(item: ListedMod): boolean {
    const id = item.mod.id;
    const other = (key: string | null) =>
      selected.some((value) => value !== key && value.endsWith(`\0${id}`));
    if (item.kind === "local") return localActive(id);
    if (item.kind === "installed")
      return (
        !removed.includes(id) && !selectedLocal.includes(id) && !other(null)
      );
    const key = modSelectionKey(item.mod);
    return (
      (!!item.local && localActive(id)) ||
      selected.includes(key) ||
      (!!installedVariants[key] &&
        !removed.includes(id) &&
        !selectedLocal.includes(id) &&
        !other(key))
    );
  }
  // what select all acts on: the shown mods that can be toggled, one per mod ID
  const toggleable = $derived.by(() => {
    const ids = new Set<string>();
    return visible.filter((item) => {
      const handler =
        item.kind === "local"
          ? onselectLocal
          : item.kind === "installed"
            ? onselectInstalled
            : onselect || onselectLocal;
      if (
        !handler ||
        builtIn.has(item.mod.id) ||
        ids.has(item.mod.id) ||
        (item.kind === "remote" &&
          item.mod.yanked !== undefined &&
          !itemSelected(item))
      )
        return false;
      ids.add(item.mod.id);
      return true;
    });
  });
  const anySelected = $derived(toggleable.some(itemSelected));
  const allSelected = $derived(toggleable.every(itemSelected));
  function toggleAll(select: boolean) {
    for (const item of toggleable.filter(
      (entry) => itemSelected(entry) !== select,
    )) {
      const id = item.mod.id;
      if (item.kind === "local") toggleLocalItem(id);
      else if (item.kind === "installed")
        onselectInstalled?.(id, itemSelected(item));
      else if (item.local && localActive(id)) toggleLocalItem(id);
      else onselect?.(item.mod, itemSelected(item));
    }
  }
  const selectedCount = $derived(available.filter(itemSelected).length);
  function resetFilters() {
    query = "";
    origin = [];
    status = [];
    trust = [];
    platformFilter = [];
  }

  async function load() {
    const current = ++loadRevision;
    loading = true;
    error = "";
    try {
      const result = await listKnownMods();
      if (current === loadRevision) mods = result;
    } catch (e) {
      if (current === loadRevision)
        error = e instanceof Error ? e.message : String(e);
    } finally {
      if (current === loadRevision) {
        loading = false;
        loaded = true;
      }
    }
  }
  onMount(() => {
    void load();
  });
  $effect(() => {
    if (revision) void load();
  });
</script>

<p class="small muted">
  Each mod lives in its own repository. Only mods from the {TRUST_POLICY.org} organization
  or trusted by maintainers are shown by default.
</p>
{#if browseAllWhenDisconnected && !firmwareVersion}<p class="small muted">
    Connect goggles to filter by firmware compatibility.
  </p>{/if}
<div class="catalog-controls">
  <label>
    Search mods
    <input
      type="search"
      bind:value={query}
      placeholder="Name, author, description…"
    />
  </label>
  <MultiSelect
    label="Source"
    placeholder="All sources"
    bind:selected={origin}
    options={[
      { value: "local", label: "Local" },
      { value: "remote", label: "Remote" },
      { value: "installed", label: "Installed" },
      { value: "updates", label: "Update available" },
    ]}
  />
  <MultiSelect
    label="Stability"
    placeholder="All mods"
    bind:selected={status}
    options={[
      { value: "stable", label: "Stable" },
      ...(app.devMode || PREVIEW_PR !== undefined ? [{ value: "alpha" as const, label: "Alpha" }] : []),
      { value: "beta", label: "Beta" },
      { value: "eol", label: "End of life" },
    ]}
  />
  {#if offline}
    <MultiSelect
      label="Platform"
      placeholder="All platforms"
      bind:selected={platformFilter}
      options={KNOWN_PLATFORMS.map((id) => ({ value: id, label: platformName(id) }))}
    />
  {/if}
  <MultiSelect
    label="Trust"
    placeholder="Any"
    bind:selected={trust}
    options={[
      { value: "provenance", label: "Built by GitHub Actions" },
      { value: "org", label: "Built by tinkerglass" },
      { value: "maintainer", label: "Trusted by maintainers" },
    ]}
  />
  <label>
    Sort by
    <select bind:value={sort}>
      <option value="name">Name</option><option value="stars">
        Stars
      </option><option value="downloads">Downloads</option><option
        value="attestations"
      >
        Attestations
      </option>
      <option value="author">Author</option>
    </select>
  </label>
</div>
{#if error}<ErrorNote
    title="Could not load the mods"
    text={error}
    onretry={load}
  />
{:else if loaded && !available.length}<p class="empty small muted" role="status">
    No mods available.
  </p>
{/if}
{#if available.length}
  <div class="list-head">
    <div class="chips">
      <span class="chip" aria-live="polite">
        <Icon name="filter" size={16} /> Showing {visible.length} of {available.length}
        mods
      </span>
      {#if selectedCount}<span class="chip accent">
          <Icon name="check" size={16} />
          {selectedCount}
          {selectedCount === 1 ? "mod" : "mods"} selected
        </span>{/if}
      {#if pendingUpdates.length}
        <button
          type="button"
          class="tool orange"
          {disabled}
          onclick={() => pendingUpdates.forEach((entry) => {
            if (entry.kind === "local") onselectLocal?.(entry.id);
            else chooseVersion(entry.mod);
          })}
        >
          <Icon name="download" size={16} /> Update all ({pendingUpdates.length})
        </button>
      {/if}
    </div>
    <div class="actions">
      {#if filtered}
        <button type="button" class="tool" onclick={resetFilters}>
          <Icon name="refresh" size={16} /> Reset filters
        </button>
      {/if}
      {#if toggleable.length && !allSelected}
        <button
          type="button"
          class="tool"
          {disabled}
          onclick={() => toggleAll(true)}
        >
          <Icon name="checks" size={16} /> Select all
        </button>
      {/if}
      {#if anySelected}
        <button
          type="button"
          class="tool"
          {disabled}
          onclick={() => toggleAll(false)}
        >
          <Icon name="close" size={16} /> Deselect all
        </button>
      {/if}
    </div>
  </div>
{/if}
{#if available.length && !visible.length}<p
    class="empty small muted"
    role="status"
  >
    No mods match these filters.
  </p>{/if}
{#snippet localUpdateActions(installedLocal: InstalledMod, localMod: LocalCheckout, chosen: boolean, change: LocalChange)}
  {@const text = localChangeText(change, localMod.manifest!.version, installedLocal.version)}
  <div class="update">
    <p class="small">{text.note}</p>
    <div class="row">
      <button
        type="button"
        {disabled}
        aria-pressed={!chosen && installedLocalKept(installedLocal.id)}
        onclick={() => onkeep?.(installedLocal.id)}
      >
        <Icon name="check" size={16} /> Keep {installedLocal.version}
      </button>
      <button
        type="button"
        {disabled}
        aria-pressed={chosen}
        onclick={() => {
          if (!chosen) onselectLocal?.(installedLocal.id);
        }}
      >
        <Icon name="download" size={16} /> {text.install}
      </button>
    </div>
  </div>
{/snippet}
{#snippet card(item: ListedMod)}
  {#if item.kind === "local"}
    {@const installedLocal = installedLocalOf(item.mod.id)}
    {@const change = localChange(installedLocal, item.mod)}
    {@const chosen = localChosen(item.mod.id)}
    {@const isSelected = localActive(item.mod.id)}
    {@const shown = shownBuild(item)}
    {@const info = detailsOf(item, shown.build)}
    <AvailableMod
      id={item.mod.id}
      manifest={shown.manifest}
      local
      platformBadges={offline}
      images={[]}
      selected={isSelected}
      versions={versionOptions([], () => false, item.mod, installedLocal)}
      versionValue={shown.build === "installed" ? INSTALLED_LOCAL_VERSION : LOCAL_VERSION}
      onversion={(variant) => {
        if (variant === LOCAL_VERSION && !chosen) {
          if (isSameLocalBuild(installedLocal, item.mod)) onkeep?.(item.mod.id);
          else onselectLocal?.(item.mod.id);
        } else if (variant === INSTALLED_LOCAL_VERSION) {
          onkeep?.(item.mod.id);
        }
      }}
      update={change && item.mod.manifest
        ? { version: item.mod.manifest.version, chosen, local: change }
        : undefined}
      migration={migration(item, isSelected)}
      detailHref={info.href}
      ondetails={() => { details = info.target; }}
      {disabled}
      onselect={onselectLocal
        ? () => toggleLocalItem(item.mod.id)
        : undefined}
    >
      {#if onkeep && installedLocal && change && isSelected}
        {@render localUpdateActions(installedLocal, item.mod, chosen, change)}
      {/if}
    </AvailableMod>
  {:else if item.kind === "installed"}
    {@const isSelected = itemSelected(item)}
    <AvailableMod
      id={item.mod.id}
      version={item.mod.version}
      manifest={shownBuild(item).manifest}
      local={!!item.mod.local}
      images={installedImages(item.mod)}
      selected={isSelected}
      {disabled}
      migration={migration(item, isSelected)}
      onselect={builtIn.has(item.mod.id) ? undefined : () => onselectInstalled?.(item.mod.id, isSelected)}
    />
  {:else}
    {@const key = modSelectionKey(item.mod)}
    {@const previous = previousOf(item.mod)}
    {@const updates = updatesOf(item.mod)}
    {@const versions = versionsFor(item.mod)}
    {@const installedLocal = item.local ? installedLocalOf(item.mod.id) : undefined}
    {@const change = localChange(installedLocal, item.local)}
    {@const chosenLocal = !!item.local && localChosen(item.mod.id)}
    {@const shown = shownBuild(item)}
    {@const info = detailsOf(item, shown.build)}
    {@const localSelected = shown.build !== "release"}
    {@const isSelected = itemSelected(item)}
    {@const shownPlatforms = releasePlatforms(item.mod.manifest)}
    {@const fittingPlatforms = shownPlatforms.filter((id) => wantedPlatforms.includes(id))}
    {@const chosenPlatform = !offline ? undefined
      : shownPlatforms.includes(chosenPlatforms[key]) && (!wantedPlatforms.length || wantedPlatforms.includes(chosenPlatforms[key]))
        ? chosenPlatforms[key] : fittingPlatforms[0] ?? shownPlatforms[0]}
    {@const offered = (offline ? platformOptions(versions) : [])
      .filter(({ value }) => !wantedPlatforms.length || wantedPlatforms.includes(value))}
    <AvailableMod
      id={item.mod.id}
      manifest={shown.manifest}
      images={localSelected ? [] : proxiedImageUrls(item.mod.source, item.mod.tag, item.mod.id, item.mod.sha256, item.mod.manifest.images, 640)}
      platformBadges={offline}
      platforms={offered.length > 1 ? offered : []}
      platform={chosenPlatform}
      onplatform={(id) => {
        keepFocus(item, "platform");
        chosenPlatforms = { ...chosenPlatforms, [key]: id };
        const mod = releaseForPlatform(versions, id, item.mod.tag);
        if (mod) chooseVersion(mod);
      }}
      source={localSelected ? undefined : item.mod.source}
      tag={localSelected ? undefined : item.mod.tag}
      stars={item.mod.stars}
      downloads={item.mod.downloads}
      attestations={localSelected ? null : item.mod.attestations?.length}
      trust={localSelected ? undefined : item.mod.trust}
      origin={localSelected ? undefined : sourceLabel(item.mod) ?? undefined}
      replaces={replacedOwner(item.mod, installed) ?? undefined}
      migration={migration(item, isSelected)}
      versions={versionOptions(
        versions,
        (release) =>
          installedReleaseKeys.has(
            `${item.mod.source.url}\0${item.mod.id}\0${modVariantKey(release)}`,
          ),
        item.local,
        installedLocal,
        chosenPlatform,
      )}
      versionValue={shown.build === "checkout"
        ? LOCAL_VERSION
        : shown.build === "installed"
          ? INSTALLED_LOCAL_VERSION
          : modVariantKey(item.mod)}
      repositories={repositoryOptions(releases, item.mod.id)}
      repository={item.mod.source.url}
      onrepository={(url) => chooseRepository(item, url)}
      onversion={(variant) => {
        keepFocus(item, "version");
        if (variant === LOCAL_VERSION) {
          if (item.local && !chosenLocal) {
            if (isSameLocalBuild(installedLocal, item.local)) onkeep?.(item.mod.id);
            else onselectLocal?.(item.mod.id);
          }
          return;
        }
        if (variant === INSTALLED_LOCAL_VERSION) {
          onkeep?.(item.mod.id);
          return;
        }
        const mod = versions.find(
          (choice) => modVariantKey(choice) === variant,
        );
        if (mod) chooseVersion(mod);
      }}
      detailHref={info.href}
      ondetails={() => { details = info.target; }}
      yanked={item.mod.yanked}
      update={change && item.local?.manifest
        ? { version: item.local.manifest.version, chosen: chosenLocal, local: change }
        : updates.length
          ? {
              version: updates[0].version,
              chosen: selectedVariants[key] === modVariantKey(updates[0]),
            }
          : undefined}
      selected={isSelected}
      {disabled}
      onselect={localSelected
        ? () => toggleLocalItem(item.mod.id)
        : onselect && !builtIn.has(item.mod.id)
          ? () => onselect?.(item.mod, isSelected)
          : undefined}
    >
      {#if isSelected && !localSelected && selectedVariants[key] && selectedVariants[key] !== modVariantKey(item.mod)}
        <ErrorNote
          title="Version unavailable"
          text="Selected release variant is no longer available or compatible. Select another version."
        />
        <button
          type="button"
          {disabled}
          onclick={() => chooseVersion(item.mod)}
        >
          <Icon name="refresh" size={16} /> Use {item.mod.tag}
        </button>
      {/if}
      {#if onkeep && installedLocal && item.local && change && isSelected}
        {@render localUpdateActions(installedLocal, item.local, chosenLocal, change)}
      {/if}
      {#if onkeep && previous && updates.length && isSelected}
        <div class="update">
          <p class="small">
            Update available: {updates[0].version} (installed: {previous.version})
          </p>
          <div class="row">
            <button
              type="button"
              {disabled}
              aria-pressed={!selectedVariants[key]}
              onclick={() => onkeep?.(previous.id)}
            >
              <Icon name="check" size={16} /> Keep {previous.version}
            </button>
            {#if updates.length === 1}
              <button
                type="button"
                {disabled}
                aria-pressed={selectedVariants[key] ===
                  modVariantKey(updates[0])}
                onclick={() => chooseVersion(updates[0])}
              >
                <Icon name="download" size={16} /> Install {updates[0]
                  .version}
              </button>
            {:else}
              <span class="small">Choose an update variant above.</span>
            {/if}
          </div>
        </div>
      {/if}
    </AvailableMod>
  {/if}
{/snippet}
{#if trustedVisible.length}
  <ul class="mods" aria-label="Available mods">
    {#each trustedVisible as item (itemKey(item))}
      <li data-card={encodeURIComponent(itemKey(item))}>{@render card(item)}</li>
    {/each}
  </ul>
{/if}
{#if untrustedVisible.length}
  <div class="untrusted-head">
    <h3>Untrusted ({untrustedVisible.length})</h3>
    <p class="small muted">
      Not built in the {TRUST_POLICY.org} organization or trusted by maintainers. Installed ones
      stay{app.allowUntrusted ? "; the others are shown because untrusted mods are allowed in Developer settings" : ""}.
    </p>
  </div>
  <ul class="mods" aria-label="Untrusted mods">
    {#each untrustedVisible as item (itemKey(item))}
      <li data-card={encodeURIComponent(itemKey(item))}>{@render card(item)}</li>
    {/each}
  </ul>
{/if}
{#if details}<ModDetailDialog target={details} onclose={() => { details = null; }} />{/if}

<style>
  .catalog-controls {
    display: grid;
    /* one row however many filters are shown */
    grid-auto-flow: column;
    grid-template-columns: minmax(150px, 2fr);
    grid-auto-columns: minmax(0, 1fr);
    gap: 12px;
  }
  .catalog-controls label {
    display: grid;
    gap: 5px;
    font-size: 13px;
    font-weight: 620;
    min-width: 0;
  }
  .catalog-controls input,
  .catalog-controls select {
    width: 100%;
    min-width: 0;
  }
  .catalog-controls select {
    box-sizing: border-box;
    font-weight: 400;
  }
  @media (min-width: 701px) {
    .catalog-controls input,
    .catalog-controls select {
      height: 41px;
    }
  }
  .catalog-controls input {
    font-size: 15px;
  }
  @media (pointer: coarse), (max-width: 600px) {
    .catalog-controls input {
      font-size: 16px;
    }
  }
  .list-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .chips,
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .tool,
  .chip {
    min-height: 34px;
    padding: 6px 12px;
    border-radius: 10px;
    font: 620 13px/1 var(--f-ui);
    gap: 6px;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--line);
    background: var(--surface-2);
    color: var(--muted);
  }
  .chip.accent {
    border-color: color-mix(in srgb, var(--accent) 35%, transparent);
    background: var(--accent-soft);
    color: var(--accent);
  }
  @media (max-width: 700px) {
    .catalog-controls {
      grid-auto-flow: row;
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .catalog-controls label:first-child {
      grid-column: 1 / -1;
    }
    .catalog-controls input {
      font-size: 16px;
    }
  }
  .mods {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 14px;
    grid-template-columns: repeat(auto-fit, minmax(min(290px, 100%), 1fr));
  }
  .untrusted-head {
    display: grid;
    gap: 2px;
    margin-top: 10px;
  }
  .untrusted-head h3 {
    margin: 0;
    font-size: 16px;
    color: var(--bad);
  }
  .untrusted-head p {
    margin: 0;
  }
  .empty {
    display: grid;
    justify-items: start;
    gap: 10px;
    padding: 18px;
    border: 1px dashed var(--line-strong);
    border-radius: var(--r);
    background: var(--surface);
  }
  .update {
    display: grid;
    gap: 8px;
  }
  .orange {
    background: var(--update);
    border-color: transparent;
    color: var(--update-ink);
    font-weight: 700;
  }
  .orange:hover:not(:disabled) {
    background: var(--update-hover);
    border-color: transparent;
    color: var(--update-ink);
  }
</style>
