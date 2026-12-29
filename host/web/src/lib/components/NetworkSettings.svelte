<script lang="ts">
  // core.network's settings: the hotspot, the network to join and the mDNS name. Each one is live: the
  // goggles take it up at once, so each is saved as soon as it is changed (the link is switched on and
  // off with More → Network on the goggles, not here).
  import { untrack } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import { parseConfig, settingShown } from "#core/mod/manifest.ts";
  import { checkedEdit, formConfig, NETWORK_ID, NETWORK_MANIFEST } from "#core/network-settings.ts";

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
      Changes apply and save to the goggles at once. The link itself is switched on and off with More → Network on the goggles.
    </p>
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
            <input id="network-{key}" type={f.secret ? "password" : "text"} value={String(values[key] ?? f.default)}
              aria-invalid={refused[key] ? "true" : undefined}
              oninput={(e) => edit(key, e.currentTarget.value, false)} onchange={(e) => edit(key, e.currentTarget.value)} /></label>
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
</style>
