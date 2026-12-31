<script lang="ts">
  // The screenshots of a mod card. The proxy only has what it cached: an image that fails to load is left out.
  import Icon, { type IconName } from "./Icon.svelte";

  let { images, name, icon, controls = true, thumbs = false, onopen }: {
    images: string[];
    name: string;
    /** shown until there is a picture, and where there is none */
    icon?: IconName;
    controls?: boolean;
    /** the whole picture, with small ones below to choose from in place of the arrows */
    thumbs?: boolean;
    /** a click on the picture; what it opens has a link of its own, so the picture is no second tab stop */
    onopen?: () => void;
  } = $props();

  let index = $state(0);
  let failed = $state<string[]>([]);
  const shown = $derived(images.filter((url) => !failed.includes(url)));
  const current = $derived(shown.length ? index % shown.length : 0);
  /** Leaves a picture out; the one on show stays. */
  function fail(url: string) {
    if (failed.includes(url)) return;
    const now = shown[current];
    failed = [...failed, url];
    if (url !== now) index = shown.indexOf(now);
  }
  const step = (by: number) => { index = (current + by + shown.length) % shown.length; };
</script>

{#snippet picture(alt: string)}
  {#if icon}<span class="icon"><Icon name={icon} size={56} /></span>{/if}
  {#if shown.length}
    <img src={shown[current]} {alt} loading="lazy"
      onerror={() => fail(shown[current])} />
  {/if}
{/snippet}

<div class="carousel" class:thumbs>
  {#if onopen}<button type="button" class="open" tabindex="-1" aria-hidden="true" onclick={onopen}>{@render picture("")}</button>
  {:else}{@render picture(`${name} screenshot ${current + 1} of ${shown.length}`)}{/if}
  {#if controls && !thumbs && shown.length > 1}
    <button type="button" class="arrow previous" aria-label="Previous image" onclick={() => step(-1)}><Icon name="chevron" size={18} /></button>
    <button type="button" class="arrow next" aria-label="Next image" onclick={() => step(1)}><Icon name="chevron" size={18} /></button>
  {/if}
</div>
{#if thumbs && shown.length > 1}
  <div class="row">
    {#each shown as url, i (url)}
      <button type="button" aria-label="Picture {i + 1} of {shown.length}" aria-pressed={i === current} onclick={() => { index = i; }}><img src={url} alt="" loading="lazy" onerror={() => fail(url)} /></button>
    {/each}
  </div>
{/if}

<style>
  .carousel { display: grid; aspect-ratio: 16 / 9; min-width: 0; background: linear-gradient(135deg, #1d3a40, #101c26); }
  .carousel > * { grid-area: 1 / 1; }
  img { width: 100%; height: 0; min-height: 100%; object-fit: cover; }
  .carousel.thumbs { max-height: 420px; width: 100%; background: #0c1416; }
  .thumbs img { object-fit: contain; }
  .row { flex-wrap: nowrap; gap: 8px; padding: 18px 24px 0; overflow-x: auto; }
  .row button { flex: none; width: 112px; min-height: 0; padding: 0; overflow: hidden; border: 2px solid transparent; }
  .row button[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); }
  .row img { display: block; height: auto; min-height: 0; aspect-ratio: 16 / 9; }
  .open { display: grid; height: 0; min-height: 100%; padding: 0; border: 0; border-radius: 0; background: none; overflow: hidden; }
  .open:active:not(:disabled) { transform: none; }
  .open > :global(*) { grid-area: 1 / 1; }
  .open img { height: 100%; transition: transform 0.3s; }
  .open:hover img { transform: scale(1.03); }
  .icon { display: grid; place-items: center; color: #5fd4c4; }
  .arrow { align-self: center; display: grid; place-items: center; width: 34px; height: 34px; min-height: 0; margin: 0 8px; padding: 0;
    border: 0; border-radius: 50%; background: rgb(0 0 0 / 0.55); color: #fff; box-shadow: none; }
  .arrow:hover { background: rgb(0 0 0 / 0.8); }
  .previous { justify-self: start; }
  .previous :global(svg) { transform: rotate(180deg); }
  .next { justify-self: end; }
</style>
