<script lang="ts">
  // the desktop app's settings without goggles too (its menu and tray open this); connected, Overview has them as a tab
  import { resolve } from "$app/paths";
  import DesktopSettings from "#web/components/DesktopSettings.svelte";
  import Icon from "#web/components/Icon.svelte";
  import { desktopBridge } from "#web/desktop.ts";
</script>

<svelte:head><title>tinkerglass — settings</title></svelte:head>

<section class="wrap stack page">
  <div class="row between">
    <h1>Settings</h1>
    <a class="btn" href={resolve("/app")}><Icon name="goggles" size={18} /> Back to the goggles</a>
  </div>
  {#if desktopBridge()}<DesktopSettings />{:else}<p>These settings belong to the <a href={resolve("/") + "#desktop"}>desktop app</a>.</p>{/if}
</section>
