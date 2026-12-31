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
    coreModules,
    catalogChoices,
    catalogReleases,
    compatibleManifest,
    defaultUpdates,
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
    type VersionOption,
    picturedRelease,
  } from "#web/mod-catalog.ts";
  import { cardOutcome, staysOn, type PendingLine } from "#web/pending.ts";
  import type { Holds } from "#web/version-holds.ts";
  import { nothingSeen, type Seen } from "#web/mod-draft.svelte.ts";
  import AvailableMod from "./AvailableMod.svelte";
  import ChoiceList from "./ChoiceList.svelte";
  import { TRUST_POLICY, type TrustRole } from "#core/mod/trust.ts";
  import ErrorNote from "./ErrorNote.svelte";
  import MultiSelect from "./MultiSelect.svelte";
  import Icon from "./Icon.svelte";
  import ModDetailDialog from "./ModDetailDialog.svelte";
  import ModSkeletons from "./ModSkeletons.svelte";
  import type { ModDetailsTarget } from "#web/mod-details.ts";

  let {
    onlist,
    onselect,
    onpreselect,
    onpreselectUpdates,
    onchoices,
    onupdate,
    holds = {},
    onkeep,
    onopen,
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
    lines = [],
    lockedBy = new Map(),
    updateReasons = new Map(),
    seen = nothingSeen(),
  }: {
    /** the marketplace's list was read */
    onlist?: (mods: KnownMod[]) => void;
    onselect?: (mod: KnownMod, selected: boolean) => void;
    /** a mod the catalogue selects by itself, once */
    onpreselect?: (mod: KnownMod) => void;
    /** the updates found by a read of the list, together: they are included where they fit */
    onpreselectUpdates?: (mods: KnownMod[]) => void;
    /** the releases on offer changed */
    onchoices?: (mods: KnownMod[]) => void;
    /** the user chose the newest release of an installed mod */
    onupdate?: (mod: KnownMod) => void;
    /** the mods whose update is offered, but not selected by itself */
    holds?: Holds;
    onkeep?: (id: string) => void;
    /** shows the page of an installed mod */
    onopen?: (id: string) => void;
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
    /** the pending changes: the switches and badges of the cards say the same as the panel */
    lines?: PendingLine[];
    /** mod ID → the names of the mods that need it: it stays on while they do */
    lockedBy?: ReadonlyMap<string, string[]>;
    /** mod ID → why its update does not fit the selection */
    updateReasons?: ReadonlyMap<string, string>;
    /** what the catalogue selected by itself on an earlier visit of the page */
    seen?: Seen;
  } = $props();
  let mods = $state<CatalogMod[]>([]);
  const firmwareVersion = $derived(app.fw?.version ?? "");
  const platform = $derived(app.fw?.platform ?? targetPlatform());
  // the /mods page without goggles lists every platform's releases: platform and version are chosen apart
  const offline = $derived(browseAllWhenDisconnected && !firmwareVersion);
  let chosenPlatforms = $state<Record<string, string>>({});
  const sdk = $derived(app.bundle?.meta.sdk ?? device.sdk);
  const builtIn = $derived(builtInMods(app.bundle && coreModules(app.bundle, platform, firmwareVersion)));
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
  /** the mod whose details show in a dialog over the catalogue; `target`: what its card showed when it opened */
  let details = $state.raw<{ id: string; target: ModDetailsTarget } | null>(null);
  let versionsOpen = $state(false);
  let filtersOpen = $state(false);
  let versionsButton = $state<HTMLButtonElement>();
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
  const installedMod = (id: string) => installed.find((mod) => mod.id === id);
  const requested = (id: string) => selected.some((key) => key.endsWith(`\0${id}`));
  const isListed = ({ id, release }: InstalledMod) => !!release && `${release.identity.source}\0${id}` in installedVariants;
  /** the installed build that is none of the listed releases */
  function unlistedBuild(id: string): InstalledMod | undefined {
    const own = installedMod(id);
    return own && !needsReplacement(own) && !isListed(own) ? own : undefined;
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
      !requested(id)
    );
  }
  const listingImages = ({ source, tag, id, sha256, manifest }: KnownMod) => proxiedImageUrls(source, tag, id, sha256, manifest.images, 640);
  /** The marketplace may not have the pictures of a release it does not list: a card adds those of one it does. */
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
  /** The build a card shows: the one chosen for it. Its text and links, the search and the sorting
   *  all describe this one. */
  function shownBuild(item: ListedMod): Shown {
    const id = item.mod.id;
    if (item.kind === "installed") return { build: "installed", manifest: listedManifest(item) };
    const checkout = item.kind === "local" ? item.mod : item.local;
    if (checkout && localChosen(id)) return { build: "checkout", manifest: checkout.manifest };
    // what stays or is removed; a removed mod gives way to another repository chosen for it
    const own = unlistedBuild(id);
    const replaced = requested(id) || removed.includes(id) && !!repositories[id] && repositories[id] !== own?.release?.identity.source;
    if (own && !replaced && !(checkout && own.local && !localChange(own, checkout)))
      return { build: "installed", manifest: own.release?.manifest ?? own.local?.meta.manifest };
    return item.kind === "remote" && !(own && !replaced)
      ? { build: "release", manifest: item.mod.manifest }
      : { build: "checkout", manifest: checkout?.manifest };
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
  /** the release chosen for an installed mod when it was switched off: switching it on again brings that back */
  const offWith = new Map<string, KnownMod>();
  function toggleItem(item: ListedMod) {
    const id = item.mod.id, own = installedMod(id), { build } = shownBuild(item);
    const before = offWith.get(id);
    offWith.delete(id);
    if (staysOn(id, installed, lines)) {
      if (own && item.kind === "remote" && build === "release" && requested(id)) offWith.set(id, item.mod);
      if (own) onselectInstalled?.(id, true);
      else if (localChosen(id)) onselectLocal?.(id);
      else if (item.kind === "remote") onselect?.(item.mod, true);
    } else if (before) onselect?.(before, false);
    else if (own && build === "installed") onkeep?.(id);
    else if (item.kind === "remote" && build === "release") onselect?.(item.mod, false);
    else chooseBuild(item, LOCAL_VERSION);
  }
  function chooseVersion(mod: KnownMod) {
    variants = { ...variants, [modSelectionKey(mod)]: modVariantKey(mod) };
    const update = updatesOf(mod.id).includes(mod);
    onselect?.(mod, false);
    if (update) onupdate?.(mod);
  }
  function chooseBuild(item: ListedMod, variant: string) {
    const id = item.mod.id;
    if (variant === INSTALLED_LOCAL_VERSION) onkeep?.(id);
    else if (variant === LOCAL_VERSION) {
      if (localChosen(id)) return;
      if (isSameLocalBuild(installedMod(id), item.kind === "local" ? item.mod : item.kind === "remote" ? item.local : undefined)) onkeep?.(id);
      else onselectLocal?.(id);
    } else if (item.kind === "remote") {
      const mod = versionsFor(item.mod).find((choice) => modVariantKey(choice) === variant);
      if (mod) chooseVersion(mod);
    }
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
  // a card shows the repository that is selected, else the installed one while it stays installed and no local checkout
  // is active (cancelling a replacement returns to it), else the one picked for it
  function shownRepository(id: string): string | undefined {
    const key = selected.find((value) => value.split("\0")[1] === id);
    if (key) return key.split("\0")[0];
    const own = installed.find((mod) => mod.id === id);
    const source = own?.release?.identity.source ?? own?.incompatible?.source;
    if (source && !removed.includes(id) && !localActive(id)) return source;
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
            .filter((mod) => !remote.some((item) => item.id === mod.id) && !localMods.some((item) => item.id === mod.id))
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
  const updatesOf = (id: string) => {
    const own = installedMod(id);
    return own?.release && !builtIn.has(id) ? availableUpdates(own, choicesByMod.get(`${own.release.identity.source}\0${id}`) ?? []) : [];
  };
  function matchesState(
    item: ListedMod,
    state: "installed" | "updates",
  ): boolean {
    const id = item.mod.id;
    if (state === "installed") return !!installedMod(id);
    const checkout = item.kind === "local" ? item.mod : item.kind === "remote" ? item.local : undefined;
    return hasLocalUpdate(installedLocalOf(id), checkout) || item.kind === "remote" && updatesOf(id).length > 0;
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
        bySource.has(item) || origin.includes("local") && !!installedLocalOf(item.mod.id) || states.some((state) => matchesState(item, state)),
    );
  });
  // a card that shows a local or installed build says nothing about the untrusted release
  const shownUntrusted = (item: ListedMod) => isUntrustedItem(item) && shownBuild(item).build === "release";
  const visible = $derived(
    filterMods(stateFiltered, query, "all", status, sort, "all", trust, shownUntrusted, (item) => shownBuild(item).manifest)
      .filter((item) => fitsPlatforms(shownBuild(item).manifest, wantedPlatforms)),
  );
  // in the installer: what is on the goggles, wherever it comes from, then the rest
  const isInstalled = (item: ListedMod) => !!onselect && !!installedMod(item.mod.id);
  const isRecommended = (item: ListedMod) => item.kind === "remote" && recommended.includes(item.mod.source.url) && !isInstalled(item);
  const sections = $derived([
    { id: "installed", title: "On your goggles", items: visible.filter(isInstalled) },
    { id: "recommended", title: "Recommended", items: visible.filter(isRecommended) },
    { id: "available", title: installed.length ? "Not installed" : recommended.length ? "More mods" : "Available mods",
      items: visible.filter((item) => !isInstalled(item) && !shownUntrusted(item) && !isRecommended(item)) },
    { id: "untrusted", title: "Untrusted", items: visible.filter((item) => !isInstalled(item) && shownUntrusted(item)) },
  ].filter(({ items }) => items.length));
  const itemKey = (item: ListedMod) =>
    item.kind === "local"
      ? `local:${item.mod.id}`
      : item.kind === "installed"
        ? `installed:${item.mod.id}`
        : `remote:${item.mod.id}`;
  // a choice can move a card between the lists, which draws it anew, and a used button can go away
  function keepFocus(item: ListedMod, control: "on" | "version" | "repository" | "platform") {
    const card = encodeURIComponent(itemKey(item));
    void tick().then(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      document.querySelector<HTMLElement>(`li[data-card="${card}"] [name="${control}"]`)?.focus();
    });
  }
  function chooseRepository(item: ListedMod, url: string) {
    const id = item.mod.id;
    const mod = releases.find((release) => release.id === id && release.source.url === url);
    keepFocus(item, "repository");
    if (!mod) return onkeep?.(id);
    const moves = staysOn(id, installed, lines) && !localActive(id);
    repositories = { ...repositories, [id]: url };
    if (moves) onselect?.(mod, false);
  }
  /** the filters in use, which may be out of sight */
  const active = $derived([origin, status, trust, wantedPlatforms].filter((values) => values.length).length);
  const filtered = $derived(
    !!query.trim() ||
      origin.length > 0 ||
      status.length > 0 ||
      trust.length > 0 ||
      wantedPlatforms.length > 0,
  );
  // a legacy or incompatible mod starts out migrating to its marketplace release
  $effect(() => {
    if (!onpreselect || loading || error) return;
    for (const item of available) {
      if (
        item.kind !== "remote" ||
        item.mod.yanked !== undefined ||
        !legacyIds.has(item.mod.id) ||
        builtIn.has(item.mod.id) ||
        seen.migrated.has(item.mod.id)
      )
        continue;
      seen.migrated.add(item.mod.id);
      untrack(() => onpreselect(item.mod));
    }
  });
  $effect(() => { if (loaded) onchoices?.(choices); });
  // updates are included unless they do not fit the other mods, or the user skips them
  $effect(() => {
    if (!onpreselectUpdates || loading || error) return;
    const updates = defaultUpdates(installed.filter(({ id }) => !builtIn.has(id)), choices, seen.updates, holds);
    if (updates.length) untrack(() => onpreselectUpdates(updates));
  });
  // recommended: repository URLs; their mods start out selected (once, so unselecting one sticks)
  $effect(() => {
    if (!onpreselect || loading || error || !recommended.length) return;
    for (const item of releaseItems) {
      if (
        item.kind !== "remote" ||
        !recommended.includes(item.mod.source.url) ||
        seen.recommended.has(modSelectionKey(item.mod))
      )
        continue;
      seen.recommended.add(modSelectionKey(item.mod));
      if (item.mod.yanked === undefined && !untrack(() => staysOn(item.mod.id, installed, lines)))
        untrack(() => onpreselect(item.mod));
    }
  });
  function switchLocked(item: ListedMod, on: boolean): boolean {
    if (on) return lockedBy.has(item.mod.id);
    if (item.kind === "installed") return !!installedMod(item.mod.id)?.incompatible;
    const release = item.kind === "remote" && shownBuild(item).build === "release" ? item.mod : undefined;
    return release?.yanked !== undefined && !isInstalledRelease(release, installed);
  }
  const nameOf = (item: ListedMod) => shownBuild(item).manifest?.name ?? item.mod.id;
  /** The label of the dropdown, as a row: the version, then what there is to know about it. */
  function versionRow(option: VersionOption): VersionOption {
    const [, version, notes, variant = ""] = /^v(\S+)(?: \(([^)]*)\))?(.*)$/.exec(option.label) ?? [];
    if (!version) return option;
    const names: Record<string, string> = { latest: "Newest", installed: "On your goggles", local: "Local build" };
    return { ...option, label: version, note: [...(notes?.split(", ") ?? []).map((note) => names[note] ?? note), variant.replace(" · ", "")].filter(Boolean).join(" · ") };
  }
  /** What a card says below the summary, and its button. */
  function noteOf(item: ListedMod): ReturnType<typeof versionNote> {
    const note = versionNote(item), needed = onselect && lockedBy.get(item.mod.id);
    if (!needed) return note;
    return note ? { ...note, text: `Needed by ${needed.join(", ")}. ${note.text}` } : { text: `Needed by ${needed.join(", ")}` };
  }
  /** About the version on the goggles. */
  function versionNote(item: ListedMod): { text: string; label?: string; action?: () => void } | undefined {
    const id = item.mod.id, own = installedMod(id);
    if (!own || !onselect || builtIn.has(id)) return undefined;
    const outcome = cardOutcome(id, installed, lines);
    if (item.kind === "installed" && own.incompatible)
      return { text: "Built for another tinkerglass version, and the marketplace has no release for this one" };
    if (outcome?.detail) {
      const why = own.incompatible ? ", built for another tinkerglass version" : needsReplacement(own) ? ", installed before the marketplace" : "";
      return { text: outcome.detail + why, label: outcome.keep, action: () => { keepFocus(item, "on"); onkeep?.(id); } };
    }
    if (outcome) return undefined;
    if (item.kind === "installed")
      return needsReplacement(own) ? { text: "Not in the marketplace, so there are no updates for it" } : undefined;
    const checkout = item.kind === "local" ? item.mod : item.local;
    const change = localChange(own, checkout);
    if (change && checkout?.manifest)
      return { text: localChangeText(change, checkout.manifest.version), label: change === "older" ? "Use it" : "Update", action: () => onselectLocal?.(id) };
    const updates = item.kind === "remote" ? updatesOf(id) : [];
    if (!updates.length) return undefined;
    const reason = updateReasons.get(id);
    return updates.length > 1 ? { text: `${updates[0].version} is available in several builds`, label: "Choose one", action: () => openDetails(item, true) }
      : { text: `${updates[0].version} is available${reason ? `, but ${reason}` : ""}`, label: "Update", action: () => chooseVersion(updates[0]) };
  }
  /** The repositories that offer a mod, and the installed one's where the marketplace does not list it. */
  function repositoriesOf(id: string) {
    const source = installedMod(id)?.release?.identity.source;
    const options = repositoryOptions(releases, id).map((option) => {
      const mod = releases.find((release) => release.id === id && release.source.url === option.value)!;
      const about = option.value === source ? "On your goggles" : isUntrustedItem({ kind: "remote", mod }) ? "Not trusted by maintainers" : "";
      return { ...option, note: [mod.version, about].filter(Boolean).join(" · ") };
    });
    return !source || options.some(({ value }) => value === source) ? options
      : [...options, { value: source, label: `${new URL(source).pathname.slice(1)} (installed)` }];
  }
  function optionsOf(item: ListedMod, platform?: string) {
    const versions = item.kind === "remote" ? versionsFor(item.mod) : [];
    return versionOptions(
      versions,
      (release) => item.kind === "remote" && installedReleaseKeys.has(`${modSelectionKey(item.mod)}\0${modVariantKey(release)}`),
      item.kind === "local" ? item.mod : item.kind === "remote" ? item.local : undefined,
      unlistedBuild(item.mod.id),
      platform,
    );
  }
  function chosenOption(item: ListedMod): string {
    const { build } = shownBuild(item);
    return build === "checkout" ? LOCAL_VERSION
      : build === "installed" ? INSTALLED_LOCAL_VERSION
      : item.kind === "remote" ? modVariantKey(item.mod) : "";
  }
  const detailed = $derived(available.find((item) => item.mod.id === details?.id));
  /** for the details of a version without pictures */
  const pictures = $derived.by(() => {
    if (detailed?.kind !== "remote") return [];
    const { source, tag, id, sha256, manifest } = picturedRelease(detailed.mod, versionsFor(detailed.mod));
    return proxiedImageUrls(source, tag, id, sha256, manifest.images);
  });
  // the dialog follows the choice made in it; compared as text, as a new object would load the same details again
  const detailsKey = $derived(details && JSON.stringify(detailed ? detailsOf(detailed, shownBuild(detailed).build).target : details.target));
  const detailsTarget = $derived<ModDetailsTarget | null>(detailsKey && JSON.parse(detailsKey));
  function openDetails(item: ListedMod, versions = false) {
    details = { id: item.mod.id, target: detailsOf(item, shownBuild(item).build).target };
    versionsOpen = false;
    if (versions) void showVersions();
  }
  async function showVersions() {
    versionsOpen = true;
    await tick();
    document.querySelector<HTMLElement>('#mod-versions [aria-pressed="true"]')?.focus();
  }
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
      if (current === loadRevision) {
        mods = result;
        onlist?.(result);
      }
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
    void load().then(async () => {
      // "See in Mods" on My goggles
      const id = onselect && /^#mod-(.+)$/.exec(location.hash)?.[1];
      await tick();
      const item = id && available.find(({ mod }) => mod.id === id);
      if (item) openDetails(item);
    });
  });
  $effect(() => {
    if (revision) void load();
  });
