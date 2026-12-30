<script lang="ts">
  // Start: connect the goggles. One button; the stages show while it works, and a second
  // click is asked for only when the browser needs a fresh permission for the ADB device.
  import { onMount } from "svelte";
  import { desktopBridge } from "#web/desktop.ts";
  import { app, type ConnectStage } from "#web/app.svelte.ts";
  import { connectEstimate, formatRemaining } from "#web/progress.ts";
  import { resolve } from "$app/paths";
  import Icon from "./Icon.svelte";
  import WindowsDriver from "./WindowsDriver.svelte";
  import UsbClaimNote from "./UsbClaimNote.svelte";

  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const mobile = /iPhone|iPad|iPod|Android/.test(ua);
  const tap = mobile ? "tap" : "click";
  const stages: [ConnectStage, string][] = [
    ["usb", "Unlocking the goggles' USB access"],
    ["waiting", "Waiting for the goggles to reconnect"],
    ["reading", "Reading what's on the goggles"],
  ];
  const at = $derived(stages.findIndex(([k]) => k === app.stage));
  let inApp = $state(false);
  onMount(() => { inApp = !!desktopBridge(); });
  const connecting = $derived(app.screen === "connecting");
  let now = $state(Date.now());
  $effect(() => {
    if (!app.connectWait) return;
    now = Date.now();
    const tick = setInterval(() => (now = Date.now()), 250);
    return () => clearInterval(tick);
  });
  const waitEst = $derived(app.connectWait ? connectEstimate(app.connectWait, now) : null);
</script>

