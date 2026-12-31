<script lang="ts">
  // The place of the mod cards while they load.
  let { text }: { text: string } = $props();
</script>

<p class="small muted" role="status">{text}</p>
<div class="mods" aria-hidden="true">
  {#each { length: 4 } as _}
    <div class="skeleton"><span class="picture"></span><span class="line"></span><span class="line"></span><span class="line"></span></div>
  {/each}
</div>

<style>
  .mods { display: grid; gap: 16px; grid-template-columns: repeat(auto-fill, minmax(min(290px, 100%), 1fr)); }
  .skeleton { display: grid; gap: 10px; padding-bottom: 18px; overflow: hidden; border: 1px solid var(--line); border-radius: var(--r); background: var(--surface); }
  .skeleton span { background: var(--surface-2); animation: pulse 1.4s ease-in-out infinite alternate; }
  .picture { aspect-ratio: 16 / 9; }
  .line { width: 75%; height: 12px; margin-inline: 16px; border-radius: 6px; }
  .picture + .line { width: 45%; height: 18px; margin-block: 6px 2px; }
  .line:last-child { width: 60%; }
  @keyframes pulse { to { opacity: 0.45; } }
</style>
