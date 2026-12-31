<script lang="ts">
  // A mod's details over the catalogue: the page under it (the installer's choices, the filters)
  // stays as it is. A new tab (middle or Ctrl click on the name) still opens the mod's own page.
  // The dialog has a history entry of its own (shallow, same URL), so Back closes it.
  import { onMount, type Snippet } from "svelte";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import type { ModDetailsTarget } from "#web/mod-details.ts";
  import ModDetail from "./ModDetail.svelte";
  import Icon from "./Icon.svelte";
  import { authorNames, type Manifest } from "#core/mod/manifest.ts";
  import { modIcon } from "#web/mod-icons.ts";

  let { id, target, manifest, version, pictures, onclose, top, footer }: {
    id: string;
    target: ModDetailsTarget;
    /** what the header names until the details are read, and the version on the goggles */
    manifest?: Manifest;
    version?: string;
    /** shown where the version has none */
    pictures?: string[];
    onclose: () => void;
    /** above the details */
    top?: Snippet;
    /** stays in view below them; it has the choice of versions, which the details then leave out */
    footer?: Snippet;
  } = $props();
  // another release chosen in the details replaces what the dialog shows
  let shown = $derived(target);
  let read = $derived<Manifest | undefined>(manifest);
  const authors = $derived(read ? authorNames(read).join(", ") : "");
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
<dialog bind:this={dialog} aria-labelledby="mod-details-name" onclose={closed}
  onclick={(e) => { if (e.target === dialog) dialog.close(); }}>
  <header>
    <span class="mod-icon"><Icon name={modIcon(id)} size={22} /></span>
    <div>
      <h2 id="mod-details-name">{read?.name ?? id}</h2>
      <p>{[version ?? read?.version, authors && `by ${authors}`].filter(Boolean).join(" · ")}</p>
    </div>
    <button class="close" aria-label="Close" onclick={() => dialog.close()}><Icon name="close" stroke={2.4} /></button>
  </header>
  <div class="content">
    {@render top?.()}
    <ModDetail target={shown} {pictures} ontarget={(next) => { shown = next; }} picker={!footer} onmanifest={(value) => { read = value; }} />
  </div>
  {@render footer?.()}
</dialog>

<style>
  dialog {
    width: min(820px, calc(100vw - 48px));
    max-width: none;
    height: 860px;
    max-height: calc(100dvh - 64px);
    padding: 0;
    overflow: hidden;
    border: none;
    border-radius: 16px;
    background: var(--surface);
    color: inherit;
    box-shadow: 0 24px 60px rgb(0 0 0 / 0.35);
  }
  dialog[open] {
    display: flex;
    flex-direction: column;
  }
  dialog::backdrop {
    background: rgb(4 16 18 / 0.62);
  }
  header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 16px 16px 16px 24px;
    border-bottom: 1px solid var(--line-strong);
    line-height: 1.5;
  }
  header > div {
    flex: 1;
    min-width: 0;
  }
  h2 {
    font-size: 22px;
    font-weight: 740;
    line-height: 1.2;
    letter-spacing: -0.02em;
  }
  header p {
    overflow: hidden;
    color: var(--muted);
    font-size: 14px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mod-icon {
    flex: none;
    display: grid;
    place-items: center;
    width: 42px;
    height: 42px;
    border-radius: 12px;
    background: var(--accent-soft);
    color: var(--accent);
  }
  .content {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
  }
  .close {
    flex: none;
    width: 44px;
    height: 44px;
    padding: 0;
    border-radius: 50%;
  }
  @media (max-width: 600px) {
    dialog {
      width: 100%;
      height: calc(100dvh - 24px);
      max-height: none;
      margin: 24px 0 0;
      border-radius: 16px 16px 0 0;
    }
  }
</style>
