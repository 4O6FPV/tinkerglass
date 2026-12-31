<script lang="ts">
  // "When you apply": what the selection changes, then the review of the prepared plan, in one panel.
  import { tick } from "svelte";
  import { app, type MarketplacePreview } from "#web/app.svelte.ts";
  import { pendingText, type PendingLine } from "#web/pending.ts";
  import { modIcon } from "#web/mod-icons.ts";
  import ErrorNote from "./ErrorNote.svelte";
  import Icon from "./Icon.svelte";
  import InstallSpace from "./InstallSpace.svelte";
  import ModReview from "./ModReview.svelte";
  import UsbClaimNote from "./UsbClaimNote.svelte";
  import UsbHeld from "./UsbHeld.svelte";

  let { lines, kept, preview, localIds, canReset, locked, unready, error, ondismiss, onreview, onreset, oncancel, oninstall, onback }: {
    lines: PendingLine[];
    /** the installed mods that stay as they are */
    kept: { id: string; name: string }[];
    /** the prepared plan: the panel shows its review */
    preview: MarketplacePreview | null;
    localIds: string[];
    canReset: boolean;
    locked: boolean;
    /** the installed mods are not read (yet) */
    unready: boolean;
    error: string;
    ondismiss: () => void;
    onreview: () => void;
    onreset: () => void;
    /** leaves the page; not on a first install, which has nowhere to go back to */
    oncancel?: () => void;
    oninstall: () => void;
    onback: () => void;
  } = $props();
  const SIGNS = { add: "plus", remove: "minus", change: "up", older: "down" } as const;
  const toneOf = ({ action }: PendingLine): keyof typeof SIGNS => action === "remove" ? "remove" : action === "downgrade" ? "older"
    : action === "add" || action === "install" || action === "file" ? "add" : "change";
  let heading = $state<HTMLElement>();
  $effect(() => { if (preview) heading?.focus(); });
  /** The pressed button goes away or is disabled: the focus moves to the heading. */
  async function run(action: () => void) {
    action();
    await tick();
    heading?.focus();
  }
</script>

<aside class="card panel" aria-labelledby="pending-heading">
  <h2 id="pending-heading" tabindex="-1" bind:this={heading}>{preview ? "Review changes" : "When you apply"}</h2>
  {#if preview}
    {#if preview.downgrade}
      <p class="note warn" role="alert">
        Platform downgrade: {preview.downgrade.from} → {preview.downgrade.to}.
        Review the retained mods before installing.
      </p>
    {/if}
    <ModReview
      prepared={preview.prepared}
      {localIds}
      trustedIds={preview.trustedIds}
      currentVersion={preview.snapshot?.version ?? null}
      downgrade={!!preview.downgrade}
    />
    <InstallSpace plan={preview.prepared.plan} />
    {#if preview.localBuild && preview.bootStart}<p class="note warn">
        Start at power-on stays on, so this local build also starts at the next power-on. To have a restart bring back
        the stock goggles, turn it off in the overview first.
      </p>{/if}
  {:else}
    <div aria-live="polite">
      {#if lines.length}
        <ul>
          {#each lines as line (`${line.kind}:${line.id}`)}
            <li class:remove={line.action === "remove"}>
              <span class="mark {toneOf(line)}"><Icon name={line.kind === "platform" ? "goggles" : line.kind === "file" ? "file" : modIcon(line.id)} />
                <span class="sign"><Icon name={SIGNS[toneOf(line)]} size={11} stroke={4} /></span></span>
              <span class="line"><strong>{line.name}</strong><span class="what">{pendingText(line)}</span></span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="muted">{unready ? "Your changes show here once the installed mods are read." : "No changes yet"}</p>
      {/if}
    </div>
    {#if lines.length && kept.length}
      <div class="kept"><span>No change</span>
        {#each kept as { id, name } (id)}<span class="mod"><Icon name={modIcon(id)} size={14} />{name}</span>{/each}</div>
    {/if}
  {/if}
  {#if preview || lines.length}
    <p class="small muted restart">
      {app.status?.installed ? "tinkerglass restarts once. Your settings are kept." : "The goggles' menu restarts once."}
    </p>
  {/if}
  {#if preview}
    <div class="row">
      <button class={preview.downgrade ? "danger" : "primary"} onclick={oninstall} disabled={locked}>
        {preview.downgrade ? "Downgrade permanently" : "Install"}
      </button>
      <button class="ghost" onclick={() => run(onback)} disabled={locked}>Cancel</button>
    </div>
  {:else}
    <button class="primary" onclick={onreview} disabled={locked || unready}>Review</button>
    <div class="row">
      <button class="ghost" onclick={() => run(onreset)} disabled={locked || !canReset}>Reset</button>
      {#if oncancel}<button class="ghost" onclick={oncancel} disabled={locked}>Cancel</button>{/if}
    </div>
  {/if}
  {#if error}<ErrorNote title="Could not prepare the review" text={error} {ondismiss} scroll />{/if}
  {#if app.claimError !== null}<UsbClaimNote scroll />{/if}
  {#if app.error}<ErrorNote
      text={app.error}
      report
      ondismiss={() => {
        app.error = null;
      }}
      scroll
    ><UsbHeld /></ErrorNote>{/if}
</aside>

<style>
  .panel { overflow-wrap: anywhere; }
  h2 { font-size: 18px; font-weight: 700; line-height: 1.3; letter-spacing: normal; scroll-margin-top: calc(var(--banners, 0px) + 16px); }
  h2:focus:not(:focus-visible) { outline: none; }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
  li { display: flex; align-items: center; gap: 12px; }
  .line { min-width: 0; line-height: 1.35; }
  .line > * { display: block; }
  .line strong { font-weight: 660; }
  .what { color: var(--muted); font-size: 13.5px; font-variant-numeric: tabular-nums; }
  .mark { --tone: var(--accent); --soft: var(--accent-soft); position: relative; flex: none; display: grid; place-items: center;
    width: 40px; height: 40px; border-radius: 12px; background: var(--soft); color: var(--tone); }
  .mark.remove { --tone: var(--bad); --soft: var(--bad-soft); }
  .mark.change { --tone: var(--accent-2); --soft: color-mix(in srgb, var(--accent-2) 13%, var(--surface)); }
  .mark.older { --tone: var(--warn); --soft: var(--warn-soft); }
  .sign { position: absolute; right: -5px; bottom: -5px; display: grid; place-items: center; width: 19px; height: 19px;
    border: 2px solid var(--surface); border-radius: 50%; background: var(--tone); color: var(--surface); }
  .kept { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--muted); font-size: 13.5px; }
  .kept > :first-child { margin-right: 2px; }
  .kept .mod { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--surface-2);
    color: var(--ink); font-weight: 600; }
  .restart { padding-top: 12px; border-top: 1px solid var(--line); }
  .row { justify-content: center; }
  @media (min-width: 900px) {
    .panel { position: sticky; top: calc(var(--banners, 0px) + 16px); padding: 18px; max-height: calc(100vh - var(--banners, 0px) - 32px); overflow-y: auto; }
    /* the desktop app scrolls the page below its header and banners, not under them */
    :global(html[data-desktop]) .panel { top: 16px; }
  }
</style>
