<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import { authorNames, type Manifest } from "#core/mod/manifest.ts";
  import AuthorLinks from "./AuthorLinks.svelte";
  import type { ModSource } from "#core/mod/source.ts";
  import { isTrusted, type ModTrust } from "#core/mod/trust.ts";
  import type { VersionOption } from "#web/mod-catalog.ts";
  import type { CardOutcome } from "#web/pending.ts";
  import Icon from "./Icon.svelte";
  import { modIcon } from "#web/mod-icons.ts";
  import ModFacts from "./ModFacts.svelte";
  import ImageCarousel from "./ImageCarousel.svelte";
  import VersionSelect from "./VersionSelect.svelte";

  let { id, manifest, version, source, tag, versions = [], versionValue = "", onversion, repositories = [], repository = "", onrepository, stars = null, downloads = null, attestations = null, trust, origin, replaces, places = 1, yanked, local = false, on = false, outcome, note, disabled = false, locked = false, builtIn = false, onselect, onopen, detailHref, ondetails, children, platforms = [], platform = "", onplatform, platformBadges = false, images }: {
    /** screenshot URLs: a catalogue card, with a picture on top */
    images?: string[];
    platforms?: VersionOption[];
    platform?: string;
    onplatform?: (id: string) => void;
    platformBadges?: boolean;
    id: string;
    manifest?: Manifest;
    version?: string;
    source?: ModSource;
    tag?: string;
    versions?: VersionOption[];
    versionValue?: string;
    /** every repository that lists this mod; offered only when there is more than one */
    repositories?: VersionOption[];
    repository?: string;
    onrepository?: (url: string) => void;
    onversion?: (variant: string) => void;
    stars?: number | null;
    downloads?: number | null;
    attestations?: number | null;
    trust?: ModTrust;
    /** the repository's owner, when the name alone could mislead (sourceLabel) */
    origin?: string;
    /** the owner of the repository of an installed mod with this ID that installing this replaces */
    replaces?: string;
    /** how many repositories offer it, on a card of the installer */
    places?: number;
    yanked?: string;
    local?: boolean;
    /** the switch: the mod is on the goggles after Apply */
    on?: boolean;
    outcome?: CardOutcome;
    /** what there is to know about the installed version, and the button that changes it */
    note?: { text: string; label?: string; action?: () => void };
    disabled?: boolean;
    /** the switch alone cannot be used */
    locked?: boolean;
    /** part of tinkerglass now: there is nothing to choose */
    builtIn?: boolean;
    /** a card of the installer, with a switch */
    onselect?: () => void;
    /** shows the installed mod's page */
    onopen?: () => void;
    detailHref?: string;
    /** a plain click on the name shows the details in a dialog; a new tab or window opens `detailHref` */
    ondetails?: () => void;
    children?: Snippet;
  } = $props();

  const uid = $props.id();
  const icon = $derived(modIcon(id));
  const name = $derived(manifest?.name ?? id);
  const authors = $derived(manifest ? authorNames(manifest).join(", ") : "");
  const byline = $derived([version, authors && `by ${authors}`, places > 1 && `in ${places} places`].filter(Boolean).join(" · "));
</script>

