<script lang="ts">
  // A mod's details over the catalogue: the page under it (the installer's choices, the filters)
  // stays as it is. A new tab (middle or Ctrl click on the name) still opens the mod's own page.
  // The dialog has a history entry of its own (shallow, same URL), so Back closes it.
  import { onMount, untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import type { ModDetailsTarget } from "#web/mod-details.ts";
  import ModDetail from "./ModDetail.svelte";
  import Icon from "./Icon.svelte";

  let { target, onclose }: { target: ModDetailsTarget; onclose: () => void } = $props();
  // another release chosen in the dialog replaces what it shows
  let shown = $state<ModDetailsTarget>(untrack(() => target));
  let dialog: HTMLDialogElement;
  /** the dialog's history entry was entered: leaving it (Back) closes the dialog */
  let entered = false;

  onMount(() => {
    dialog.showModal();
    void goto(page.url.href, { shallow: true, state: { modDetails: true } });
  });
  $effect(() => {
    if (page.state.modDetails) entered = true;
    else if (entered && dialog.open) dialog.close();
  });
  // closed by its button, Escape or the backdrop: its history entry goes too
  function closed() {
    if (page.state.modDetails) history.back();
    onclose();
  }
</script>

<!-- a click on the backdrop lands on the dialog element itself, not on its content -->
<dialog bind:this={dialog} aria-label="Mod details" onclose={closed}
  onclick={(e) => { if (e.target === dialog) dialog.close(); }}>
  <button class="close" aria-label="Close" onclick={() => dialog.close()}><Icon name="close" size={18} /></button>
  <div class="content">
    <ModDetail target={shown} ontarget={(next) => { shown = next; }} />
  </div>
</dialog>

<style>
  dialog {
    width: min(1040px, calc(100vw - 32px));
    max-height: calc(100dvh - 32px);
    padding: 0;
    overflow: hidden;
    border: none;
    border-radius: 16px;
    background: var(--bg);
    color: inherit;
    box-shadow: var(--shadow-lg);
  }
  dialog::backdrop {
    background: color-mix(in srgb, var(--bg) 60%, rgb(0 0 0 / 0.35));
    backdrop-filter: blur(3px);
  }
  /* the content scrolls under the button, which stays in the corner */
  .content {
    max-height: calc(100dvh - 32px);
    overflow-y: auto;
    box-sizing: border-box;
    padding: 24px;
  }
  .close {
    position: absolute;
    top: 12px;
    right: 12px;
    z-index: 1;
    display: inline-grid;
    place-items: center;
    padding: 6px;
    border-radius: 999px;
    background: var(--surface);
    box-shadow: var(--shadow);
  }
</style>
