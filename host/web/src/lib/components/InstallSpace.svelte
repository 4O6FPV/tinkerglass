<script lang="ts">
  import { app } from "#web/app.svelte.ts";
  import { backendOf } from "#core/backend.ts";
  import { makePlan, type Plan } from "#core/plan.ts";
  import { formatKb, storageEstimate, type Disk } from "#core/sysinfo.ts";

  let { plan, mods }: { plan?: Plan; mods?: string[] } = $props();
  let disks = $state<Disk[]>([]);
  let bytes = $state<{ vendor: number; data: number } | null>(null);
  let failed = $state(false);
  const rows = $derived(bytes ? storageEstimate(bytes, disks) : []);
  const size = (kb: number) => kb < 1024 ? `${kb} KB` : formatKb(kb);

  // Changing the selection only recalculates the plan, never the device readings.
  $effect(() => {
    const goggles = app.g;
    disks = [];
    if (!goggles) return;
    let active = true;
    goggles.systemInfo().then((info) => { if (active) disks = info.disks; }, () => {});
    return () => { active = false; };
  });

  $effect(() => {
    const fw = app.fw, bundle = app.bundle;
    bytes = null;
    failed = false;
    if (!fw) return;
    const selected = plan ? Promise.resolve(plan)
      : bundle && mods ? makePlan(bundle, { mods, bootStart: false }, fw.version, fw.platform) : null;
    if (!selected) return;
    let active = true;
    selected.then((p) => backendOf(fw).installBytes(p, fw)).then(
      (result) => { if (active) bytes = result; },
      () => { if (active) failed = true; },
    );
    return () => { active = false; };
  });
</script>

{#if bytes}
  <section class="small" aria-label="Permanent install size">
    <strong>Estimated permanent install · {size(Math.ceil((bytes.vendor + bytes.data) / 1024))}</strong>
    {#each rows as row (row.mount)}
      <div class:warn={row.exceedsFree || row.remainingKb === 0}>
        <code>{row.mount}</code> · {size(row.sizeKb)} in files · {row.freeKb === undefined ? "free space unknown" : size(row.freeKb) + " free"}
        {#if row.remainingKb !== undefined}
          {#if row.remainingKb < 0} · Short by {size(-row.remainingKb)}
          {:else if row.remainingKb === 0} · No space left for temporary files
          {:else} · {size(row.remainingKb)} left before overhead{/if}
        {/if}
      </div>
    {/each}
    <div class="muted">File sizes before replacing existing files. Temporary copies, backups and logs can need extra space.</div>
  </section>
{:else if failed}
  <p class="small muted">Install size unavailable for this selection.</p>
{/if}
