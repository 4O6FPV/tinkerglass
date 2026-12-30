<script lang="ts">
  import { firmwareInfo, firmwareListText } from "#core/contract.ts";
  import Icon from "./Icon.svelte";

  const tested = (platform: string) => firmwareListText(firmwareInfo(null, platform).supported);
</script>

<div class="note warn" data-testid="experimental-warning">
  <Icon name="alert" />
  <strong>Experimental software.</strong>
  <span>
    tinkerglass is early and not made or supported by DJI. It has been tested only with firmware
    {tested("zv902")} on the Goggles 3 and {tested("zv300")} on the Goggles N3. Installing it can have unexpected effects on your goggles, and you use it at your own risk. Repeated crashes
    or an unhealthy start fall back to the stock menu, and stock system files are never changed.
  </span>
</div>
