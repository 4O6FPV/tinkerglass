<script lang="ts">
  // Memory (RAM) and per-partition storage of the goggles, compact; read-only (/proc/meminfo,
  // df), by the overview.
  import { formatKb, sdCard, storagePurpose, type SystemInfo } from "#core/sysinfo.ts";

  let { info, indexedBytes, ram }: { info: SystemInfo | null; indexedBytes?: number; ram: boolean } = $props();

  const rows = $derived.by(() => {
    if (!info) return [];
    const out: { label: string; used: number; total: number; detail: string; purpose?: string }[] = [];
    const m = info.memory;
    if (m) {
      const used = m.totalKb - m.availableKb;
      out.push({ label: "RAM", used, total: m.totalKb, detail: `${formatKb(m.availableKb)} available of ${formatKb(m.totalKb)}` });
    }
    const sd = sdCard(info.disks);
    for (const d of info.disks)
      out.push({ label: d === sd ? "SD card" : d.mount, purpose: d === sd ? "Recordings and media" : storagePurpose(d.mount), used: d.usedKb, total: d.totalKb, detail: `${formatKb(d.freeKb)} free of ${formatKb(d.totalKb)}` });
    return out;
  });
</script>

{#if rows.length || indexedBytes !== undefined}
  <div class="card sys">
    <h3>Memory and storage</h3>
    {#if indexedBytes !== undefined}
      {@const kb = Math.ceil(indexedBytes / 1024)}
      <div class="small">Active tinkerglass files{ram ? " in RAM" : ""} · <strong>{kb < 1024 ? kb + " KB" : formatKb(kb)}</strong>
        <div class="muted">Indexed files only. Excludes settings, logs, older versions and filesystem overhead.</div>
      </div>
    {/if}
    <div class="rows small">
      {#each rows as r (r.label)}
        {@const pct = Math.min(100, Math.round((r.used / r.total) * 100))}
        <div class="name mono">{r.label}</div>
        <div class="bar" class:warn={pct >= 80} class:bad={pct >= 95} role="meter" aria-label={r.label} aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct}><span style:width="{pct}%"></span></div>
        <div class="muted">{pct}% · {r.detail}</div>
        {#if r.purpose}<div class="purpose muted">{r.purpose}</div>{/if}
      {/each}
    </div>
  </div>
{/if}

<style>
  .sys { gap: 10px; }
  .rows { display: grid; grid-template-columns: max-content minmax(60px, 1fr) minmax(0, max-content); gap: 6px 14px; align-items: center; }
  .purpose { grid-column: 1 / -1; margin: -4px 0 6px; }
  .bar { height: 8px; border-radius: 4px; background: var(--surface-2); overflow: hidden; }
  .bar span { display: block; height: 100%; background: var(--accent); }
  .bar.warn span { background: var(--warn); }
  .bar.bad span { background: var(--bad); }
  @media (max-width: 600px) {
    .rows { grid-template-columns: max-content 1fr; }
    .rows .muted { grid-column: 1 / -1; margin-top: -4px; }
  }
</style>
