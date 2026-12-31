<script lang="ts">
  // What Apply downloads, and the free space on the goggles. The size on them is only known once the check has unpacked
  // the archives (InstallSpace).
  import { app } from "#web/app.svelte.ts";
  import { formatKb, storageEstimate } from "#core/sysinfo.ts";

  let { bytes }: { /** null: not known */ bytes: number | null } = $props();
  let freeKb = $state<number | null>(null);
  $effect(() => {
    const goggles = app.g;
    freeKb = null;
    if (!goggles) return;
    let active = true;
    goggles.systemInfo().then(({ disks }) => { if (active) freeKb = storageEstimate({ vendor: 1, data: 0 }, disks)[0].freeKb ?? null; }, () => {});
    return () => { active = false; };
  });
</script>

{#if bytes || freeKb !== null}
  <p>
    {#if bytes}<span>Download <strong>{formatKb(Math.ceil(bytes / 1024))}</strong></span>{/if}
    {#if freeKb !== null}<span class="muted">{formatKb(freeKb)} free on the goggles</span>{/if}
  </p>
{/if}

<style>
  p { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 12px; font-size: 14px; }
  strong { font-weight: 680; }
</style>
