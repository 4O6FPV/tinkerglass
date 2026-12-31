<script lang="ts">
  // core.network: what it is doing (the link, the addresses, the mDNS name), its two switches, and its
  // settings: the hotspot, the network to join and the mDNS name. Each setting is live: the goggles take
  // it up at once, so each is saved as soon as it is changed.
  import { onMount, untrack } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import { parseConfig, settingShown } from "#core/mod/manifest.ts";
  import { checkedEdit, formConfig, NETWORK_ID, NETWORK_MANIFEST } from "#core/network-settings.ts";
  import { failureText, LINK_ENTRY, MDNS_ENTRY } from "#core/network-state.ts";
  import Icon from "./Icon.svelte";

  type Value = boolean | string | number;
  const config = NETWORK_MANIFEST.config!;
  const fields = Object.entries(config);
  let values = $state<Record<string, Value>>(parseConfig(NETWORK_MANIFEST, ""));
  let refused = $state<Record<string, string>>({});

  // read again when the settings changed anywhere (an event over the link) or after a refresh
  $effect(() => {
    const g = app.g;
    if (!g) return;
    void app.configTick;
    void app.status?.dir;
    let stale = false;
    g.getConfig(NETWORK_ID).then((c) => {
      if (stale) return;
      const fresh = parseConfig(NETWORK_MANIFEST, Object.entries(formConfig(c)).map(([k, v]) => `${k}=${v}`).join("\n"));
      untrack(() => { for (const k of Object.keys(refused)) fresh[k] = values[k]; });   // keep what was refused, as typed
      values = fresh;
    }, () => {});
    return () => { stale = true; };
  });

  // ---- what it is doing: the control link's Status.network, with the rest of the status ----
  const net = $derived(app.status?.network ?? null);
  // a switch just pressed, until the status shows it (or it has not within the bring-up's budget)
  type Pending = { on: boolean; at: number };
  let pending = $state<{ link?: Pending; mdns?: Pending }>({});
  const WAIT_MS = 100_000, FAIL_MS = 4_000, MDNS_MS = 10_000;

  // the goggles tell of a change of these files (a status event); this only asks again while a switch moves
  $effect(() => {
    const n = app.status?.network, now = Date.now();
    untrack(() => {
      const l = pending.link, m = pending.mdns;
      if (!n) return;
      if (l) {
        const here = l.on ? n.wifi.state === "up" : n.wifi.state === "down";
        if (here || now - l.at > WAIT_MS || (l.on && n.failure && n.wifi.state === "down" && now - l.at > FAIL_MS)) delete pending.link;
      }
      if (m && (n.mdns.running === m.on || now - m.at > MDNS_MS)) delete pending.mdns;
    });
  });
  onMount(() => {
    let timer: ReturnType<typeof setTimeout>, live = true;
    const tick = async () => {
      if (!live) return;
      const moving = net?.wifi.state === "starting" || net?.wifi.state === "stopping" || pending.link || pending.mdns;
      if (moving && !document.hidden && !app.busy) await app.refresh().catch(() => {});
      timer = setTimeout(tick, 1000);
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  });

  // ap_psk is no `secret` in the manifest: the goggles show it, to be typed into a phone; here it is hidden like the other
  const isPassword = (key: string, secret?: boolean) => !!secret || key === "ap_psk";
  let shown = $state<Record<string, boolean>>({});

  const running = $derived(!!app.status?.session.running);
  const linkOn = $derived(pending.link ? pending.link.on : net?.wifi.state === "starting" || net?.wifi.state === "up");
  const mdnsOn = $derived(pending.mdns ? pending.mdns.on : !!net?.mdns.running);
  async function turn(which: "link" | "mdns", on: boolean) {
    pending[which] = { on, at: Date.now() };
    const ok = await app.setNetworkSwitch(which === "link" ? LINK_ENTRY : MDNS_ENTRY, on);
    if (!ok) delete pending[which];
    else void app.refresh().catch(() => {});
  }

  const BANDS: Record<string, string> = { both: "2.4 and 5 GHz", "5low": "5 GHz", "5": "5 GHz", "24": "2.4 GHz" };
  const reading = $derived.by(() => {
    const w = net?.wifi;
    if (!w || w.state === "down") return { tone: "idle", text: "Off" };
    if (w.state === "starting") return { tone: "warn", text: w.mode === "hotspot" ? "Starting the hotspot…" : "Joining…" };
    if (w.state === "stopping") return { tone: "warn", text: "Turning off…" };
    return { tone: "ok", text: `${w.mode === "hotspot" ? "Hotspot" : "Joined"}: ${w.ssid}` };
  });

  // a value the program would refuse is not sent: the goggles keep the last good one
  const edit = (key: string, v: Value, commit = true) => {
    values[key] = v;
    if (!commit) return;
    const checked = checkedEdit(key, v);
    if ("refused" in checked) { refused[key] = checked.refused; return; }
    delete refused[key];
    void app.setConfig(NETWORK_ID, checked.send);
  };
</script>

<div class="card">
  <div class="stack tight">
    <h3>Network</h3>
    <p class="muted small">
      The goggles' own Wi-Fi hotspot, or a Wi-Fi network they join, and the name they answer to (mDNS).
      Setting changes apply and save to the goggles at once; the switches work as More → Network does on the goggles.
    </p>
  </div>

  <div class="facts" aria-live="polite">
    <div><span class="k">Wi-Fi</span><span class="v"><span class="pill {reading.tone}">{reading.text}</span>
      {#if net?.wifi.state === "up" && net.wifi.mode === "join"}<span class="small muted">{BANDS[net.wifi.band] ?? ""}</span>{/if}</span></div>
    <div><span class="k">IP address</span><span class="v">
      {#each net?.addresses ?? [] as a (a.address)}<span class="mono">{a.address}</span><span class="small muted">{a.interface}</span>{:else}<span class="muted">none</span>{/each}</span></div>
    <div><span class="k">mDNS name</span><span class="v">
      {#if net?.mdns.running && net.mdns.hostname}<span class="mono">{net.mdns.hostname}</span>
      {:else if net?.mdns.running}<span class="muted">no name set</span>{:else}<span class="muted">off</span>{/if}</span></div>
    {#if net?.wifi.state === "up" && net.wifi.mode === "hotspot"}
      <div><span class="k">Devices</span><span class="v">{#if net.devices.length}{#each net.devices as d (d.address)}<span class="mono">{d.address}</span>{#if d.name}<span class="small muted">{d.name}</span>{/if}{/each}{:else}<span class="muted">none yet</span>{/if}</span></div>
    {/if}
  </div>
  {#if net?.failure}
    {@const failed = failureText(net.failure)}
    <div class="note warn"><Icon name="alert" /><strong>{failed.title}.</strong> <span>{failed.text}</span></div>
  {/if}

  <div class="switches">
    <label class="switch"><input type="checkbox" role="switch" checked={linkOn} disabled={!!app.busy || !running || !!pending.link}
      onchange={(e) => turn("link", e.currentTarget.checked)} /> Network
      <span class="small muted">{linkOn ? "On" : "Off"}: the {String(values.mode ?? "hotspot")} link</span></label>
    <label class="switch"><input type="checkbox" role="switch" checked={mdnsOn} disabled={!!app.busy || !running || !!pending.mdns}
      onchange={(e) => turn("mdns", e.currentTarget.checked)} /> mDNS
      <span class="small muted">answers to the name above, on every network</span></label>
    {#if !running}<p class="small muted">Start the mods to use the switches.</p>{/if}
  </div>

  <form class="stack fields" onsubmit={(e) => e.preventDefault()}>
    {#each fields.filter(([, f]) => settingShown(config, f, values)) as [key, f] (key)}
      <div class="field">
        {#if f.type === "bool"}
          <label class="check"><input type="checkbox" id="network-{key}" checked={!!values[key]} onchange={(e) => edit(key, e.currentTarget.checked)} /> {f.label}</label>
        {:else if f.type === "enum"}
          <label class="small">{f.label}
            <select id="network-{key}" value={String(values[key] ?? f.default)} onchange={(e) => edit(key, e.currentTarget.value)}>
              {#each f.options ?? [] as o (o)}<option>{o}</option>{/each}
            </select></label>
        {:else if f.type === "int"}
          <label class="small">{f.label} <span class="muted">{values[key] ?? f.default}{f.unit ?? ""}</span>
            <input id="network-{key}" type="range" min={f.min ?? 0} max={f.max ?? 100} step={f.step ?? 1}
              value={Number(values[key] ?? f.default)} oninput={(e) => edit(key, Number(e.currentTarget.value), false)}
              onchange={(e) => edit(key, Number(e.currentTarget.value))} /></label>
        {:else}
          <label class="small">{f.label}
            <input id="network-{key}" type={isPassword(key, f.secret) && !shown[key] ? "password" : "text"} autocomplete="off" value={String(values[key] ?? f.default)}
              aria-invalid={refused[key] ? "true" : undefined}
              oninput={(e) => edit(key, e.currentTarget.value, false)} onchange={(e) => edit(key, e.currentTarget.value)} /></label>
          {#if isPassword(key, f.secret)}<label class="check"><input type="checkbox" bind:checked={shown[key]} /> Show</label>{/if}
        {/if}
        {#if refused[key]}<span class="small error" role="alert">Not saved: {refused[key]}</span>
        {:else if f.help}<span class="small muted">{f.help}</span>{/if}
      </div>
    {/each}
  </form>
</div>

<style>
  .tight { gap: 4px; }
  .fields { gap: 14px; }
  .field { display: grid; gap: 4px; max-width: 460px; }
  label.small { display: grid; gap: 5px; font-weight: 560; }
  .error { color: var(--bad); }
  .facts { display: flex; flex-wrap: wrap; gap: 10px 32px; padding: 12px 14px; background: var(--surface-2); border-radius: var(--r-sm); }
  .facts > div { display: grid; gap: 4px; }
  .k { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); font-weight: 650; }
  .v { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
  .switches { display: grid; gap: 12px; margin: 14px 0; }
  .switches .switch { flex-wrap: wrap; }
</style>
