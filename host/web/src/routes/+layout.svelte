<script lang="ts">
  import "../app.css";
  import { onMount } from "svelte";
  import { afterNavigate, goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { app } from "#web/app.svelte.ts";
  import AppTabs, { showsTabs } from "#web/components/AppTabs.svelte";
  import Banner from "#web/components/Banner.svelte";
  import Icon from "#web/components/Icon.svelte";
  import UpdateNotice from "#web/components/UpdateNotice.svelte";
  import { connection } from "#web/connection.svelte.ts";
  import { desktopBridge } from "#web/desktop.ts";
  import { firmwareWarning } from "#web/firmware.ts";
  import { noticeId } from "#web/notices.ts";
  import { COLORS, DARK } from "#web/pwa.ts";
  import { DISCORD_URL, IS_DEV, PREVIEW_PR, PREVIEW_TITLE, PREVIEW_URL, REPO_URL, SITE_URL, SOURCE, VERSION } from "#web/site.ts";
  import { nextThemeMode, themeColorFor, themeLabel } from "#web/theme.ts";
  import { theme } from "#web/theme.svelte.ts";
  import { trayLines } from "#web/tray.ts";
  import { updates } from "#web/update.svelte.ts";
  import firmware from "../../../../contract/firmware.json";
  let { children } = $props();

  // the desktop app's window: its menu says where to go, its tray shows the goggles' state
  const desktop = desktopBridge();
  let inApp = $state(false);   // set after mount: the prerendered page is the website's
  const DESKTOP_PAGES = { app: "/app", mods: "/mods", about: "/about", settings: "/app/settings" } as const;
  $effect(() => { desktop?.setStatus({ lines: app.g ? trayLines(app.status) : [], busy: app.writing }); });
  onMount(() => {
    const stopTheme = theme.start();
    updates.idle = () => !app.g && !app.busy;   // nothing connected, nothing running: a switch costs nothing
    updates.busy = () => !!app.busy;
    void updates.start();
    if (desktop) {
      document.documentElement.dataset.desktop = "";
      inApp = true;
      desktop.onNavigate(({ go, theme: mode }) => {
        if (go) void goto(resolve(DESKTOP_PAGES[go]));
        if (mode) theme.set(mode);
      });
    }
    return stopTheme;
  });
  // closing the tab mid-operation (install, apply, restart) leaves the goggles half-changed: the
  // browser's own "leave site?" box. Attached only while busy, a handler costs the page its bfcache.
  // Connecting changes nothing worth keeping, and a reload is the way out when it hangs.
  const LEAVABLE = ["Connecting", "Reconnecting"];
  $effect(() => {
    if (!app.busy || LEAVABLE.includes(app.busy)) return;
    const guard = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };   // returnValue: older browsers
    addEventListener("beforeunload", guard);
    return () => removeEventListener("beforeunload", guard);
  });
  const fwWarn = $derived(firmwareWarning(connection.fw, connection.connected));
  const here = (p: string) => page.url.pathname.endsWith(p) ? "page" : undefined;
  // the app's state is in this bundle anyway (UpdateNotice); the header shows whether the mods run
  const onApp = $derived(!!(here("/app/") || here("/app/install/")));
  const tabs = $derived((onApp || inApp) && showsTabs());
  const running = $derived(connection.connected && app.running && !app.lost);
  // in the app the page scrolls by itself, not the window, which SvelteKit puts back to the top
  let main: HTMLElement;
  let banners = $state(0);   // their height: what sticks below them needs it
  afterNavigate(({ to }) => { if (inApp && !to?.url.hash) main.scrollTop = 0; });
  /** The app's menu opens under its button. */
  const openMenu = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    const r = e.currentTarget.getBoundingClientRect();
    desktop?.showMenu(Math.round(r.left), Math.round(r.bottom + 4));
  };
</script>

