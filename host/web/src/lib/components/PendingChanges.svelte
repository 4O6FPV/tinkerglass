<script lang="ts">
  // "When you apply": what the selection changes. Apply runs the full check first; what it finds beyond this list
  // is shown here and asked about before anything is installed.
  // Beside the mods where there is room; else a sheet over them, which a bar at the bottom opens. Only the button in
  // the panel applies, never the bar: the list and its warnings must have been on screen.
  import { tick, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { app, type MarketplacePreview } from "#web/app.svelte.ts";
  import { reviewWarnings, type ModWarnings, type NamedMod } from "#web/mod-review.ts";
  import type { Fix, Problem } from "#web/requirements.ts";
  import { pendingText, type Finding, type PendingLine } from "#web/pending.ts";
  import { modIcon } from "#web/mod-icons.ts";
  import { avoidedText, type Avoided } from "#web/without.ts";
  import ApplyWithout from "./ApplyWithout.svelte";
  import ChangeSize from "./ChangeSize.svelte";
  import ErrorNote from "./ErrorNote.svelte";
  import ExperimentalWarning from "./ExperimentalWarning.svelte";
  import Icon from "./Icon.svelte";
  import InstallSpace from "./InstallSpace.svelte";
  import ModReview from "./ModReview.svelte";
  import UsbClaimNote from "./UsbClaimNote.svelte";
  import UsbHeld from "./UsbHeld.svelte";

  let { lines, kept, download, problems, blocked, onfix, warnings, preview, found, checking, localIds, canReset, locked, unready, error, avoided, arrived, onwithout, ondismiss, onapply, onreset, onconfirm, onback }: {
    lines: PendingLine[];
    /** the installed mods that stay as they are */
    kept: NamedMod[];
    /** what Apply downloads, in bytes; null: not known */
    download: number | null;
    /** mods that are missing, or cannot be together; `blocked`: the check would refuse them */
    problems: Problem[];
    blocked: boolean;
    onfix: (fix: Fix) => void;
    /** known before the check */
    warnings: ModWarnings;
    /** the checked plan, when it has to be asked about */
    preview: MarketplacePreview | null;
    found: Finding[];
    checking: boolean;
    localIds: string[];
    canReset: boolean;
    locked: boolean;
    /** the installed mods are not read (yet) */
    unready: boolean;
    error: string;
    /** the mod switched off after it stopped tinkerglass; `on`: the user switched it on again */
    avoided: (Avoided & { on: boolean }) | null;
    /** it was switched off just now: the sheet opens to say so */
    arrived: boolean;
    onwithout: (mod: NamedMod) => void;
    ondismiss: () => void;
    onapply: () => void;
    onreset: () => void;
    onconfirm: () => void;
    onback: () => void;
  } = $props();
  let heading = $state<HTMLElement>();
  $effect(() => { if (preview) heading?.focus(); });
  /** The pressed button goes away or is disabled: the focus moves to the heading. */
  async function run(action: () => void) {
    action();
    await tick();
    heading?.focus();
  }
  const about = $derived(preview ? reviewWarnings(preview.prepared, preview.trustedIds) : warnings);
  const unlisted = $derived(found.filter(({ kind }) => kind === "change"));
  const incoming = $derived(lines.filter((line) => line.source));
  const SIGNS = { add: "plus", remove: "minus", change: "up", older: "down" } as const;
  const toneOf = ({ action }: PendingLine): keyof typeof SIGNS => action === "remove" ? "remove" : action === "downgrade" ? "older"
    : action === "add" || action === "install" || action === "file" ? "add" : "change";
  const names = (mods: NamedMod[]) => mods.map(({ name }) => name).join(", ").replace(/, ([^,]*)$/, " and $1");
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  const mods = $derived(lines.filter(({ kind }) => kind !== "platform").length);
  const applyLabel = $derived(checking ? "Checking…" : !app.status?.installed ? mods ? `Install ${count(mods, "mod")}` : "Install"
    : !lines.length ? "Apply changes" : `Apply ${count(lines.length, "change")}`);

  // the notes about trust scroll behind the buttons in a long panel
  let notes = $state<HTMLElement>();
  let foot = $state<HTMLElement>();
  let notesHidden = $state(false);
  function lookForNotes() {
    notesHidden = !!notes && !!foot && notes.offsetHeight > 0 && notes.getBoundingClientRect().bottom > foot.getBoundingClientRect().top + 1;
  }
  $effect(() => { void [lines, about, preview, kept, problems, open]; void tick().then(lookForNotes); });

  // the same width as in the styles here and in MarketplaceInstall
  const beside = new MediaQuery("min-width: 900px", true);
  let sheet = $state<HTMLDialogElement>();
  let open = $state(false);
  const failed = $derived(!!error || !!app.error || app.claimError !== null);
  const bar = $derived(checking || !!preview || failed || !!avoided || lines.length > 0 || problems.length > 0 || (!app.status?.installed && !unready));
  /** "Add 2, update 1" */
  const tally = $derived((["add", "change", "older", "remove"] as const).flatMap((tone) => {
    const n = lines.filter((line) => toneOf(line) === tone).length;
    return n ? [`${{ add: "add", change: "update", older: "downgrade", remove: "remove" }[tone]} ${n}`] : [];
  }).join(", ").replace(/^./, (c) => c.toUpperCase()));
  const summary = $derived(checking ? "Checking…" : preview ? "Check before applying" : failed ? "Something went wrong"
    : [problems.length ? count(problems.length, "problem") : "", tally].filter(Boolean).join(" · ")
      || (app.status?.installed ? "No changes" : "Ready to install"));
  async function openSheet() {
    if (!sheet || sheet.open) return;
    // before its content: a note scrolls itself into view when it appears
    sheet.showModal();
    open = true;
    await tick();
    heading?.focus({ preventScroll: true });
  }
  function closed() {
    // the event comes later than the closing: the sheet may have been opened again
    if (sheet?.open) return;
    open = false;
    if (preview && !locked) onback();
  }
  // each on its own: one that is still there does not keep the next from opening the sheet
  for (const stops of [() => preview, () => error, () => app.error, () => app.claimError !== null, () => arrived])
    $effect(() => { if (sheet && stops()) void untrack(openSheet); });
  // nothing left to show, or the firmware question, which is not in the top layer and would be behind the sheet
  $effect(() => { if (!bar || app.fwQuestion) sheet?.close(); });
  $effect(() => { if (beside.current) open = false; });
</script>

<svelte:window onresize={lookForNotes} />

{#snippet trustNotes()}
  <div class="trust" bind:this={notes}>
  {#if about.experimental.length}
    <div class="note warn" role={preview ? "alert" : undefined}>
      <Icon name="alert" />
      <span>{names(about.experimental)} {about.experimental.length === 1 ? "is" : "are"} marked experimental and may behave unexpectedly.</span>
    </div>
  {/if}
  {#if about.untrusted.length}
    <div class="note warn" role={preview ? "alert" : undefined}>
      <Icon name="shield" />
      <span>{names(about.untrusted)} {about.untrusted.length === 1 ? "does" : "do"} not come from the tinkerglass organization or a maintainer. Review their sources; mods run with device privileges.</span>
    </div>
  {/if}
  </div>
{/snippet}

{#snippet restarts()}
  <p class="small muted center"><Icon name="refresh" size={15} />
    {app.status?.installed ? "Restarts once. Settings are kept." : "The goggles' menu restarts once."}</p>
{/snippet}

{#snippet panel()}
  <h2 id="pending-heading" tabindex="-1" bind:this={heading}>{preview ? "Check before applying" : lines.length || unready || problems.length || !app.status?.installed ? "When you apply" : "No changes yet"}</h2>
  {#if preview}
    <p class="muted">Nothing is installed yet.{found.length ? " The check found something the list did not show." : ""}</p>
    {#if unlisted.length}
      <div class="note warn" role="alert">
        <strong>Different from the list</strong>
        <ul class="found">{#each unlisted as { text }}<li>{text}</li>{/each}</ul>
      </div>
    {/if}
    {#if preview.downgrade}
      <p class="note warn" role="alert">
        Platform downgrade: {preview.downgrade.from} → {preview.downgrade.to}.
        Review the retained mods before installing.
      </p>
    {/if}
    {@render trustNotes()}
    {#each preview.prepared.plan.warnings as warning}
      <p class="note warn" role="alert">{warning}</p>
    {/each}
    {#if preview.localBuild && preview.bootStart}<p class="note warn" role="alert">
        Start at power-on stays on, so this local build also starts at the next power-on. To have a restart bring back
        the stock goggles, turn it off in the overview first.
      </p>{/if}
    {#each found.filter(({ kind }) => kind === "space") as { text }}
      <p class="note warn" role="alert">{text}</p>
    {/each}
    <ModReview
      prepared={preview.prepared}
      {localIds}
      currentVersion={preview.snapshot?.version ?? null}
      downgrade={!!preview.downgrade}
    />
    <InstallSpace plan={preview.prepared.plan} />
  {:else}
    <div aria-live="polite" class="avoided">
      {#if avoided}
        <div class="note warn">
          <Icon name="alert" />
          <strong>{avoided.name} most likely stopped tinkerglass last time</strong>
          <span>{avoidedText(avoided, avoided.on)}</span>
        </div>
      {/if}
    </div>
    <div aria-live="polite">
      {#if lines.length}
        <ul>
          {#each lines as line (`${line.kind}:${line.id}`)}
            <li>
              <span class="mark {toneOf(line)}"><Icon name={line.kind === "platform" ? "goggles" : line.kind === "file" ? "file" : modIcon(line.id)} />
                <span class="sign"><Icon name={SIGNS[toneOf(line)]} size={11} stroke={4} /></span></span>
              <span class="line"><strong>{line.name}</strong><span class="what">{pendingText(line)}</span></span>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="muted">{unready ? "Your changes show here once the mods on your goggles are read." : "Switch a mod on to add it, or off to remove it."}</p>
      {/if}
    </div>
    {#if lines.length && kept.length}
      <div class="kept"><span>No change</span>
        {#each kept as { id, name } (id)}<span class="mod"><Icon name={modIcon(id)} size={14} />{name}</span>{/each}</div>
    {/if}
    <div class="problems" role="alert">
      {#each problems as { key, title, text, fixes } (key)}
        <div class="problem" class:warn={!blocked}>
          <span><strong>{title}</strong> {text}</span>
          {#if fixes.length}<div class="fixes">
            {#each fixes as fix (fix.label)}<button type="button" onclick={() => run(() => onfix(fix))} disabled={locked}>{fix.label}</button>{/each}
          </div>{/if}
        </div>
      {/each}
    </div>
    {#if !app.status?.installed}<ExperimentalWarning short />{/if}
    {#if lines.length}
      {@render trustNotes()}
      {#if incoming.some((line) => line.declares?.length)}
        <details>
          <summary>What the new versions do on the goggles</summary>
          {#each incoming.filter((line) => line.declares?.length) as line (line.id)}
            <div class="item"><strong>{line.name}</strong><ul>{#each line.declares ?? [] as text}<li>{text}</li>{/each}</ul></div>
          {/each}
        </details>
      {/if}
      {#if incoming.length}
        <details>
          <summary>Where they come from</summary>
          {#each incoming as { id, name, source } (id)}
            <div class="item">
              <strong>{name}</strong>
              <span>{source?.kind === "release" ? `${source.url.replace("https://", "")}, ${source.tag}`
                : source?.kind === "local" ? "Local checkout" : "ZIP file on this computer"}</span>
              {#if source?.sha256}<code>SHA-256 {source.sha256}</code>{/if}
            </div>
          {/each}
        </details>
      {/if}
    {/if}
  {/if}
  {#if error}<ErrorNote title="Could not check the changes" text={error} {ondismiss} scroll />{/if}
  {#if app.claimError !== null}<UsbClaimNote scroll />{/if}
  {#if app.error}<ErrorNote
      text={app.error}
      report
      ondismiss={() => {
        app.error = null;
      }}
      scroll
    ><UsbHeld />
      {#if app.failed?.suspect}<div class="row"><ApplyWithout mod={app.failed.suspect} disabled={locked || unready}
        onclick={(mod) => run(() => onwithout(mod))} /></div>{/if}
    </ErrorNote>{/if}
  <div class="foot" bind:this={foot}>
    {#if !preview && lines.length}<ChangeSize bytes={download} />{/if}
    <!-- the full notes may be scrolled away: who is concerned then shows beside the button -->
    {#if notesHidden && (preview || lines.length) && (about.untrusted.length || about.experimental.length)}
      <p class="small caution">
        {#if about.untrusted.length}<span>Third-party: {names(about.untrusted)}</span>{/if}
        {#if about.experimental.length}<span>Experimental: {names(about.experimental)}</span>{/if}
      </p>
    {/if}
    {#if preview}
      {@render restarts()}
      <div class="row">
        <button class={preview.downgrade ? "danger" : "primary"} onclick={onconfirm} disabled={locked}>
          {preview.downgrade ? "Downgrade permanently" : "Apply anyway"}
        </button>
        <button class="ghost" onclick={() => run(onback)} disabled={locked}>Back</button>
      </div>
    {:else}
      <!-- a first install has something to do even where the list cannot say what (tinkerglass' build is not loaded) -->
      <button class="primary" onclick={() => run(onapply)} disabled={locked || unready || blocked || (!lines.length && !!app.status?.installed)}>{applyLabel}</button>
      <p class="small muted center" role="status">{checking ? "Downloading and checking the mods before anything is installed."
        : blocked ? "Solve the problems above first." : ""}</p>
      {#if lines.length && !checking && !blocked}{@render restarts()}{/if}
      <div class="row">
        <button class="ghost wide" onclick={() => run(onreset)} disabled={locked || !canReset}>Reset</button>
      </div>
    {/if}
  </div>
{/snippet}

{#if beside.current}
  <aside class="card panel" aria-labelledby="pending-heading" onscroll={lookForNotes}>{@render panel()}</aside>
{:else}
  {#if bar}
    <div class="apply-bar" class:bad={blocked || failed} class:warn={!!preview || problems.length > 0}>
      <p role="status">{summary}</p>
      <button type="button" class="primary" aria-haspopup="dialog" onclick={openSheet}>{lines.length && !preview && !failed && !problems.length ? `See ${count(lines.length, "change")}` : "Review"}</button>
    </div>
  {/if}
  <!-- a click on the backdrop lands on the dialog element itself, not on its content -->
  <dialog class="apply-sheet" bind:this={sheet} aria-labelledby="pending-heading" onclose={closed}
    onclick={(e) => { if (e.target === sheet) sheet?.close(); }}>
    {#if open}
      <button type="button" class="close" aria-label="Close" onclick={() => sheet?.close()}><Icon name="close" size={18} /></button>
      <div class="panel" onscroll={lookForNotes}>{@render panel()}</div>
    {/if}
  </dialog>
{/if}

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
  .found { margin: 0; padding-left: 18px; gap: 4px; list-style: disc; }
  .found li { display: list-item; }
  details { font-size: 14px; }
  summary { padding: 6px 0; color: var(--muted); font-size: 13.5px; }
  .kept { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; color: var(--muted); font-size: 13.5px; }
  .kept > :first-child { margin-right: 2px; }
  .kept .mod { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--surface-2);
    color: var(--ink); font-weight: 600; }
  .trust { display: grid; gap: 14px; }
  .trust:empty { display: none; }
  .panel :global(.note) { padding: 12px; border-radius: 12px; font-size: 14px; line-height: 1.45; row-gap: 0; }
  .panel :global(.note > svg) { width: 18px; }
  .item { display: grid; gap: 2px; padding-top: 8px; color: var(--muted); }
  .item strong { color: var(--ink); }
  .item ul { padding-left: 18px; gap: 2px; list-style: disc; }
  .item li { display: list-item; }
  .item code { font-size: 12.5px; }
  .problems { display: grid; gap: 14px; }
  .problem { display: grid; gap: 10px; padding: 14px; border-radius: 12px; background: var(--bad-soft); font-size: 14.5px; line-height: 1.45; }
  .problem.warn { background: var(--warn-soft); }
  .fixes { display: grid; gap: 8px; }
  .fixes button { line-height: 1.3; }
  [role="status"]:empty, .problems:empty, .avoided:empty { display: none; }
  .caution { display: grid; color: var(--warn); font-weight: 600; }
  .foot { display: grid; gap: 8px; padding-top: 12px; border-top: 1px solid var(--line); }
  .foot .primary { min-height: 50px; font-size: 16px; }
  .center { display: flex; justify-content: center; align-items: center; gap: 6px; text-align: center; }
  .row { justify-content: center; }
  .wide { flex: 1; }
  .apply-bar { position: fixed; inset: auto 0 0; z-index: 5; display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px max(16px, env(safe-area-inset-right, 0px)) calc(10px + env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px));
    background: var(--surface); border-top: 1px solid var(--line-strong); box-shadow: var(--shadow-lg); }
  .apply-bar p { color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; }
  .apply-bar.warn p { color: var(--warn); font-weight: 650; }
  .apply-bar.bad p { color: var(--bad); font-weight: 650; }
  /* the whole bar opens the sheet */
  .apply-bar button { min-height: 44px; }
  .apply-bar button::after { content: ""; position: absolute; inset: 0; }
  /* the end of the page, the focused control and the update notice stay above the bar */
  :global(:root:has(.apply-bar)) { --apply-bar: calc(65px + env(safe-area-inset-bottom, 0px)); scroll-padding-bottom: var(--apply-bar); }
  :global(body:has(.apply-bar)) { padding-bottom: var(--apply-bar); }
  :global(html:has(.apply-sheet[open])), :global(html[data-desktop]:has(.apply-sheet[open]) main) { overflow: hidden; }
  .apply-sheet { inset: auto 0 0; width: 100%; max-width: none; max-height: calc(100dvh - 40px); margin: 0; padding: 0; overflow: hidden;
    border: none; border-radius: 16px 16px 0 0; background: var(--surface); color: inherit; box-shadow: var(--shadow-lg); }
  .apply-sheet[open] { display: flex; flex-direction: column; }
  .apply-sheet::backdrop { background: color-mix(in srgb, var(--bg) 60%, rgb(0 0 0 / 0.35)); backdrop-filter: blur(3px); }
  /* max-content: a note clips its overflow, and a row that may shrink would cut its text */
  .apply-sheet .panel { display: grid; grid-template-columns: minmax(0, 1fr); grid-auto-rows: max-content; gap: 14px; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
    padding: 18px 18px 0; scroll-padding-bottom: 260px; }
  .apply-sheet h2 { padding-right: 44px; }
  h2[tabindex="-1"]:focus { outline: none; }
  .apply-sheet .foot { position: sticky; bottom: 0; margin: 0 -18px; padding: 12px 18px calc(12px + env(safe-area-inset-bottom, 0px)); gap: 10px; background: var(--surface); }
  .close { position: absolute; top: 8px; right: 8px; z-index: 1; width: 44px; height: 44px; padding: 0; border-color: transparent; border-radius: 999px; }
  @media (min-width: 900px) {
    .panel { position: sticky; top: calc(var(--banners, 0px) + 16px); padding: 18px; max-height: calc(100vh - var(--banners, 0px) - 32px); overflow-y: auto; scroll-padding-bottom: 260px; }
    /* a long list scrolls behind the buttons */
    .foot { position: sticky; bottom: -18px; margin: 0 -18px -18px; padding: 0 18px 18px; border: 0; background: var(--surface); }
    .foot::before { content: ""; height: 1px; margin-bottom: 4px; background: var(--line); }
    /* the desktop app scrolls the page below its header and banners, not under them */
    :global(html[data-desktop]) .panel { top: 16px; }
  }
</style>