<div class="connect card">
  <div class="head">
    <span class="badge"><Icon name="goggles" size={30} /></span>
    <div class="stack tight">
      <span class="eyebrow">Get started</span>
      <h2>{app.needClick ? "One more click" : connecting ? "Connecting…" : "Connect your goggles"}</h2>
    </div>
  </div>

  {#if app.disconnected && !connecting && !app.needClick}
    <div class="note info" role="status">
      <Icon name="unlink" />
      <strong>Disconnected</strong>
      <span>This page let go of the USB connection, nothing else. Nothing on the goggles changed: the mods, start at
        power-on and every setting are as they were. Other programs (adb, tg, PC Display) can use the connection now.
        Connect again any time.</span>
    </div>
  {/if}

  {#if app.noneChosen && !connecting}
    <div class="note info" role="status">
      <Icon name="info" />
      <strong>No device chosen</strong>
      <span>Goggles not in the list? Check that they are switched on and connected with a suitable USB data cable (see below), then try again.</span>
    </div>
  {/if}

  {#if app.needClick}
    <p>The goggles restarted their USB connection in a new mode. {mobile ? "Tap" : "Click"} below and choose them in the list once more
      (they may show up under a different name).</p>
  {:else if connecting}
    <ol class="stages" aria-live="polite">
      {#each stages as [key, label], i (key)}
        <li class:done={i < at} class:now={i === at}>
          <span class="mark">{#if i < at}<Icon name="check" size={14} />{/if}</span>
          <span class="label">
            {label}
            {#if i === at && key === "usb" && waitEst}
              <span class="detail">
                <span class="dtext">{waitEst.detail}</span>
                <span class="mini"><span style="width: {Math.round(waitEst.fraction * 100)}%"></span></span>
              </span>
            {/if}
          </span>
        </li>
      {/each}
    </ol>
    {#if app.connectWait}
      <div class="note info small" role="status">
        <Icon name="info" />
        <span>This firmware takes up to {formatRemaining(app.connectWait.expectedMaxS) ?? `${app.connectWait.expectedMaxS} s`} to enable USB access. Keep the goggles plugged in and don't reload the page.</span>
      </div>
    {/if}
  {:else}
    <ol class="how">
      <li>Switch the goggles on and wait for their menu.</li>
      <li>Plug them into this {mobile ? "phone" : "computer"} with a USB-C cable.</li>
      <li>{mobile ? "Tap" : "Click"} Connect{inApp ? "" : " and choose the goggles in the list"}.</li>
    </ol>
  {/if}

  <div class="row">
    {#if app.needClick}
      <button class="primary big" onclick={app.pickDevice} disabled={!!app.busy}><Icon name="plug" /> Choose the goggles</button>
    {:else}
      <button class="primary big" onclick={app.connect} disabled={!!app.busy}>
        <Icon name="plug" /> {connecting ? "Connecting…" : "Connect"}
      </button>
    {/if}
  </div>

  {#if app.claimError !== null && !connecting}<UsbClaimNote />{/if}

  {#if !connecting}
    <div class="help">
      <details open={app.noneChosen}>
        <summary>USB cable: USB-A to USB-C is the safest choice</summary>
        <p class="small">USB-C ports can take either role, so over a USB-C to USB-C cable the goggles may become the USB host,
          with this {mobile ? "phone" : "computer"} as the device. Then they don't show up in the list. A USB-A to USB-C data
          cable (not a charge-only one) avoids that: the USB-A end is always the host.</p>
        {#if mobile}
          <p class="small">Connect its USB-A plug to the phone through a USB-C (OTG) adapter with a USB-A socket.</p>
        {:else}
          <p class="small">Only USB-C ports on this computer? Plug the cable's USB-A end into a USB-C adapter with a USB-A socket.</p>
          <p class="small">Only have a USB-C to USB-C cable? Turn on <b>OTG Wired Connection</b> in the goggles under
            Settings → About, and turn it off again before you fly.</p>
        {/if}
        <p class="small">The Goggles 3 port is USB 2.0, so a faster cable (USB 3, 5 Gbit/s or more) makes no difference.</p>
      </details>
      {#if !mobile && app.claimError === null}
        <details>
          <summary>Windows: the goggles don't show up in the list</summary>
          <p class="small"><WindowsDriver /></p>
          <p class="small">Still missing after Connect? Close other programs that use the goggles, e.g. a running <code>adb</code>
            (<code>adb kill-server</code>): on Windows only one program can use them at a time.</p>
        </details>
        <details>
          <summary>Linux: permission denied or goggles don't connect</summary>
          <p class="small">Run these two commands, then replug the goggles:</p>
          <pre class="cmd">echo 'SUBSYSTEM=="usb", ATTR&#123;idVendor&#125;=="2ca3", MODE="0660", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/51-dji-goggles.rules
sudo udevadm control --reload</pre>
        </details>
      {/if}
      <details>
        <summary>What does connecting do?</summary>
        <p class="small">It turns on the goggles' developer access over USB (ADB), the way DJI's own tools do, and reads what is
          installed. Nothing on the goggles changes until you {tap} Install. A restart of the goggles turns the access off again.</p>
      </details>
      <p class="small muted">Having trouble connecting, or want to collect logs and check for other mods?
        <a href={resolve("/app/diagnostics")}>Run diagnostics</a></p>
    </div>
  {/if}

  {#if app.lines.length && (app.needClick || app.error)}
    <details><summary>Details</summary><pre class="log">{app.lines.join("\n")}</pre></details>
  {/if}
</div>

<style>
  .connect { max-width: 620px; margin-inline: auto; width: 100%; padding: 28px; gap: 18px; }
  .head { display: flex; gap: 16px; align-items: center; }
  .badge { display: inline-grid; place-items: center; width: 58px; height: 58px; border-radius: 16px; background: var(--accent-soft); color: var(--accent); flex: none; }
  .tight { gap: 4px; }
  .how { margin: 0; padding-left: 22px; display: grid; gap: 6px; color: var(--muted); }
  .how li::marker { color: var(--accent); font-weight: 700; }
  .stages { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; color: var(--muted); }
  .stages li { display: flex; gap: 12px; align-items: flex-start; }
  .label { display: grid; gap: 4px; min-width: 0; flex: 1; padding-top: 1px; }
  .detail { display: grid; gap: 6px; font-weight: 450; font-size: 13.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .mini { display: block; height: 5px; border-radius: 99px; background: var(--surface-2); overflow: hidden; max-width: 260px; }
  .mini span { display: block; height: 100%; background: var(--accent) var(--grad); border-radius: inherit; transition: width 0.3s; }
  .mark { width: 22px; height: 22px; border-radius: 50%; border: 2px solid var(--line-strong); display: inline-grid; place-items: center; flex: none; }
  .done { color: var(--ink); }
  .done .mark { background: var(--ok); border-color: var(--ok); color: var(--surface); }
  .now { color: var(--ink); font-weight: 620; }
  .now .mark { border-color: var(--accent); border-top-color: transparent; animation: spin 0.9s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .help { display: grid; gap: 4px; border-top: 1px solid var(--line); padding-top: 12px; }
  .help p { padding: 6px 0 4px; }
  .cmd { margin: 6px 0 2px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface-2); font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; }
  @media (max-width: 600px) { .connect { padding: 20px; } .connect .big { width: 100%; } }
</style>
