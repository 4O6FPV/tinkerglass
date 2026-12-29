<script lang="ts">
  // The goggles' clock and the button that sets it to this device's time.
  import { clockOffset, describeOffset, formatWall, formatZone, hostZoneMin, readClock, wholeHours } from "#core/clock.ts";
  import { app } from "#web/app.svelte.ts";
  import Icon from "./Icon.svelte";

  $effect(() => {
    const g = app.g;
    if (!g || app.busy || app.clock) return;
    let live = true;
    readClock(g.device()).then((c) => { if (live) app.clock = c; }, (e) => app.log(`clock: ${e instanceof Error ? e.message : String(e)}`));
    return () => { live = false; };
  });

  const c = $derived(app.clock);
  const offset = $derived(c ? describeOffset(clockOffset(c)) : "");
  const zone = $derived.by(() => { void c; return hostZoneMin(); });   // this device may have travelled since
</script>

<div class="card">
  <div class="row between">
    <div class="stack tight">
      <h3>Clock</h3>
      <p class="muted small">
        {#if c}{offset === "in step" ? "The goggles show the same time as this device." : `The goggles are ${offset}: at the last check they showed ${formatWall(c.wall)}.`}
        {:else}Sets the goggles to this device's date, time and time zone.{/if}
        Recordings are dated with it. Don't sync while recording or flying.
      </p>
      {#if c && c.zoneMin !== zone}
        <p class="muted small">The goggles' time zone is {formatZone(c.zoneMin)}, this device's {formatZone(zone)}, so a computer shows recordings with another time.
          {c.zoneMin === wholeHours(zone) ? "The goggles keep whole hours only." : "A sync sets the zone too."}</p>
      {/if}
    </div>
    <button onclick={app.syncClock} disabled={!!app.busy || app.lost || !app.g}><Icon name="clock" size={18} /> Sync clock</button>
  </div>
</div>
