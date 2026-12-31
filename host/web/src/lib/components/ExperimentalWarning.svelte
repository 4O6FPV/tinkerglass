<script lang="ts">
  import { firmwareInfo, firmwareListText } from "#core/contract.ts";
  import Icon from "./Icon.svelte";

  let { short = false }: { short?: boolean } = $props();
  const tested = (platform: string) => firmwareListText(firmwareInfo(null, platform).supported);
</script>

<div class="note warn" data-testid="experimental-warning">
  <Icon name="alert" />
  {#if short}<span>tinkerglass is experimental and not made or supported by DJI. It is tested with firmware {tested("zv902")} on the
    Goggles 3 and {tested("zv300")} on the Goggles N3. You use it at your own risk.</span>
  {:else}
  <strong>Experimental software.</strong>
  <span>
    tinkerglass is early and not made or supported by DJI. It has been tested only with firmware
    {tested("zv902")} on the Goggles 3 and {tested("zv300")} on the Goggles N3. Installing it can have unexpected effects on your goggles, and you use it at your own risk. Repeated crashes
    or an unhealthy start fall back to the stock menu, and stock system files are never changed.
  </span>
  {/if}
</div>
