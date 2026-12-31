<script lang="ts">
  // One look for every error: a red note with the message, optional actions, scrolled into view
  // when it shows up below the fold.
  import type { Snippet } from "svelte";
  import { resolve } from "$app/paths";
  import Icon from "./Icon.svelte";
  import Message from "./Message.svelte";
  import ReportButtons from "./ReportButtons.svelte";

  let { text, title = "Something went wrong", onretry, ondismiss, report = false, scroll = false, children }: {
    text: string;
    title?: string;
    onretry?: () => void;
    ondismiss?: () => void;
    /** offer the support report and the diagnostics: for what went wrong with the goggles */
    report?: boolean;
    scroll?: boolean;
    children?: Snippet;
  } = $props();
  let note = $state<HTMLElement>();
  $effect(() => { if (scroll && text) note?.scrollIntoView({ block: "nearest", behavior: "smooth" }); });
</script>

<div class="note bad" role="alert" bind:this={note}>
  <Icon name="alert" />
  <strong>{title}</strong>
  <Message {text} />
  {@render children?.()}
  {#if onretry || ondismiss || report}
    <div class="row between">
      <div class="row">
        {#if onretry}<button class="small" onclick={onretry}><Icon name="refresh" size={16} /> Retry</button>{/if}
        {#if report}
          <ReportButtons />
          <a class="btn small" href={resolve("/app/diagnostics")}><Icon name="stethoscope" size={16} /> Diagnostics</a>
        {/if}
      </div>
      {#if ondismiss}<button class="small" onclick={ondismiss}><Icon name="close" size={16} /> Dismiss</button>{/if}
    </div>
  {/if}
</div>

<style>
  /* clear of the banners that stay on screen */
  .note { scroll-margin-top: calc(var(--banners, 0px) + 16px); }
</style>
