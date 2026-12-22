<script lang="ts">
  // What Windows needs to reach the goggles: a browser cannot use DJI's USB driver, the desktop app can.
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import { desktopBridge } from "#web/desktop.ts";
  let inApp = $state(false);
  onMount(() => { inApp = !!desktopBridge(); });
</script>

{#if inApp}Install <b>DJI Assistant 2</b>, which brings the USB driver this app uses, then replug the goggles.
{:else}Use the <a href="{resolve("/")}#desktop">tinkerglass desktop app</a>: it works with the USB driver that <b>DJI Assistant 2</b> installs, which a browser cannot use.
{/if}
If that does not work: with <a href="https://zadig.akeo.ie" target="_blank" rel="noopener">Zadig</a>, Options → List All Devices, choose <b>BULK Interface (Interface 4)</b>, WinUSB, Replace Driver, then replug.
