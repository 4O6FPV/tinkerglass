<script lang="ts">
  // The desktop app's own settings (host/desktop answers): the tray icon, the window at start, the `tg` command, updates.
  import { onMount } from "svelte";
  import type { CliState, DesktopSettings, UpdateState } from "#core/desktop.ts";
  import { desktopBridge } from "#web/desktop.ts";
  import Icon from "./Icon.svelte";

  const bridge = desktopBridge()!;
  let settings = $state<DesktopSettings | null>(null);
  let cli = $state<CliState | null>(null);
  let update = $state<UpdateState | null>(null);
  let error = $state("");
  let working = $state(false);
  let copied = $state(false);

  const run = async (what: () => Promise<void>) => {
    error = "";
    working = true;
    try { await what(); } catch (e) { error = e instanceof Error ? e.message : String(e); } finally { working = false; }
  };

  onMount(() => {
    void run(async () => {
      [settings, update] = await Promise.all([bridge.getSettings(), bridge.updateState()]);
      cli = await bridge.cliState();   // starts a shell: later than the rest
    });
    return bridge.onUpdate((s) => (update = s));
  });

  const busy = $derived(!!update && ["checking", "downloading", "ready"].includes(update.phase));
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); copied = true; setTimeout(() => (copied = false), 2000); } catch { /* no clipboard */ }
  };
</script>

<div class="stack">
  {#if error}<div class="note bad" role="alert"><Icon name="alert" /><strong>{error}</strong></div>{/if}

  <div class="card stack">
    <div class="row between">
      <div class="stack tight">
        <h3>Keep running when the window is closed</h3>
        <p class="muted small">The app stays as an icon in the system tray, on macOS in the menu bar. Off: closing the window quits it.</p>
      </div>
      <label class="switch">
        <span class="sr">Keep running when the window is closed</span>
        <input type="checkbox" role="switch" checked={settings?.tray ?? false} disabled={!settings || working}
          onchange={(e) => { const tray = e.currentTarget.checked; void run(async () => { settings = await bridge.setSettings({ tray }); }); }} />
      </label>
    </div>
    {#if settings?.tray}
      <div class="row between">
        <div class="stack tight">
          <h3>Open the window at start</h3>
          <p class="muted small">Off: the app starts as the icon only.</p>
        </div>
        <label class="switch">
          <span class="sr">Open the window at start</span>
          <input type="checkbox" role="switch" checked={settings.openOnStart} disabled={working}
            onchange={(e) => { const openOnStart = e.currentTarget.checked; void run(async () => { settings = await bridge.setSettings({ openOnStart }); }); }} />
        </label>
      </div>
    {/if}
  </div>

  {#if settings?.programs.length}
    <div class="card stack">
      <div class="stack tight">
        <h3>Mods that may run a program on this computer</h3>
        <p class="muted small">You allowed these when their panel first wanted to. A removed one asks again.</p>
      </div>
      {#each settings.programs as from (from)}
        <div class="row between"><span class="small">{from.replace(/^https:\/\/github\.com\//, "").replace(/^local:(.*)/, "$1 (local build)")}</span>
          <button class="ghost" disabled={working} onclick={() => run(async () => { settings = await bridge.setSettings({ programs: settings!.programs.filter((x) => x !== from) }); })}>Remove</button></div>
      {/each}
    </div>
  {/if}

  <div class="card stack">
    <div class="row between">
      <div class="stack tight">
        <h3>The <code>tg</code> command</h3>
        <p class="muted small">Use the command line tool inside this app from your terminal, e.g. <code>tg status</code>. It is updated together with the app.</p>
      </div>
      {#if cli}<span class="chip" class:ok={cli.installed && !cli.stale} class:warn={cli.stale || cli.conflict}>
        {cli.conflict ? "Name taken" : cli.stale ? "Needs a repair" : cli.installed ? "Installed" : "Not installed"}</span>{/if}
    </div>
    {#if cli}
      <p class="small muted path">{cli.path}</p>
      {#if cli.conflict}<p class="small">Something else is there, so it is left alone. Remove it first to use the app's command.</p>{/if}
      <div class="row">
        {#if !cli.installed || cli.stale}
          <button class="primary" disabled={working || cli.conflict} onclick={() => run(async () => { cli = await bridge.installCli(); })}><Icon name="terminal" size={18} /> {cli.stale ? "Repair" : "Install"}</button>
        {/if}
        {#if cli.installed}
          <button disabled={working} onclick={() => run(async () => { cli = await bridge.removeCli(); })}><Icon name="trash" size={18} /> Remove</button>
        {/if}
      </div>
      {#if cli.installed && cli.onPath === false && cli.pathLine}
        <div class="note warn">
          <Icon name="alert" />
          <strong>Your terminal doesn't look in that folder yet</strong>
          <span>Add this line to your shell's startup file:</span>
          <div class="row"><code>{cli.pathLine}</code><button class="ghost" onclick={() => copy(cli!.pathLine)}>{copied ? "Copied" : "Copy"}</button></div>
        </div>
      {:else if cli.installed && !cli.pathLine}
        <p class="small muted">Open a new terminal to use it.</p>
      {/if}
    {/if}
  </div>

  {#if update}
    <div class="card stack">
      <div class="row between">
        <div class="stack tight">
          <h3>Updates</h3>
          <p class="muted small">This is tinkerglass {update.version}. An update brings the app, the mods' core and <code>tg</code> together.</p>
        </div>
        {#if update.phase === "current"}<span class="chip ok">Up to date</span>
        {:else if update.phase === "available"}<span class="chip warn">{update.latest} available</span>{/if}
      </div>
      {#if update.phase === "off"}
        <p class="small muted">A development build is not updated.</p>
      {:else}
        {#if update.phase === "downloading"}
          <progress max="100" value={update.progress ?? 0}></progress>
          <p class="small muted" role="status">Downloading {update.progress ?? 0} %…</p>
        {:else if update.phase === "ready"}
          <p class="small muted" role="status">The app restarts in a moment.</p>
        {:else if update.phase === "error"}
          <p class="small" role="alert" style="color: var(--bad)">{update.message}</p>
        {/if}
        <div class="row">
          {#if update.phase === "available"}
            <button class="primary" disabled={working || busy} onclick={() => run(() => bridge.installUpdate())}><Icon name="download" size={18} />
              {update.manual ? `Download ${update.latest}` : `Install ${update.latest} and restart`}</button>
          {/if}
          <button disabled={working || busy} onclick={() => run(async () => { update = await bridge.checkUpdate(); })}><Icon name="refresh" size={18} /> {update.phase === "checking" ? "Checking…" : "Check for updates"}</button>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .tight { gap: 4px; }
  .path { overflow-wrap: anywhere; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .chip { padding: 5px 11px; border-radius: 999px; font-size: 13px; font-weight: 600; background: var(--surface-2); color: var(--muted); flex: none; }
  .chip.ok { background: var(--ok-soft); color: var(--ok); }
  .chip.warn { background: var(--warn-soft); color: var(--warn); }
  progress { width: 100%; accent-color: var(--accent); }
</style>