</script>

{#snippet origins()}
  <p class="small muted">
    Each mod lives in its own repository. Only mods from the {TRUST_POLICY.org} organization
    or trusted by maintainers are shown by default.
  </p>
{/snippet}
{#if !onselect}{@render origins()}{/if}
{#if browseAllWhenDisconnected && !firmwareVersion}<p class="small muted">
    Connect goggles to filter by firmware compatibility.
  </p>{/if}
{#snippet filters()}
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
      <option value="stars">Most stars</option>
      <option value="downloads">Most downloads</option>
      <option value="attestations">Most verified</option>
      <option value="name">Name</option>
      <option value="author">Author</option>
    </select>
  </label>
{/snippet}
{#if onselect}
  <div class="find">
    <div class="search">
      <input type="search" bind:value={query} aria-label="Search mods" placeholder="Search mods" />
      <button type="button" aria-expanded={filtersOpen} aria-controls="mod-filters" onclick={() => { filtersOpen = !filtersOpen; }}>
        Filters{#if active}<span class="count">{active}<span class="sr"> in use</span></span>{/if}</button>
    </div>
    {#if filtersOpen}<div class="filters" id="mod-filters">{@render filters()}</div>{/if}
  </div>
{:else}
<div class="catalog-controls">
  <label>
    Search mods
    <input
      type="search"
      bind:value={query}
      placeholder="Name, author, description…"
    />
  </label>
  {@render filters()}
</div>
{/if}
{#if error}<ErrorNote
    title="Could not load the mods"
    text={installed.length ? `${error}\nYou can still remove mods; adding and updating them needs the list.` : error}
    onretry={load}
  />
{:else if !loaded}<ModSkeletons text="Loading the mods…" />
{:else if !available.length}<p class="empty small muted" role="status">
    No mods available.
  </p>
{/if}
{#if available.length && (!onselect || filtered)}
  <div class="list-head">
    <span class="chip" aria-live="polite">
      <Icon name="filter" size={16} /> Showing {visible.length} of {available.length}
      mods
    </span>
    {#if filtered}
      <button type="button" class="tool" onclick={resetFilters}>
        <Icon name="refresh" size={16} /> Reset filters
      </button>
    {/if}
  </div>
{/if}
{#if available.length && !visible.length}<p
    class="empty small muted"
    role="status"
  >
    No mods match these filters.
  </p>{/if}
{#snippet card(item: ListedMod)}
  {@const id = item.mod.id}
  {@const own = installedMod(id)}
  {@const shown = shownBuild(item)}
  {@const info = detailsOf(item, shown.build)}
  {@const listing = item.kind === "remote" ? item.mod : undefined}
  {@const release = shown.build === "release" ? listing : undefined}
  {@const versions = listing ? versionsFor(listing) : []}
  {@const key = listing ? modSelectionKey(listing) : ""}
  {@const isOn = !!onselect && staysOn(id, installed, lines)}
  {@const shownPlatforms = releasePlatforms(listing?.manifest)}
  {@const fittingPlatforms = shownPlatforms.filter((platform) => wantedPlatforms.includes(platform))}
  {@const chosenPlatform = !offline || !listing ? undefined
    : shownPlatforms.includes(chosenPlatforms[key]) && (!wantedPlatforms.length || wantedPlatforms.includes(chosenPlatforms[key]))
      ? chosenPlatforms[key] : fittingPlatforms[0] ?? shownPlatforms[0]}
  {@const offered = (offline ? platformOptions(versions) : [])
    .filter(({ value }) => !wantedPlatforms.length || wantedPlatforms.includes(value))}
  <AvailableMod
    {id}
    manifest={shown.manifest}
    version={own?.version ?? shown.manifest?.version}
    local={shown.build === "checkout" || (shown.build === "installed" && !!own?.local)}
    images={release ? listingImages(picturedRelease(release, versions))
      : shown.build === "installed" && own?.release ? [...installedImages(own),
        ...listing?.source.url === own.release.identity.source ? listingImages(picturedRelease(listing, versions)) : []] : []}
    platformBadges={offline}
    platforms={offered.length > 1 ? offered : []}
    platform={chosenPlatform}
    onplatform={(platform) => {
      if (!listing) return;
      keepFocus(item, "platform");
      chosenPlatforms = { ...chosenPlatforms, [key]: platform };
      const mod = releaseForPlatform(versions, platform, listing.tag);
      if (mod) chooseVersion(mod);
    }}
    source={release?.source}
    tag={release?.tag}
    stars={listing?.stars}
    downloads={listing?.downloads}
    attestations={release?.attestations?.length}
    trust={release?.trust}
    origin={release && sourceLabel(release) || undefined}
    replaces={release && replacedOwner(release, installed) || undefined}
    builtIn={builtIn.has(id)}
    versions={onselect ? [] : optionsOf(item, chosenPlatform)}
    versionValue={chosenOption(item)}
    onversion={(variant) => {
      keepFocus(item, "version");
      chooseBuild(item, variant);
    }}
    places={onselect && listing ? repositoriesOf(id).length : 1}
    repositories={!onselect && listing ? repositoriesOf(id) : []}
    repository={shown.build === "installed" && own?.release ? own.release.identity.source : listing?.source.url}
    onrepository={(url) => chooseRepository(item, url)}
    detailHref={shown.manifest && info.href}
    ondetails={shown.manifest && (() => openDetails(item))}
    yanked={release?.yanked}
    on={isOn}
    outcome={onselect && cardOutcome(id, installed, lines)}
    note={noteOf(item)}
    {disabled}
    locked={switchLocked(item, isOn)}
    onselect={onselect && (() => toggleItem(item))}
    onopen={own && !own.incompatible && onopen ? () => onopen(id) : undefined}
  >
    {#if listing && isOn && release && selectedVariants[key] && selectedVariants[key] !== modVariantKey(listing)}
      <ErrorNote
        title="Version unavailable"
        text="Selected release variant is no longer available or compatible. Select another version."
      />
      <button
        type="button"
        {disabled}
        onclick={() => chooseVersion(listing)}
      >
        <Icon name="refresh" size={16} /> Use {listing.tag}
      </button>
    {/if}
  </AvailableMod>
{/snippet}
{#each sections as section (section.id)}
  <section class="group" class:chosen={!!onselect} aria-labelledby="mods-{section.id}">
    <h3 id="mods-{section.id}" class:untrusted={section.id === "untrusted"}>{section.title}{onselect ? "" : ` (${section.items.length})`}</h3>
    {#if section.id === "untrusted"}<p class="small muted">
        Not built in the {TRUST_POLICY.org} organization or trusted by maintainers.{app.allowUntrusted
          ? " Shown because untrusted mods are allowed in Developer settings." : ""}
      </p>{/if}
    <ul class="mods">
      {#each section.items as item (itemKey(item))}
        <li data-card={encodeURIComponent(itemKey(item))}>{@render card(item)}</li>
      {/each}
    </ul>
  </section>
{/each}
{#snippet places()}
  {@const own = detailed && installedMod(detailed.mod.id)}
  {@const options = detailed?.kind === "remote" && !builtIn.has(detailed.mod.id) ? repositoriesOf(detailed.mod.id) : []}
  {#if detailed?.kind === "remote" && options.length > 1}
    <div class="offers">
      <ChoiceList title="Offered in {options.length} places" name="repository" {options} {disabled}
        text={localActive(detailed.mod.id) ? "This changes which versions are listed. The local build stays until you choose one of them." : "Only one of them can be on your goggles."}
        value={shownBuild(detailed).build === "installed" && own?.release ? own.release.identity.source : detailed.mod.source.url}
        onchange={(url) => { if (detailed) chooseRepository(detailed, url); }} />
    </div>
  {/if}
{/snippet}
{#snippet outcomeBar()}
  {#if detailed && builtIn.has(detailed.mod.id)}
    <div class="outcome-bar"><p class="state" role="status"><strong>Part of tinkerglass</strong> <span class="muted">Nothing to install</span></p></div>
  {:else if detailed}
    {@const item = detailed}
    {@const outcome = cardOutcome(item.mod.id, installed, lines)}
    {@const options = optionsOf(item)}
    {#if versionsOpen}
      <div class="versions" id="mod-versions">
        <ChoiceList title="Choose a version" name="version"
          text={outcome?.tone === "older" ? `${nameOf(item)} then stays on this version until you choose to update it. Settings the older version doesn't know are ignored.`
            : "An older version stays until you choose to update it."}
          options={options.map(versionRow)} {disabled} value={chosenOption(item)}
          onchange={(variant) => { chooseBuild(item, variant); versionsOpen = false; versionsButton?.focus(); }} />
      </div>
    {/if}
    {@const note = noteOf(item)}
    {@const on = staysOn(item.mod.id, installed, lines)}
    <div class="outcome-bar">
      <div class="state">
      <p role="status"><strong class={outcome?.tone}>{outcome?.label ?? (installedMod(item.mod.id) ? "Installed" : "Not installed")}</strong>
        <span class="muted">{note?.text ?? ""}</span></p>
      {#if note?.label}<button type="button" class="link" {disabled} onclick={note.action}>{note.label}</button>{/if}
      {#if options.length > 1}
        <button type="button" class="link" bind:this={versionsButton} aria-expanded={versionsOpen} aria-controls="mod-versions"
          onclick={() => { if (versionsOpen) versionsOpen = false; else void showVersions(); }}>{versionsOpen ? "Hide versions" : "Other versions"}</button>
      {/if}
      </div>
      <div class="do">
        {#if onopen && installedMod(item.mod.id) && !installedMod(item.mod.id)?.incompatible}
          <button type="button" onclick={() => onopen(item.mod.id)}>Open <Icon name="arrow" size={16} /></button>
        {/if}
        <label class="switch">On your goggles
          <input type="checkbox" role="switch" checked={on} disabled={disabled || switchLocked(item, on)}
            onchange={(event) => { const box = event.currentTarget; toggleItem(item); void tick().then(() => { box.checked = staysOn(item.mod.id, installed, lines); }); }} /></label>
      </div>
    </div>
  {/if}
{/snippet}
{#if details && detailsTarget}
  <ModDetailDialog id={details.id} target={detailsTarget} {pictures} manifest={detailed && shownBuild(detailed).manifest} version={installedMod(details.id)?.version} top={onselect && places} footer={onselect && outcomeBar} onclose={() => {
    // the choice may have drawn its card anew
    if (detailed) keepFocus(detailed, "on");
    details = null;
  }} />
{/if}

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
    font-size: 15px;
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
    .catalog-controls input,
    .catalog-controls select {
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
  @media (max-width: 700px) {
    .catalog-controls {
      grid-auto-flow: row;
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .catalog-controls label:first-child {
      grid-column: 1 / -1;
    }
    .catalog-controls input,
    .catalog-controls select {
      font-size: 16px;
    }
  }
  .mods {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 16px;
    grid-template-columns: repeat(auto-fill, minmax(min(290px, 100%), 1fr));
  }
  .mods > li {
    min-width: 0;
  }
  .group {
    display: grid;
    gap: 10px;
    min-width: 0;
  }
  .group h3 {
    font-size: 17px;
  }
  .find {
    display: grid;
    gap: 10px;
  }
  .search {
    display: flex;
    gap: 8px;
  }
  .search input {
    flex: 1;
    min-width: 0;
    padding-inline: 12px;
    font-size: 16px;
  }
  .search .count {
    min-width: 20px;
    padding: 0 6px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-ink);
    font-size: 12.5px;
    line-height: 20px;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
  }
  .filters > :global(*) {
    flex: 1 1 150px;
  }
  .filters label {
    display: grid;
    gap: 4px;
    font-size: 13.5px;
    font-weight: 620;
  }
  .filters select {
    width: 100%;
    font-size: 16px;
    font-weight: 400;
  }
  .filters :global(.multi) {
    gap: 4px;
  }
  .filters :global(.multi .name) {
    font-size: 13.5px;
  }
  .filters :global(.multi .trigger) {
    height: 44px;
    padding: 0 14px 0 12px;
    font-size: 16px;
  }
  .chosen {
    gap: 8px;
  }
  .chosen h3 {
    font-weight: 700;
    line-height: 1.5;
    letter-spacing: normal;
  }
  .chosen .mods {
    grid-template-columns: repeat(auto-fill, minmax(min(258px, 100%), 1fr));
  }
  .group h3.untrusted {
    color: var(--bad);
  }
  .versions {
    flex: none;
    max-height: 58%;
    overflow-y: auto;
    box-sizing: border-box;
    padding: 16px 24px 14px;
    border-top: 1px solid var(--line-strong);
    background: var(--bg);
  }
  .outcome-bar {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 20px;
    padding: 14px 24px;
    line-height: 1.5;
    border-top: 1px solid var(--line-strong);
    background: var(--surface);
    font-size: 14.5px;
  }
  .outcome-bar strong {
    font-weight: 680;
  }
  .state,
  .do {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 14px;
    min-width: 0;
  }
  .state .link {
    margin: -10px 0;
    padding-inline: 0;
    font-size: 13.5px;
  }
  .do {
    gap: 10px 20px;
    font-size: 15px;
  }
  .do label {
    min-height: 44px;
    font-weight: 650;
  }
  .offers {
    margin: 18px 24px;
    padding: 14px 16px 6px;
    border: 1px solid var(--line-strong);
    border-radius: 12px;
  }
  .add {
    color: var(--accent);
  }
  .remove {
    color: var(--bad);
  }
  .change {
    color: var(--accent-2);
  }
  .older {
    color: var(--warn);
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
</style>
