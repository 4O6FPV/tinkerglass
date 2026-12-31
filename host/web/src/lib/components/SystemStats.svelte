<script lang="ts">
  // Memory (RAM) and per-partition storage of the goggles, compact, with tinkerglass' share as a
  // part of its own; read-only (/proc/meminfo, df, du), by the overview.
  import { formatKb, sdCard, storagePurpose, type SystemInfo } from "#core/sysinfo.ts";

  let { info }: { info: SystemInfo | null } = $props();

  interface Row { label: string; used: number; total: number; detail: string; own: number; purpose: string; main: boolean; fixed?: boolean }
  const NAMES: Record<string, string> = { "/vendor": "Where mods are installed", "/data": "Settings and data" };
  const rows = $derived.by(() => {
    if (!info) return [];
    const out: Row[] = [];
    const m = info.memory, own = info.own ?? {};
    if (m)
      out.push({ label: "Memory", used: m.totalKb - m.availableKb, total: m.totalKb, own: 0, purpose: "", main: true,
        detail: `${formatKb(m.availableKb)} free of ${formatKb(m.totalKb)}` });
    const sd = sdCard(info.disks);
    for (const d of info.disks)
      out.push({ label: d === sd ? "SD card" : NAMES[d.mount] ?? d.mount, main: d === sd || d.mount in NAMES, used: d.usedKb, total: d.totalKb, own: own[d.mount] ?? 0,
        purpose: d === sd || d.mount in NAMES ? "" : storagePurpose(d.mount), fixed: d.mount === "/system",
        detail: `${formatKb(d.freeKb)} free of ${formatKb(d.totalKb)}` });
    return out;
  });
</script>

{#snippet meter(r: Row)}
  {@const pct = Math.min(100, Math.round((r.used / r.total) * 100))}
  {@const own = Math.min(r.own, r.used)}
  <div>
    <div class="head"><span class="name">{r.label}</span><span class="muted">{r.detail}</span></div>
    <div class="bar" class:warn={pct >= 80 && !r.fixed} class:bad={pct >= 95 && !r.fixed} role="meter" aria-label={r.label} aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct}>
      {#if own}<span class="own" style:width="{(own / r.total) * 100}%"></span>{/if}
      <span style:width="{((r.used - own) / r.total) * 100}%"></span>
    </div>
    {#if own}<div class="key muted"><i aria-hidden="true"></i>tinkerglass {formatKb(own)}</div>{/if}
    {#if r.purpose}<div class="key muted">{r.purpose}</div>{/if}
  </div>
{/snippet}

{#if rows.length}
  <div class="setting sys">
    <h3>Memory and storage</h3>
    {#each rows.filter((r) => r.main) as r (r.label)}{@render meter(r)}{/each}
    {#if rows.some((r) => !r.main)}<details><summary>The goggles' other storage</summary>
      <div class="rest">{#each rows.filter((r) => !r.main) as r (r.label)}{@render meter(r)}{/each}</div></details>{/if}
  </div>
{/if}

<style>
  .sys { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
  .rest { display: grid; gap: 16px; padding-top: 10px; }
  h3 { margin-bottom: -4px; }
  .head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 12px; font-size: 14.5px; font-variant-numeric: tabular-nums; }
  .name { font-weight: 620; }
  summary { color: var(--muted); font-size: 13.5px; }
  .key { display: flex; align-items: center; gap: 7px; margin-top: 4px; font-size: 13.5px; }
  .key i { width: 10px; height: 10px; border-radius: 3px; background: var(--accent); }
  .bar { display: flex; height: 8px; margin-top: 6px; overflow: hidden; border-radius: 999px; background: var(--surface-2); }
  .bar span { height: 100%; background: color-mix(in srgb, var(--muted) 55%, transparent); }
  .bar.warn span { background: var(--warn); }
  .bar.bad span { background: var(--bad); }
  /* a few hundred KB still show */
  .bar .own { background: var(--accent); min-width: 3px; }
</style>
