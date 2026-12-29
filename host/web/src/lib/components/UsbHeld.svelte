<script lang="ts">
  // Another program has the goggles: the desktop app can say which, and stop an adb server.
  import { app } from "#web/app.svelte.ts";
</script>

{#if app.held}
  {#if app.held.programs.length}<span class="small">The goggles are open in: <strong>{app.held.programs.join(", ")}</strong></span>
  {:else if app.held.adb}<span class="small">An <strong>adb</strong> server is running on this computer; it takes every device in ADB mode.</span>{/if}
  {#if app.held.adb}
    <div class="row"><button class="primary" onclick={() => void app.stopAdb()} disabled={!!app.busy}>Stop adb and continue</button></div>
  {/if}
{/if}
