<script lang="ts">
  // Goes on without the mod that most likely stopped tinkerglass: it is switched off on the Mods page, where the user
  // still presses Apply.
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import { app } from "#web/app.svelte.ts";
  import { draft } from "#web/mod-draft.svelte.ts";
  import type { NamedMod } from "#web/mod-review.ts";

  let { mod, onclick = open, disabled = false }: {
    mod: NamedMod;
    /** where the Mods page is open already */
    onclick?: (mod: NamedMod) => void;
    disabled?: boolean;
  } = $props();

  function open(mod: NamedMod) {
    const { error, failed } = app;
    draft.without = mod;
    if (failed) app.error = app.failed = null;
    const stayed = () => {
      draft.without = null;
      if (failed && !app.error) { app.error = error; app.failed = failed; }
    };
    // to save the settings first: a navigation that the user declined ends without an error
    goto(resolve("/app/install")).then(() => { if (page.route.id !== "/app/install") stayed(); }, stayed);
  }
</script>

{#if app.canLeaveOut(mod.id)}
  <button type="button" class="primary" onclick={() => onclick(mod)} disabled={disabled || !!app.busy}>Apply without {mod.name}</button>
{/if}
