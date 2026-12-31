<script lang="ts">
  // "My goggles": what runs, start at power-on, the installed mods with their settings, the logs and the rest
  // (developer, uninstall). Which mods are installed is chosen on the Mods page. No pause switch: Stop plus start at power-on off does the
  // same.
  import { beforeNavigate, goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { app } from "#web/app.svelte.ts";
  import ApplyWithout from "./ApplyWithout.svelte";
  import BootStart from "./BootStart.svelte";
  import Developer from "./Developer.svelte";
  import Icon from "./Icon.svelte";
  import { modIcon } from "#web/mod-icons.ts";
  import Logs from "./Logs.svelte";
  import SystemStats from "./SystemStats.svelte";
  import Clock from "./Clock.svelte";
  import NetworkSettings from "./NetworkSettings.svelte";
  import { NETWORK_ID } from "#core/network-settings.ts";
  import ModCard from "./ModCard.svelte";
  import Working from "./Working.svelte";
  import ErrorNote from "./ErrorNote.svelte";
  import type { Manifest } from "#core/mod/manifest.ts";
  import { readInstalledMods, type InstalledMods } from "#core/mod/installed.ts";
  import { formatKb, sdCard, type SystemInfo } from "#core/sysinfo.ts";
  import { IS_DEV } from "#web/site.ts";

  const s = $derived(app.status);
  const installedDir = $derived(app.status?.dir);
  let marketplace = $state<InstalledMods | null>(null);
  let marketplaceError = $state("");
  $effect(() => {
    const g = app.g, dir = installedDir;
    marketplace = null;
    marketplaceError = "";
    if (!g || !dir) return;
    let active = true;
    const read = readInstalledMods(g);
    read.then((snapshot) => { if (active) marketplace = snapshot; },
      (error) => { if (active) marketplaceError = error instanceof Error ? error.message : String(error); });
    return () => { active = false; };
  });
  // lost: the page has no connection (what `s` says is the last sighting); the goggles keep going
  const phase = $derived(
    app.lost ? "lost" : !s?.session.running ? "stopped" : app.running ? "running" : "starting",
  );
  const installedMods = $derived(
    (s?.mods ?? []).filter((m) => m.kind !== "core").map((m) => ({
      ...m, manifest: marketplace?.mods.find((item) => item.id === m.id)?.release?.manifest ??
        marketplace?.mods.find((item) => item.id === m.id)?.local?.meta.manifest ??
        app.bundle?.meta.mods.find((b) => b.manifest.id === m.id)?.manifest,
    })).sort((a, b) => (a.manifest?.name ?? a.id).localeCompare(b.manifest?.name ?? b.id)),
  );
  // #logs, #more and #mod-<ID> open that entry (links, screenshots)
  const hash = typeof location !== "undefined" ? location.hash.slice(1) : "";
  let selectedId = $state<string | null>(hash.startsWith("mod-") ? hash.slice(4) : null);
  let dirtyMods = $state<Record<string, boolean>>({});
  $effect(() => {
    if (!installedMods.length) { selectedId = null; return; }
    if (!selectedId || !installedMods.some((m) => m.id === selectedId)) selectedId = installedMods[0].id;
  });
  let view = $state<"mods" | "logs" | "more">(hash === "logs" || hash === "more" ? hash : "mods");
  const PLACES = [["logs", "log", "Logs"], ["more", "more", "More"]] as const;
  let confirmRemove = $state(false);
  // Restart is below the mods' list, on a phone a screen away from its progress
  let opBox = $state<HTMLElement>();
  $effect(() => { if (app.op?.kind === "restart") opBox?.scrollIntoView({ block: "nearest", behavior: "smooth" }); });
  const fwOk = $derived(app.fw?.status === "supported");

  // the page itself sets the screen: before that, leaving can still be cancelled
  const openMods = (id?: string) => void goto(resolve("/app/install") + (id ? `#mod-${id}` : ""));
  beforeNavigate((nav) => {
    if (!nav.willUnload && nav.to?.route.id === "/app") return;
    const unsaved = installedMods.filter((m) => dirtyMods[m.id]).map((m) => m.manifest?.name ?? m.id);
    if (!unsaved.length) return;
    // closing or reloading: the browser asks, in its own words
    if (nav.type === "leave" || !confirm(`Leave without saving? Your changes to the settings of ${unsaved.join(", ")} will be lost.`)) nav.cancel();
  });
  // tinkerglass' own modules cannot be left out; the error of a failed install offers it already
  const suspect = $derived(app.suspect && !app.suspect.startsWith("core") && app.suspect !== "loader"
    ? { id: app.suspect, name: installedMods.find((m) => m.id === app.suspect)?.manifest?.name ?? app.suspect } : null);
  const offered = $derived(!!app.error && !!suspect && app.failed?.suspect?.id === suspect.id);
  // a full install of the installed mods (a new version, switched as a whole: no half-updated mix)
  const update = () => void app.install(app.update?.selection ?? app.selection());
  const upd = $derived(app.update);
  const down = $derived(upd ? null : app.downgrade);
  const downgrade = () => {
    if (installedMods.length) openMods();
    else void app.install(app.downgrade?.selection ?? app.selection(), { downgrade: true });
  };
  // a crash notice can be dismissed; it comes back only for a different crash
  const dismissedKey = "tg.crash.dismissed";
  let dismissed = $state((() => { try { return localStorage.getItem(dismissedKey); } catch { return null; } })());
  const dismissCrash = () => { dismissed = s?.last_crash ?? null; try { localStorage.setItem(dismissedKey, dismissed ?? ""); } catch { /* private window */ } };
  // memory and storage (More), the SD card's free space (here); read again with every status
  let info = $state<SystemInfo | null>(null);
  $effect(() => {
    void app.status;
    const g = app.g;
    if (!g) { info = null; return; }
    let live = true;
    g.systemInfo(app.backend.ownPaths).then((i) => { if (live) info = i; }, () => {});
    return () => { live = false; };
  });
  const sd = $derived(info ? sdCard(info.disks) : null);
  const titles = { running: "tinkerglass is running", starting: "tinkerglass is starting", stopped: "tinkerglass is stopped", lost: "Lost the goggles" };
</script>

<div class="stack">
  {#snippet fact(text: string, warn = false, title?: string)}
    <span class:warn {title}>{#if warn}<Icon name="alert" size={15} />{/if}{text}</span>
  {/snippet}
  <section class="card status {phase}" aria-label="Goggles status">
    <div class="lead">
      <span class="state"><span class="dot"></span></span>
      <div>
        <h2 aria-live="polite">{titles[phase]}</h2>
        <p class="facts">
          {@render fact(`tinkerglass ${s?.version ?? ""}`)}
          {@render fact(`Firmware ${app.fw?.version ?? "unknown"}${fwOk ? "" : ", not tested"}`, !fwOk)}
          {#if s?.battery}
            {@const b = s.battery}
            {@render fact(`Battery ${b.soc}%${b.charging ? ", charging" : ""}`, b.soc <= 15 && !b.charging, `The goggles' own battery, ${(b.temp_c10 / 10).toFixed(1)} °C`)}
          {/if}
          {#if sd}
            {@const low = sd.freeKb < sd.totalKb * 0.05}
            {@render fact(`SD card ${low ? "almost full, " : ""}${formatKb(sd.freeKb)} free`, low, `${formatKb(sd.freeKb)} free of ${formatKb(sd.totalKb)}`)}
          {/if}
          {#if app.usbStock}<span class="warn" title="Programs on the PC (PC Display, Screen Cast) need the tinkerglass USB mode. A power-on start enters it by itself; this does it now, until the goggles restart."><Icon name="alert" size={15} />DJI USB mode
            <button class="link" onclick={app.switchUsb} disabled={!!app.busy}>Switch for PC apps</button></span>{/if}
          <button class="link" onclick={app.disconnect} disabled={!!app.busy}
            title="{app.lost ? "No answer right now" : app.link ? "Connected over the control link" : "Connected over ADB"}. Lets go of USB so other programs can use the goggles. Nothing on them changes.">Disconnect</button>
        </p>
        {#if phase === "lost"}<p class="more">Check the cable and that they are on. This page finds them again by itself. If you switched them off and on, use Reconnect.</p>
        {:else if phase === "starting"}<p class="more">The goggles' menu is restarting. Its screen goes dark for a moment.</p>{/if}
      </div>
    </div>
    {#if phase === "lost"}
      <button class="primary" onclick={app.reconnect} disabled={!!app.busy}>Reconnect</button>
    {:else if phase === "stopped"}
      <button class="primary" onclick={app.start} disabled={!!app.busy}><Icon name="play" size={16} /> Start tinkerglass</button>
    {:else}
      <button onclick={app.stop} disabled={!!app.busy}><Icon name="stop" size={16} /> Stop tinkerglass</button>
    {/if}
    {#if app.finalCheck && app.progress}<div class="full"><Working slim /></div>{/if}
    <div class="full"><BootStart /></div>
  </section>

  {#if app.linkBusy}
    <div class="note warn"><Icon name="alert" />
      <strong>Something else is using the goggles too</strong>
      <span>Another tab, browser window or program (the desktop app, PC Display, a tg command) holds the USB control link, so this page uses ADB. Close the other one, then reconnect.</span>
      <div class="row"><button onclick={app.reconnect} disabled={!!app.busy}>Reconnect</button></div>
    </div>
  {/if}
  {#if app.usbRestart}
    <div class="note warn"><Icon name="alert" />
      <strong>Restart the goggles once</strong>
      <span>The last update changed how they use USB. PC apps work again after you switch the goggles off and on.</span>
    </div>
  {/if}

  {#if app.progress && app.op && ["start", "restart", "save"].includes(app.op.kind)}<div class="op" bind:this={opBox}><Working compact /></div>{/if}

  {#if s?.last_crash && s.last_crash !== dismissed && !app.running && !app.busy}
    <div class="note bad" role="alert" title={s.last_crash}><Icon name="alert" />
      <strong>tinkerglass stopped after a crash</strong>
      <span>{suspect ? `Most likely cause: ${suspect.name}. ` : ""}The goggles show their normal menu.</span>
      <div class="row">
        {#if suspect && !offered}<ApplyWithout mod={suspect} />{/if}
        <button type="button" onclick={() => (view = "logs")}>See the log</button>
        <button type="button" class="ghost" onclick={dismissCrash}>Dismiss</button>
      </div>
    </div>
  {/if}

  {#if upd && installedMods.length}
    <div class="note info">
      <Icon name="sparkle" />
      <span><strong>Update available{upd.from !== upd.to ? `: ${upd.from} → ${upd.to}` : ""}.</strong>
        <button class="link" onclick={() => openMods()} disabled={!!app.busy}>Review it in Mods</button></span>
      {#if upd.gone.length}<span>Not in this version any more{IS_DEV ? "" : ", so the update removes it"}: <strong>{upd.gone.join(", ")}</strong>.</span>{/if}
    </div>
  {:else if upd}
    <div class="note info upd">
      <Icon name="sparkle" />
      <strong>Update available{upd.from !== upd.to ? `: ${upd.from} → ${upd.to}` : ""}</strong>
      {#if upd.changed.length || upd.core}
        <ul class="small">
          {#each upd.changed as c (c.id)}<li>{c.name} {c.from} → {c.to}</li>{/each}
          {#if upd.core}<li>tinkerglass' core</li>{/if}
        </ul>
      {/if}
      {#if upd.gone.length}<span>Not in this version any more{IS_DEV ? "" : ", so the update removes it"}: <strong>{upd.gone.join(", ")}</strong>.</span>{/if}
      <span>Everything is installed anew, as one piece. Your settings{app.bootState === "on" ? " and start at power-on" : ""} stay as they are.</span>
      <div class="row"><button class="primary" onclick={update} disabled={!!app.busy}><Icon name="download" size={18} /> Update</button></div>
    </div>
  {/if}

  {#if down}
    <div class="note warn down">
      <Icon name="alert" />
      <strong>This site has an older version: {down.from} → {down.to}</strong>
      {#if down.changed.length || down.core}
        <ul class="small">
          {#each down.changed as c (c.id)}<li>{c.name} {c.from} → {c.to}</li>{/each}
          {#if down.core}<li>tinkerglass' core</li>{/if}
        </ul>
      {/if}
      {#if down.gone.length}<span>Not in this version: <strong>{down.gone.join(", ")}</strong>. It is left out; its settings stay on the goggles.</span>{/if}
      <span>Developer mode only. Installed like an update (a new version directory, checked and switched as a whole). A downgrade that fails its health check is rolled back to the installed version. Newer settings that the older version does not know are ignored.</span>
      <div class="row">
        {#if installedMods.length}
          <button class="danger" onclick={downgrade} disabled={!!app.busy}><Icon name="download" size={18} /> Review downgrade</button>
        {:else}
          <button class="danger" onclick={downgrade} disabled={!!app.busy}><Icon name="download" size={18} /> Downgrade permanently</button>
        {/if}
      </div>
    </div>
  {/if}

  {#if marketplaceError}<p class="small" role="alert">Installed mod metadata: {marketplaceError}</p>{/if}
  <div class="mods-layout">
    <div class="mods-rail">
      <!-- the list of the rail, on a phone -->
      <nav class="phone-nav" aria-label="My goggles">
        {#if installedMods.length}
          <select aria-label="Mod" value={view === "mods" ? selectedId ?? "" : ""}
            onchange={(e) => { selectedId = e.currentTarget.value; view = "mods"; }}>
            {#if view !== "mods"}<option value="" disabled>Choose a mod</option>{/if}
            {#each installedMods as m (m.id)}
              <option value={m.id}>{m.manifest?.name ?? m.id}{marketplace?.mods.find((item) => item.id === m.id)?.incompatible ? " (incompatible)" : ""}{dirtyMods[m.id] ? " (unsaved changes)" : ""}</option>
            {/each}
          </select>
        {/if}
        {#each PLACES as [entry, icon, label] (entry)}
          <button type="button" class="ghost" aria-current={view === entry || undefined}
            onclick={() => (view = entry)}>{label}</button>
        {/each}
      </nav>
      <nav class="rail" aria-label="My goggles">
        {#each installedMods as m (m.id)}
          {@const active = view === "mods" && m.id === selectedId}
          <button type="button" aria-current={active || undefined} onclick={() => { selectedId = m.id; view = "mods"; }}>
            <Icon name={modIcon(m.manifest?.id ?? m.id)} size={18} /><span class="mod-name">{m.manifest?.name ?? m.id}</span>
            {#if marketplace?.mods.find((item) => item.id === m.id)?.incompatible}<span class="small muted">incompatible</span>{/if}
            {#if dirtyMods[m.id]}<span class="unsaved-dot" role="img" title="Changes not saved" aria-label="Changes not saved"></span>{/if}
          </button>
        {/each}
        {#if installedMods.length}<hr />{/if}
        {#each PLACES as [entry, icon, label] (entry)}
          <button type="button" aria-current={view === entry || undefined} onclick={() => (view = entry)}>
            <Icon name={icon} size={18} stroke={icon === "more" ? 3 : 2} /><span class="mod-name">{label}</span></button>
        {/each}
      </nav>
    </div>
    <div class="mods-detail">
      <!-- the settings stay mounted behind Logs and More: what is not saved yet stays -->
      {#each installedMods as m (m.id)}
        {@const active = view === "mods" && m.id === selectedId}
        <div class="mods-pane" class:hidden={!active}>
          <ModCard id={m.id} version={m.version} manifest={m.manifest} snapshot={marketplace} {active} onsee={() => openMods(m.id)}
            ondirty={(d) => { if (!!dirtyMods[m.id] !== d) dirtyMods[m.id] = d; }} />
        </div>
      {/each}
      {#if view === "logs"}
        <Logs />
      {:else if view === "more"}
        <section class="card more-card" aria-labelledby="more-title">
          <header><h2 id="more-title">More</h2><p class="muted">For the whole of tinkerglass, not one mod</p></header>
          <div class="setting">
            <div class="text"><h3>Restart tinkerglass</h3>
              <p>Use it if a mod misbehaves. Applying changes already restarts it for you. The goggles' screen goes dark for a moment.</p></div>
            <button onclick={app.restart} disabled={!!app.busy || phase === "stopped" || phase === "lost"}><Icon name="refresh" size={16} /> Restart tinkerglass</button>
          </div>
          <Clock />
          {#if s?.mods?.some((m) => m.id === NETWORK_ID)}<NetworkSettings />{/if}
          <SystemStats {info} />
          <div class="setting">
            <div class="text"><h3>Diagnostics</h3>
              <p>Collects logs and looks for other mod tools, to find out why something doesn't work. It changes nothing on the goggles.</p></div>
            <a class="btn" href={resolve("/app/diagnostics")}><Icon name="stethoscope" size={16} /> Open Diagnostics</a>
          </div>
          <div class="setting">
            <div class="text"><h3 id="dev-title">Developer mode</h3>
              <p>Tools for people who make mods: a root terminal, the goggles' screen with remote buttons, raw status, and early mods.</p></div>
            <span class="switch"><input type="checkbox" role="switch" aria-labelledby="dev-title" checked={app.devMode} disabled={!!app.busy} onchange={(e) => app.setDevMode(e.currentTarget.checked)} /></span>
          </div>
          {#if app.devMode}<Developer />{/if}
          <div class="setting">
            <div class="text"><h3>Uninstall tinkerglass</h3>
              <p>Removes it with all its mods and brings back the goggles' normal menu.</p></div>
            {#if !confirmRemove}<button class="danger" onclick={() => (confirmRemove = true)} disabled={!!app.busy}>Uninstall…</button>{/if}
          </div>
          {#if confirmRemove}
            <div class="note bad" role="alert">
              <span><strong>Remove tinkerglass from your goggles?</strong> Keep the settings if you may install it again. Removing them can't be undone.</span>
              <div class="row">
                <button class="danger" onclick={() => app.remove(false)} disabled={!!app.busy}>Uninstall, keep settings</button>
                <button class="danger" onclick={() => app.remove(true)} disabled={!!app.busy}>Uninstall and remove settings</button>
                <button class="ghost" onclick={() => (confirmRemove = false)}>Cancel</button>
              </div>
            </div>
          {/if}
        </section>
      {:else if !installedMods.length}
        <div class="card empty">
          <span class="ico"><Icon name="puzzle" size={24} /></span>
          <h3>No mods installed yet</h3>
          <p class="muted">Only the core services are installed. Add a mod to see it here.</p>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .stack { gap: 20px; }
  .status { display: flex; flex-wrap: wrap; align-items: center; gap: 14px 24px; padding: 14px 18px; }
  .status > button { padding: 0 14px; }
  .full { flex: 1 1 100%; min-width: 0; }
  .lead { display: flex; gap: 14px; align-items: center; min-width: 0; flex: 1 1 300px; }
  .lead h2 { font-size: 20px; font-weight: 720; line-height: 1.25; letter-spacing: -0.01em; }
  .state { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; flex: none; background: var(--surface-2); color: var(--muted); }
  .running .state { background: var(--ok-soft); color: var(--ok); }
  .starting .state { background: var(--accent-soft); color: var(--accent); }
  .lost .state { background: var(--bad-soft); color: var(--bad); }
  .state .dot { width: 14px; height: 14px; }
  .starting .dot { animation: blink 1.2s ease-in-out infinite; }
  @keyframes blink { 50% { opacity: 0.35; } }
  .facts { display: flex; flex-wrap: wrap; align-items: center; gap: 0 14px; margin-top: 2px; color: var(--muted); font-size: 13.5px; }
  .facts > span { display: inline-flex; align-items: center; gap: 5px; }
  .facts .warn { color: var(--warn); font-weight: 650; }
  .facts .link { margin: -10px 0; padding: 10px 0; font-size: 13.5px; }
  .more { max-width: 64ch; margin-top: 6px; font-size: 14.5px; }
  .note > strong { font-size: 17px; font-weight: 700; }
  .op { scroll-margin-block: calc(var(--banners, 0px) + 16px) 16px; }
  .mods-layout { display: grid; grid-template-columns: 210px minmax(0, 1fr); gap: 24px; align-items: start; }
  .mods-rail { min-width: 0; }
  .rail { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .rail button { justify-content: flex-start; gap: 12px; width: 100%; min-width: 0; padding: 0 12px; border-color: transparent; background: none; color: var(--muted); font-size: 15px; font-weight: 650; text-align: left; }
  .rail button:hover { background: var(--surface-2); color: var(--ink); }
  .rail button[aria-current] { background: var(--accent-soft); color: var(--accent); }
  .rail hr { width: 100%; margin: 10px 0; border: 0; border-top: 1px solid var(--line-strong); }
  .mod-name { flex: 1; min-width: 0; overflow: hidden; line-height: 1.4; text-overflow: ellipsis; white-space: nowrap; }
  .unsaved-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--warn); flex: none; }
  .phone-nav { display: none; }
  .phone-nav select { flex: 1; min-width: 0; font-weight: 650; }
  .phone-nav button { padding-inline: 12px; font-size: 15px; font-weight: 650; }
  .phone-nav button[aria-current] { background: var(--accent-soft); color: var(--accent); }
  .mods-detail { min-width: 0; }
  .mods-pane.hidden { display: none; }
  .more-card { gap: 0; padding: 22px 24px 10px; }
  .more-card header { padding-bottom: 18px; }
  .more-card header h2 { font-size: 24px; font-weight: 730; line-height: 1.2; letter-spacing: -0.02em; }
  .more-card header p { margin-top: 4px; font-size: 14px; }
  .more-card > :global(.setting) { padding: 20px 0; }
  .more-card > header + .setting { border-top-color: var(--line-strong); }
  .more-card :global(.setting h3) { font-size: 16px; font-weight: 700; }
  .more-card > .note { margin-bottom: 20px; }
  @media (max-width: 760px) {
    .mods-layout { grid-template-columns: minmax(0, 1fr); gap: 14px; }
    .rail { display: none; }
    .phone-nav { display: flex; align-items: center; gap: 4px; }
    .more-card { padding: 18px 16px 6px; }
  }
  .empty { justify-items: center; text-align: center; padding: 32px; }
  .empty .ico { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 14px; background: var(--surface-2); color: var(--muted); }
  .upd ul, .down ul { margin: 0; padding-left: 20px; }
</style>
