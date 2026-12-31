<script lang="ts">
  import { onMount } from "svelte";
  import { afterNavigate } from "$app/navigation";
  import { app } from "#web/app.svelte.ts";
  import { resolve } from "$app/paths";
  import { draft } from "#web/mod-draft.svelte.ts";
  import ApplyWithout from "#web/components/ApplyWithout.svelte";
  import UsbClaimNote from "#web/components/UsbClaimNote.svelte";
  import UsbHeld from "#web/components/UsbHeld.svelte";
  import Connect from "#web/components/Connect.svelte";
  import DeviceDialog from "#web/components/DeviceDialog.svelte";
  import FirmwareDialog from "#web/components/FirmwareDialog.svelte";
  import RiskDialog from "#web/components/RiskDialog.svelte";
  import ReportButtons from "#web/components/ReportButtons.svelte";
  import Icon from "#web/components/Icon.svelte";
  import Install from "#web/components/Install.svelte";
  import MarketplaceInstall from "#web/components/MarketplaceInstall.svelte";
  import Overview from "#web/components/Overview.svelte";
  import UpdateRequired from "#web/components/UpdateRequired.svelte";
  import Working from "#web/components/Working.svelte";
  import ErrorNote from "#web/components/ErrorNote.svelte";
  import { WRITE_UNKNOWN } from "#web/app.svelte.ts";
  import { desktopBridge } from "#web/desktop.ts";

  onMount(() => {
    app.appOpen = true;
    return () => { app.appOpen = false; };
  });

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const webusb = typeof navigator !== "undefined" && "usb" in navigator && window.isSecureContext;
  // every iOS browser is Safari underneath (iPadOS also says "Macintosh", but has touch)
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);

  /** an install went back to what was there before, and the changes are still chosen */
  const notApplied = $derived(!!app.error && !!app.failed && app.screen === "overview" && !app.outdated && !app.writeUnknown &&
    !!draft.count && draft.fits(app.status));

  // a press on a control an operation disabled points at its progress, so the wait does not look
  // like a dead button (Chromium sends pointer events to disabled controls, no clicks)
  const blockedPress = (e: PointerEvent) => {
    if (app.busy && e.target instanceof Element && e.target.closest("button:disabled, input:disabled, a[aria-disabled]")) app.nudges++;
  };

  const isDemo = (url?: { search: string }) => import.meta.env.DEV && !!url?.search.includes("demo=");
  const demo = typeof location !== "undefined" && isDemo(location);
  // DEV once more: a build leaves out demo.ts only where the condition itself is false
  if (import.meta.env.DEV && demo)
    void import("#web/demo.ts").then((m) => m.demo(new URLSearchParams(location.search).get("demo") ?? ""));

  // the desktop app connects by itself, when it opens and when goggles are plugged in
  onMount(() => {
    if (!desktopBridge() || demo) return;
    void app.autoConnect();
    const plugged = () => void app.autoConnect();
    navigator.usb.addEventListener("connect", plugged);
    return () => navigator.usb.removeEventListener("connect", plugged);
  });

  const toOverview = () => {
    if (app.status?.installed && (app.screen === "install" || app.screen === "marketplace")) app.screen = "overview";
  };
  // before the first render, which would open the Mods page once more; afterNavigate: a link to the page that is open
  if (!demo) toOverview();
  afterNavigate((nav) => { if (!isDemo(nav.to?.url) && nav.to?.route.id === "/app") toOverview(); });
</script>

<svelte:head><title>tinkerglass — app</title></svelte:head>

<svelte:document onpointerdowncapture={blockedPress} />