<article class="available {outcome?.tone ?? ""}" class:pictured={!!images} class:chosen={!!onselect}>
  {#if images}
    <div class="picture">
      <ImageCarousel {images} {name} {icon} controls={!onselect} onopen={ondetails} />
      {#if outcome}<span class="outcome" id="{uid}-outcome">{outcome.label}</span>{/if}
    </div>
  {/if}
  <div class="body">
  <div class="top">
    {#if !images}<span class="mod-icon"><Icon name={icon} size={22} /></span>{/if}
    <div class="heading">
      <h3>{#if detailHref}<a href={detailHref} onclick={(e) => {
        if (!ondetails || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        ondetails();
      }}>{name}</a>{:else}{name}{/if}</h3>
      {#if onselect}{#if byline}<p class="byline short" title={byline}>{byline}</p>{/if}
      {:else if manifest?.authors?.length}<p class="byline">by <AuthorLinks authors={manifest.authors} /></p>{/if}
      {#if origin}<p class="origin" class:untrusted={!!trust && !isTrusted(trust)}>from {#if source}<a href={source.url} title={source.url}
        target="_blank" rel="noopener noreferrer">{origin}</a>{:else}<strong>{origin}</strong>{/if}</p>{/if}
    </div>
    {#if onselect && !builtIn}
      <label class="switch">
        <input type="checkbox" role="switch" name="on" checked={on} disabled={disabled || locked}
          onchange={(event) => { const box = event.currentTarget; onselect(); void tick().then(() => { box.checked = on; }); }}
          aria-label={manifest ? name : `${name} (${id})`} aria-describedby={[outcome && `${uid}-outcome`, locked && note && `${uid}-note`].filter(Boolean).join(" ") || undefined} />
      </label>
    {/if}
  </div>

  {#if manifest}<p class="summary" class:short={!!onselect}>{manifest.summary}</p>
  {:else}
    <p class="small muted">Mod details unavailable in the current bundle.</p>
    {#if version && !onselect}<div class="facts"><span class="fact">v{version}</span></div>{/if}
  {/if}

  {#if builtIn}<p class="note-line">Part of tinkerglass: nothing to install</p>{/if}
  {#if note}
    <p class="note-line" id="{uid}-note">{note.text}{#if note.label}
      <button type="button" class="link" {disabled} aria-label={`${note.label}: ${name}`} onclick={note.action}>{note.label}</button>{/if}</p>
  {/if}

  {#if replaces}
    <p class="replaces" role="note">
      <Icon name="alert" size={14} />
      Same mod ID as the installed one from {replaces}: installing this replaces it
    </p>
  {/if}

  {#if yanked !== undefined}<p class="yanked" role="alert">Yanked{yanked ? `: ${yanked}` : ""}</p>{/if}

  {#if manifest}
    <div class="meta">
    {#if repositories.length > 1}<VersionSelect label="Repository" name="repository" options={repositories} value={repository} onchange={onrepository} {disabled} />{/if}
    <VersionSelect label="Platform" name="platform" options={platforms} value={platform} onchange={onplatform} {disabled} />
    <VersionSelect options={versions} value={versionValue} onchange={onversion} {disabled} />
    <ModFacts {manifest} {source} {tag} {stars} {downloads} {attestations} {trust} {local} platforms={platformBadges} plain={!!onselect} />
    </div>
  {/if}

  {#if onopen}<div class="open"><button type="button" aria-label="Open {name} in My goggles" onclick={onopen}>Open <Icon name="arrow" size={16} /></button></div>{/if}

  {@render children?.()}
  </div>
</article>

<style>
  .available { --tone: transparent; min-width: 0; height: 100%; display: flex; flex-direction: column; border: 1px solid var(--line);
    border-radius: var(--r); background: var(--surface); box-shadow: 0 0 0 1px var(--tone), var(--shadow); overflow-wrap: anywhere;
    transition: border-color 0.15s, box-shadow 0.15s; }
  .available:hover { border-color: var(--line-strong); }
  .add { --tone: var(--accent); }
  .remove { --tone: var(--bad); }
  .change { --tone: var(--accent-2); }
  .older { --tone: var(--warn); }
  .add, .remove, .change, .older, .add:hover, .remove:hover, .change:hover, .older:hover { border-color: var(--tone); }
  .picture { position: relative; overflow: hidden; border-radius: calc(var(--r) - 1px) calc(var(--r) - 1px) 0 0; }
  .outcome { position: absolute; top: 10px; left: 10px; max-width: calc(100% - 20px); padding: 4px 10px; border-radius: 8px;
    background: var(--tone); color: var(--surface); font-size: 13.5px; font-weight: 680; line-height: 1.45; pointer-events: none; }
  .chosen { border: 0; box-shadow: 0 0 0 1px var(--line), var(--shadow); }
  .chosen:is(.add, .remove, .change, .older) { box-shadow: 0 0 0 2px var(--tone), var(--shadow); }
  .chosen .picture { border-radius: var(--r) var(--r) 0 0; }
  .body { flex: 1; display: flex; flex-direction: column; gap: 14px; padding: 20px; }
  .pictured .body { gap: 10px; padding: 14px 16px 16px; }
  .chosen .body { gap: 8px; }
  .open { padding-top: 6px; }
  .open button { padding: 0 14px; }
  .top { display: flex; align-items: flex-start; gap: 12px; }
  .mod-icon { display: grid; place-items: center; flex: none; width: 42px; height: 42px; border-radius: 12px;
    color: var(--accent); background: var(--accent-soft); }
  .heading { display: grid; gap: 4px; flex: 1; min-width: 0; }
  .pictured .heading { gap: 2px; }
  .chosen .heading { gap: 0; }
  .chosen h3 { font-weight: 700; letter-spacing: normal; }
  h3 { font-size: 17px; line-height: 1.3; }
  h3 a { color: inherit; text-decoration: none; }
  h3 a:hover { color: var(--accent); text-decoration: underline; }
  .summary { color: var(--muted); line-height: 1.5; }
  .pictured .summary { font-size: 14px; line-height: 1.45; }
  .summary.short { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
  .byline, .origin { color: var(--muted); font-size: 13.5px; line-height: 1.4; }
  .byline.short { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .origin.untrusted { color: var(--bad); }
  .origin a, .origin strong { color: inherit; font-weight: 600; text-decoration: none; }
  .origin a:hover { text-decoration: underline; }
  .note-line { display: flex; flex-wrap: wrap; align-items: center; column-gap: 10px; font-size: 13.5px; font-weight: 620; line-height: 1.45; font-variant-numeric: tabular-nums; }
  .note-line .link { display: inline-flex; font-size: inherit; font-weight: 650; text-decoration: underline; text-underline-offset: 2px; }
  .meta { display: grid; gap: 6px; margin-top: auto; }
  /* label beside its dropdown; touch screens keep the 44 px height of app.css */
  .meta :global(.version) { grid-template-columns: minmax(6.5em, auto) minmax(0, 1fr); align-items: center; gap: 8px; }
  .meta :global(.version select) { min-width: 0; padding-block: 4px; padding-left: 8px; border-radius: 8px; font-size: 13px; }
  .meta :global(.facts) { margin-top: 6px; }
  .chosen .meta :global(.facts) { margin-top: 4px; }
  .meta :global(.facts:not(:has(*))) { display: none; }
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .fact { padding: 4px 9px; border-radius: 6px; background: var(--surface-2); color: var(--muted); font-size: 12px; font-weight: 600; }
  .replaces { display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-radius: var(--r-sm); background: var(--warn-soft); color: var(--warn); font-size: 13px; font-weight: 600; }
  .replaces :global(svg) { flex: none; }
  .yanked { padding: 10px 12px; border-radius: var(--r-sm); background: var(--bad-soft); color: var(--bad); font-size: 13px; }
  @media (max-width: 600px) {
    .body { padding: 16px; }
  }
</style>