<svelte:head>
  <title>tinkerglass</title>
  <!-- browser and installed-app title bar: the page background (app.css --bg; previews: --warn-soft) -->
  {#if theme.mode === "system"}
    <meta name="theme-color" media="(prefers-color-scheme: light)" content={SOURCE === "preview" ? COLORS.warnSoft : COLORS.bg} />
    <meta name="theme-color" media="(prefers-color-scheme: dark)" content={SOURCE === "preview" ? DARK.warnSoft : DARK.bg} />
  {:else}
    <meta name="theme-color" content={themeColorFor(theme.mode, SOURCE === "preview")} />
  {/if}
</svelte:head>

{#snippet themeButton()}
  <button
    type="button"
    class="theme-btn ghost"
    onclick={() => theme.cycle()}
    aria-label={`Theme: ${themeLabel(theme.mode)} (switch to ${themeLabel(nextThemeMode(theme.mode))})`}
    title={`Theme: ${themeLabel(theme.mode)} (switch to ${themeLabel(nextThemeMode(theme.mode))})`}
  >
    <Icon name={theme.mode === "light" ? "sun" : theme.mode === "dark" ? "moon" : "contrast"} size={18} />
  </button>
{/snippet}

<div class="banners" bind:offsetHeight={banners}>
  {#if inApp}
    <header class="bar">
      <nav class="row" aria-label="Pages">
        {#if tabs}<AppTabs {running} inApp={onApp} />
        {:else}<a class="home" href={resolve("/app")} aria-current={here("/app/") || here("/app/install/")}><Icon name="goggles" size={18} /> Goggles
          {#if running}<span class="dot live" title="tinkerglass is running"></span><span class="sr">(tinkerglass is running)</span>{/if}</a>{/if}
        <a href={resolve("/app/settings")} aria-current={here("/app/settings/")}><Icon name="settings" size={18} /> Settings</a>
      </nav>
      <div class="tools">
        {#each [["github", "GitHub", REPO_URL], ["discord", "Discord", DISCORD_URL], ["globe", "Website", SITE_URL]] as const as [icon, label, url] (icon)}
          <a class="theme-btn out" href={url} target="_blank" rel="noopener" aria-label={label} title={label}><Icon name={icon} size={18} /></a>
        {/each}
        {@render themeButton()}
        <button type="button" class="theme-btn ghost more" onclick={openMenu} aria-haspopup="menu" aria-label="More" title="More"><Icon name="more" size={20} /></button>
      </div>
    </header>
  {/if}
  {#snippet unreviewed()}
    <span class="pv-body">Nobody has reviewed it yet. Use it only if you trust the change.</span>
  {/snippet}
  {#if SOURCE === "preview"}
    <Banner id={IS_DEV ? "dev-build" : noticeId("preview-pr", PREVIEW_PR ?? "unknown")} tone="warn" more="More..."
      children={IS_DEV ? undefined : unreviewed}>
      {#snippet title(why)}
        <span class="pv-head">
          {#if IS_DEV}
            <strong>Development build: latest main branch, not a release.</strong>
            <span class="pv-sub">This build may be unstable; use <a href={SITE_URL}>tinkerglass.org</a> for normal use.</span>
          {:else}
            <span><strong>Unchecked code: a preview of
              {#if PREVIEW_URL}<a href={PREVIEW_URL} target="_blank" rel="noopener">pull request #{PREVIEW_PR}</a>{:else}a pull request{PREVIEW_PR ? ` (#${PREVIEW_PR})` : ""}{/if}.</strong>
              {@render why()}</span>
            {#if PREVIEW_TITLE}<span class="pv-title" title={PREVIEW_TITLE}>{PREVIEW_TITLE}</span>{/if}
          {/if}
        </span>
      {/snippet}
    </Banner>
  {/if}
  <!-- Temporary notice until firmware 01.00.1700 is supported; remove once verified. -->
  <Banner id="zv902-fw-01.00.1700-advisory" tone="bad" testid="fw-1700-warning"
    title="Do not update DJI Goggles 3 to firmware 01.00.1700 yet">
    tinkerglass is tested on firmware {firmware.platforms.zv902.latest} only. Firmware 01.00.1700 is not supported yet — stay on {firmware.platforms.zv902.latest} and do not update with DJI Fly or DJI Assistant 2 until support is announced.
  </Banner>
  {#if fwWarn}
    <!-- per platform and version: another firmware warns again -->
    <Banner id={noticeId(`fw-${fwWarn.kind}`, connection.fw?.platform ?? "unknown", connection.fw?.version || "unknown")}
      tone="warn" testid="fw-warning" title={fwWarn.title}>
      {fwWarn.body}
    </Banner>
  {/if}
</div>

{#if !inApp}<header class="top">
  <div class="wrap top-in">
    <a class="brand" href={resolve("/")}>
      <!-- the two-lens mark of docs/images/mark.svg, in the theme's colours -->
      <svg viewBox="66 132 380 248" width="46" height="30" aria-hidden="true"><defs><linearGradient id="brand" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="var(--accent)"/><stop offset="1" stop-color="var(--accent-2)"/></linearGradient></defs><circle cx="190" cy="256" r="104" fill="none" stroke="url(#brand)" stroke-width="40"/><circle cx="190" cy="256" r="38" fill="var(--accent)"/><circle cx="322" cy="256" r="104" fill="none" stroke="url(#brand)" stroke-width="40" opacity="0.45"/></svg>
      tinkerglass
    </a>
    {#if tabs}<nav aria-label="App"><AppTabs {running} /></nav>{:else}
    <!-- the app is the centrepiece: always in the middle, the same on every page; it is lit
         while you are in it, and a green dot on its corner says the mods run (the dot is out of
         the layout flow, so the header never changes size or moves) -->
    <a class="app" href={resolve("/app")} aria-current={here("/app/") || here("/app/install/")}>
      <Icon name={connection.connected ? "monitor" : "plug"} size={18} /> App
      {#if running}<span class="dot live" title="tinkerglass is running"></span><span class="sr">(tinkerglass is running)</span>{/if}
    </a>
    {/if}
    <nav class="row">
      <!-- the public list: in the app, Mods is the place where they are installed -->
      {#if !tabs}<a href={resolve("/mods")} aria-current={here("/mods/")}>Mods</a>{/if}
      <a class={tabs ? "hide-s" : "hide-xs"} href={resolve("/about")} aria-current={here("/about/")}>About</a>
      {@render themeButton()}
    </nav>
  </div>
</header>{/if}

<main bind:this={main} style:--banners={`${banners}px`}>{@render children()}</main>

<footer>
  <div class="wrap foot">
    <div class="cols">
      <div class="col">
        <h3>tinkerglass</h3>
        <ul>
          <li><a href={resolve("/app")}>App</a></li>
          <li><a href="{resolve("/")}#desktop">Desktop app <span class="muted">· Also for PC Display</span></a></li>
          <li><a href={resolve("/mods")}>Mods</a></li>
          <li><a href={resolve("/about")}>About, credits and licenses</a></li>
        </ul>
      </div>
      <div class="col">
        <h3>Source</h3>
        <ul>
          <li><a href={REPO_URL}>tinkerglass <span class="muted">· Mods, App, CLI</span></a></li>
          <li><a href="https://codeberg.org/tinkerglass">Codeberg <span class="muted">· Mirror</span></a></li>
        </ul>
      </div>
      <div class="col">
        <h3>Community</h3>
        <ul>
          <li><a class="ext" href={DISCORD_URL}><Icon name="discord" size={16} /> Discord <span class="muted">· Chat and help</span></a></li>
          <li><a class="ext" href="{REPO_URL}/issues"><Icon name="github" size={16} /> Issues <span class="muted">· Report a problem</span></a></li>
        </ul>
      </div>
    </div>
    <!-- toolya's attribution must stay in the footer and on the About page, which the desktop app shows instead (its AGPL section 7(b) term, see NOTICE) -->
    <p class="fine muted">
      <span>
        tinkerglass {VERSION} is <a class="plain" href="{REPO_URL}/blob/main/LICENSE">free software</a>, based on
        toolya - <a class="plain" href="https://toolya.dev">https://toolya.dev</a> and <a class="plain" href="https://github.com/grom-labs/natartos">natartos</a>,
        not affiliated with, authorized, or endorsed by DJI. No tracking.
      </span>
    </p>
  </div>
</footer>

<UpdateNotice />

<style>
  /* stay on screen while scrolling, on every page */
  .banners { position: sticky; top: 0; z-index: 10; }
  a:is(:global(.warn) *) { color: inherit; text-decoration: underline; }
  .pv-body { display: block; padding-bottom: 4px; }
  /* the PR's title on a second line, one line long (the full title on hover and on the PR) */
  .pv-head { display: flex; flex-direction: column; min-width: 0; }
  .pv-sub { font-size: 14px; font-weight: 400; }
  .pv-title { font-size: 0.93em; font-weight: 400; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .top { border-bottom: 1px solid var(--line); background: color-mix(in srgb, var(--surface) 82%, transparent); backdrop-filter: blur(10px) saturate(1.4); }
  /* brand left, the app in the middle, the rest right: three columns, so nothing moves between pages */
  .top-in { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 16px; padding-block: 12px; }
  .brand { display: inline-flex; gap: 10px; align-items: center; font-weight: 760; font-size: 19px; color: var(--ink); text-decoration: none; letter-spacing: -0.02em; justify-self: start; }
  nav.row { gap: 4px; justify-self: end; flex-wrap: nowrap; }
  nav a { color: var(--muted); text-decoration: none; font-weight: 600; padding: 8px 12px; border-radius: 8px; transition: background-color 0.15s, color 0.15s; }
  nav a:hover { color: var(--ink); background: var(--accent-soft); }
  nav a[aria-current="page"] { color: var(--accent); background: var(--accent-soft); }
  /* the desktop app's header */
  .bar { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 6px 16px; border-bottom: 1px solid var(--line); background: var(--surface); }
  .bar a { display: inline-flex; align-items: center; gap: 8px; }
  .bar .dot { color: var(--ok); }
  .tools { display: flex; align-items: center; gap: 2px; }
  .bar .theme-btn { justify-content: center; color: var(--ink); }
  .bar .out:hover { background: var(--accent-soft); }
  .bar .more :global(svg) { stroke-width: 3; }
  .theme-btn { width: 38px; height: 38px; min-height: 0; padding: 0; border-radius: 8px; color: var(--muted); }
  .app { position: relative; display: inline-flex; align-items: center; gap: 8px; padding: 10px 26px; border-radius: 999px; font-weight: 720; font-size: 16px; text-decoration: none;
    background: var(--accent) var(--grad); color: var(--accent-ink); box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.2), var(--glow);
    transition: box-shadow 0.2s, transform 0.15s, filter 0.15s; }
  .app:hover { filter: brightness(1.08) saturate(1.1); transform: translateY(-1px); }
  .app:active { transform: translateY(0); }
  /* on its page: a ring in the header's colour, then the accent */
  .app[aria-current="page"] { box-shadow: 0 0 0 3px var(--surface), 0 0 0 5px var(--accent), var(--glow); }
  /* running: a bright green dot with a white rim on the pill's corner */
  .app .dot { position: absolute; top: 3px; right: 3px; color: var(--live-dot); width: 10px; height: 10px; outline: 2px solid rgb(255 255 255 / 0.9); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  main { min-height: 62vh; }
  footer { border-top: 1px solid var(--line); margin-top: 56px; background: linear-gradient(180deg, var(--surface-2), var(--bg) 70%); position: relative; }
  footer::before { content: ""; position: absolute; inset: -1px 0 auto; height: 2px; background: var(--grad); opacity: 0.7; }
  .foot { padding-block: 32px 36px; display: grid; gap: 24px; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(210px, 100%), 1fr)); gap: 24px; }
  .col h3 { font-size: 12px; letter-spacing: 0.1em; text-transform: uppercase; color: var(--muted); font-weight: 650; margin-bottom: 10px; }
  .col ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .col a { text-decoration: none; font-weight: 580; }
  .col a:hover { text-decoration: underline; }
  .col .muted { font-weight: 400; }
  .col .ext { display: inline-flex; align-items: center; gap: 7px; }
  .fine a.plain { color: inherit; text-decoration: none; }
  .fine a.plain:hover { text-decoration: underline; }
  .fine { width: 100%; max-width: none; font-size: 12.5px; padding-top: 16px; border-top: 1px solid var(--line); }
  .fine > span { display: block; max-width: 90ch; margin-inline: auto; text-align: center; }
  @media (max-width: 600px) {
    .top-in { padding-block: 8px; gap: 8px; }
    /* touch targets: the brand and the nav links get the full 44 px row; the brand shrinks to its mark */
    .brand, nav a, .app { min-height: 44px; display: inline-flex; align-items: center; }
    .brand { font-size: 0; gap: 0; }
    nav a { padding-inline: 10px; }
    .bar { padding: 4px 8px; }
    .theme-btn { width: 44px; height: 44px; }
    .app { padding-inline: 18px; }
    .hide-s { display: none !important; }
  }
  /* no room for these; the More menu links to them, too */
  @media (max-width: 640px) { .bar .out { display: none; } }
  @media (max-width: 460px) {
    .bar { gap: 2px; padding: 4px; }
    .bar nav.row, .bar :global(.places) { gap: 2px; }
    .bar nav a, .bar :global(.places a) { padding-inline: 7px; font-size: 14px; }
    .bar nav :global(a > svg) { display: none; }
    .bar .theme-btn { width: 36px; }
  }
  @media (max-width: 400px) { .hide-xs { display: none !important; } }
</style>
