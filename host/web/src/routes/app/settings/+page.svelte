<script lang="ts">
  // the desktop app's settings, which need no goggles
  import { resolve } from "$app/paths";
  import DesktopSettings from "#web/components/DesktopSettings.svelte";
  import { desktopBridge } from "#web/desktop.ts";
</script>

<svelte:head><title>tinkerglass — settings</title></svelte:head>

<section class="wrap stack page">
  <h1>Settings</h1>
  {#if desktopBridge()}<DesktopSettings />{:else}<p>These settings belong to the <a href={resolve("/") + "#desktop"}>desktop app</a>.</p>{/if}
</section>
