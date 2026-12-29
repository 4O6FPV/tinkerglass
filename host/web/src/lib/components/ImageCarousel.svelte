<script lang="ts">
  // The screenshots of a mod card. The proxy only has what it cached: an image that fails to load is left out.
  import Icon from "./Icon.svelte";

  let { images, name }: { images: string[]; name: string } = $props();

  let index = $state(0);
  let failed = $state<string[]>([]);
  const shown = $derived(images.filter((url) => !failed.includes(url)));
  const current = $derived(shown.length ? index % shown.length : 0);
  const step = (by: number) => { index = (current + by + shown.length) % shown.length; };
</script>

<div class="carousel">
  {#if shown.length}
    <img src={shown[current]} alt={`${name} screenshot ${current + 1} of ${shown.length}`} loading="lazy"
      onerror={() => { failed = [...failed, shown[current]]; }} />
  {/if}
  {#if shown.length > 1}
    <button type="button" class="arrow previous" aria-label="Previous image" onclick={() => step(-1)}><Icon name="chevron" size={18} /></button>
    <button type="button" class="arrow next" aria-label="Next image" onclick={() => step(1)}><Icon name="chevron" size={18} /></button>
  {/if}
</div>

<style>
  .carousel { display: grid; aspect-ratio: 16 / 9; min-width: 0; background: linear-gradient(135deg, #1d3a40, #101c26); }
  .carousel > * { grid-area: 1 / 1; }
  img { width: 100%; height: 0; min-height: 100%; object-fit: cover; }
  .arrow { align-self: center; display: grid; place-items: center; width: 34px; height: 34px; min-height: 0; margin: 0 8px; padding: 0;
    border: 0; border-radius: 50%; background: rgb(0 0 0 / 0.55); color: #fff; box-shadow: none; }
  .arrow:hover { background: rgb(0 0 0 / 0.8); }
  .previous { justify-self: start; }
  .previous :global(svg) { transform: rotate(180deg); }
  .next { justify-self: end; }
</style>
