<script lang="ts">
  // Goes on without the mod that most likely stopped tinkerglass: it is switched off on the Mods page, where the user
  // still presses Apply.
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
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
    // stayed, for settings that are not saved
    goto(resolve("/app/install")).catch(() => {
      draft.without = null;
      if (failed && !app.error) { app.error = error; app.failed = failed; }
    });
  }
</script>

{#if app.canLeaveOut(mod.id)}
  <button type="button" class="primary" onclick={() => onclick(mod)} disabled={disabled || !!app.busy}>Apply without {mod.name}</button>
{/if}
