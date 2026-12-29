<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "#web/components/Icon.svelte";
  import { isDismissed, keepDismissed } from "#web/notices.ts";

  let { id, tone, title, more = "Why?", testid, children }: {
    /** unique per notification: closing it is remembered under this */
    id: string;
    tone: "warn" | "bad";
    /** stays on screen; the children open on a tap on it. A snippet renders its argument,
        the label of that tap, right after its headline */
    title: string | Snippet<[Snippet]>;
    /** label of that tap */
    more?: string;
    testid?: string;
    children?: Snippet;
  } = $props();

  let closed = $state<string>();
  const hidden = $derived(closed === id || isDismissed(id));

  function dismiss() {
    keepDismissed(id);
    closed = id;
  }
</script>

{#snippet why()}
  {#if children}<span class="why">{more}</span>{/if}
{/snippet}

{#snippet head()}
  <Icon name="alert" size={18} />
  {#if typeof title === "string"}<span><strong>{title}</strong> {@render why()}</span>{:else}{@render title(why)}{/if}
{/snippet}

{#if !hidden}
  <div class="banner {tone}" role="alert" data-notice={id} data-testid={testid}>
    {#if children}
      <details class="wrap inner">
        <summary>{@render head()}</summary>
        <span class="body">{@render children()}</span>
      </details>
    {:else}
      <div class="wrap inner"><div class="head">{@render head()}</div></div>
    {/if}
    <button type="button" class="close" onclick={dismiss} aria-label="Dismiss notification" title="Dismiss">
      <!-- a disc with the cross cut out: the banner shows through it -->
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
        <path fill="currentColor" fill-rule="evenodd" d="M12 0a12 12 0 1 0 0 24a12 12 0 1 0 0-24zM8.5 7L12 10.5L15.5 7L17 8.5L13.5 12L17 15.5L15.5 17L12 13.5L8.5 17L7 15.5L10.5 12L7 8.5z" />
      </svg>
    </button>
  </div>
{/if}

<style>
  .banner { position: relative; color: var(--ink); font-size: 15px; padding-block: 8px; border-bottom: 3px solid; }
  .warn { background: var(--warn-soft); border-color: var(--warn); }
  .bad { background: var(--bad-soft); border-color: var(--bad); }
  /* room for the close button */
  .inner { padding-right: calc(48px + env(safe-area-inset-right, 0px)); }
  .close { position: absolute; top: 12px; right: max(10px, env(safe-area-inset-right, 0px)); width: 16px; height: 16px; min-height: 0;
    padding: 0; border: 0; border-radius: 50%; background: none; }
  /* folded: level with the icon; open: with the title's first line */
  .banner:has(details:not([open])) .close { top: 0; bottom: 0; margin-block: auto; }
  /* the colour of the banner's icon */
  .warn :global(summary svg), .warn .head :global(svg), .warn .why, .warn .close, .warn .close:hover:not(:disabled) { color: var(--warn); }
  .bad :global(summary svg), .bad .head :global(svg), .bad .why, .bad .close, .bad .close:hover:not(:disabled) { color: var(--bad); }
  .close:hover:not(:disabled) { filter: brightness(1.2); }
  /* a larger target around the small circle; wider than the margin it would scroll the page sideways */
  .close::after { content: ""; position: absolute; inset: -10px; }
  summary, .head { display: flex; gap: 8px; align-items: center; font-weight: inherit; list-style: none; }
  summary::-webkit-details-marker { display: none; }
  summary :global(svg), .head :global(svg) { flex: none; }
  /* titles may come from the caller's snippet */
  summary :global(strong), .head :global(strong) { font-weight: 700; }
  .why { white-space: nowrap; padding-left: 4px; font-size: 13.5px; font-weight: 400; text-decoration: underline; }
  details[open] .why { display: none; }
  .body { display: block; max-width: 90ch; padding: 4px 0 0 26px; font-size: 14px; }
  @media (max-width: 600px) {
    summary, .head { min-height: 44px; }
    .banner { font-size: 14px; padding-block: 4px; }
    .body { font-size: 13.5px; }
  }
</style>