<section class="wrap stack page">
  {#if app.writeUnknown}
    <ErrorNote title="The goggles may still be writing" text={WRITE_UNKNOWN}>
      <div class="row"><button class="small" onclick={() => void app.checkWrite()}><Icon name="refresh" size={16} /> Check status</button></div>
      {#if app.writeCheckError}<p role="alert" style="color: var(--bad)">{app.writeCheckError}</p>{/if}
    </ErrorNote>
  {/if}
  <!-- the marketplace page shows it beside its buttons -->
  <!-- the N3 needs that interface for every install and start, not only to connect (Connect shows its own) -->
  {#if app.claimError !== null && app.screen === "overview"}<UsbClaimNote scroll />{/if}
  {#if notApplied}
    <div class="card failed" role="alert">
      <span class="ico bad"><Icon name="close" size={28} stroke={2.2} /></span>
      <div>
        <h1>The changes weren't applied</h1>
        <p class="why">{app.error}</p>
        <p class="muted">Your changes are still in Mods{app.failed?.suspect ? `, so you can apply them without ${app.failed.suspect.name}` : ""}.</p>
      </div>
      <UsbHeld />
      <div class="row">
        {#if app.failed?.suspect}<ApplyWithout mod={app.failed.suspect} />{/if}
        <a class="btn" href={resolve("/app/install")}>Back to Mods</a>
        <button class="ghost" onclick={() => (app.error = null)}>Go to My goggles</button>
      </div>
      <details><summary>Report a problem</summary>
        <div class="row"><ReportButtons /><a class="btn small" href={resolve("/app/diagnostics")}><Icon name="stethoscope" size={16} /> Diagnostics</a></div></details>
    </div>
  {:else if app.error && app.screen !== "working" && app.screen !== "marketplace"}
    <ErrorNote text={app.error} report ondismiss={() => (app.error = null)}>
      <UsbHeld />
      <!-- without mods on the goggles the Mods page is below, with its own note -->
      {#if app.failed && app.screen === "overview"}
        {#if app.failed.suspect}<div class="row"><ApplyWithout mod={app.failed.suspect} /></div>{/if}
      {/if}
    </ErrorNote>
  {/if}

  {#if !webusb && !app.g}
    <div class="stack unsupported">
      <span class="ico bad"><Icon name="unlink" size={24} /></span>
      {#if ios}
        <h1>iPhone and iPad can't connect to the goggles</h1>
        <p class="lead">Apple lets no browser on iOS or iPadOS talk to USB devices (WebUSB), not even Chrome or Edge there.</p>
      {:else if typeof window !== "undefined" && !window.isSecureContext}
        <h1>Open this page over https</h1>
        <p class="lead">Browsers allow USB access only on secure pages (https, or localhost).</p>
      {:else}
        <h1>This browser can't talk to USB devices</h1>
        <p class="lead">tinkerglass connects to the goggles over USB from the page, and that needs WebUSB. Only Chromium-based
          browsers have it; Firefox and Safari don't.</p>
      {/if}

      <h2>Easiest: another browser</h2>
      <p class="muted">Open this page in <strong>Chrome</strong>, <strong>Edge</strong>, Brave or Opera on a Windows, macOS or Linux
        computer, or in Chrome on an Android phone, plug in the goggles and click Connect. Nothing needs installing.</p>

      <h2>No such browser? Install with the command line</h2>
      <p class="muted">The same install is available as a command, <code>tg</code>, from
        <a href="https://www.npmjs.com/package/tinkerglass">npm</a>. You need <a href="https://nodejs.org">Node.js</a> 24 or newer
        and Android's <code>adb</code> on a computer:</p>
      <pre class="cmd">npm i -g tinkerglass
tg doctor     # checks this computer's tools and the goggles
tg adb        # turns on ADB over USB (the goggles on, plugged in)
tg install    # shows what it installs, then asks; mods by repository URL</pre>
      <p class="small muted"><code>tg status</code> shows what is
        installed, and <code>tg logs -f</code> follows the goggles' log. The CLI installs, updates and removes tinkerglass,
        starts and stops the mods and sets their options (<code>tg config</code>); the app in the browser stays the nicer way to
        manage and set up mods. Details: <a href="https://github.com/tinkerglass-org/tinkerglass/blob/main/docs/dev.md">docs/dev.md</a>.</p>
    </div>
  {:else if app.screen === "start" || app.screen === "connecting"}
    <Connect />
  {:else if app.screen === "working"}
    <Working />
  {:else if notApplied}
    <!-- what is on the goggles shows once this is read -->
  {:else if app.outdated}
    <UpdateRequired />
  {:else if app.screen === "install"}
    <Install />
  {:else if app.screen === "marketplace"}
    <MarketplaceInstall />
  {:else}
    <Overview />
  {/if}
</section>

{#if app.riskQuestion}<RiskDialog />{/if}
{#if app.deviceQuestion}<DeviceDialog />{/if}
{#if app.fwQuestion}<FirmwareDialog />{/if}

<style>
  .page { padding-block: 28px 40px; }
  :global(html:has(.places)) .page { padding-block: 20px 32px; }
  .failed { justify-items: start; gap: 18px; width: 100%; max-width: 760px; margin: 36px auto 0; padding: 32px 28px; }
  .failed .ico { width: 56px; height: 56px; border-radius: 50%; }
  .failed h1 { font-size: 26px; font-weight: 730; line-height: 1.2; letter-spacing: -0.02em; }
  .failed p { max-width: 62ch; margin-top: 8px; }
  .failed .why { font-size: 16px; }
  .failed summary { color: var(--muted); font-size: 13.5px; }
  .failed details .row { padding-top: 8px; }
  .unsupported { max-width: 680px; gap: 14px; }
  .lead { font-size: 1.05rem; margin: 0; }
  .unsupported h2 { margin: 14px 0 0; font-size: 1.1rem; }
  .unsupported p { margin: 0; }
  .cmd { margin: 0; padding: 14px 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface-2); overflow-x: auto; font-size: 0.9rem; line-height: 1.6; }
  .ico { display: inline-grid; place-items: center; width: 48px; height: 48px; border-radius: 14px; }
  .ico.bad { background: var(--bad-soft); color: var(--bad); }
</style>
