<script lang="ts">
  // "Start automatically at power-on": the one switch that makes the mods persistent, with
  // when it turns itself off, the last boot and the failed-start counter. The text is
  // host/core's (the CLI prints the same). It sits inside the status card ("tinkerglass is running").
  import { app } from "#web/app.svelte.ts";
  import { bootStartNote, bootStartPause, failedStarts, lastBoot } from "#core/bootstart.ts";
  import Icon from "./Icon.svelte";

  const note = $derived(bootStartNote());
  const s = $derived(app.status);
  const bs = $derived(app.bootState);
  const pause = $derived(bootStartPause(s));
  const failed = $derived(failedStarts(s));
  const lb = $derived(lastBoot(s));
  const fmt = (d: Date) => d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  let more = $state(false);
  // the goggles never started with it on: the step after checking the mods, so it stands out until then
  const next = $derived(bs === "off" && !!s?.installed && !s.last_boot);
</script>

<div class="boot" class:on={bs === "on"} class:next class:paused={bs === "paused"}>
  <div class="top">
    <span class="ico"><Icon name="power" /></span>
    <div class="text">
      <h3 id="boot-start-title">Start at power-on</h3>
      <p>
        {#if bs === "unavailable"}Not possible on firmware {app.fw?.version ?? "unknown"}: start tinkerglass from this app after each power-on.
        {:else if bs === "on"}On.{lb ? ` Last start: ${lb.text === "Started fine" ? "fine" : lb.text.charAt(0).toLowerCase() + lb.text.slice(1)}${lb.at ? `, ${fmt(lb.at)}` : ""}.` : ""}{failed > 0 ? ` ${failed} of the ${s?.attempts_max} failed starts that turn it off.` : ""}
        {:else if bs === "paused"}It turned itself off: {pause}. Check that your mods run well, then turn it on again.
        {:else if next}Check that your mods run well, then turn this on. Until then, a power-off brings back the normal goggles.
        {:else}Off. After a power-off, the goggles start without mods.{/if}
        {#if bs !== "unavailable"}<button class="link" onclick={() => (more = !more)} aria-expanded={more}>{more ? "Hide the details" : "When does it turn itself off?"}</button>{/if}
      </p>
    </div>
    {#if bs === "paused"}<button class="primary" onclick={() => app.bootStart(true)} disabled={!!app.busy}>Turn on again</button>
    {:else if bs !== "unavailable"}
      <span class="switch">
        <input type="checkbox" role="switch" id="boot-start" aria-labelledby="boot-start-title" checked={bs === "on"} disabled={!!app.busy && !(app.finalCheck && bs === "on")}
          onchange={(e) => app.bootStart(e.currentTarget.checked)} />
      </span>
    {/if}
  </div>
  {#if more && bs !== "unavailable"}
    <div class="rules">
      {#each [note.oneBoot, note.untilOn] as { title, items } (title)}
        <div><h4>{title}</h4><ul>{#each items as it (it)}<li>{it}</li>{/each}</ul></div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .boot { --text: var(--muted); display: grid; gap: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
  .boot:is(.next, .paused) { --text: var(--ink); padding: 14px 16px; border: 1px solid transparent; border-radius: 12px; background: var(--warn-soft); }
  .boot.next { border-color: var(--accent); background: var(--accent-soft); }
  .top { display: flex; align-items: center; gap: 12px; }
  .ico { align-self: flex-start; display: inline-flex; padding-top: 1px; color: var(--muted); }
  :is(.on, .next) .ico { color: var(--accent); }
  .paused .ico { color: var(--warn); }
  .text { flex: 1; min-width: 0; }
  h3 { font-size: 15px; font-weight: 680; line-height: 1.5; letter-spacing: normal; }
  p { color: var(--text); font-size: 14px; line-height: 1.45; }
  .link { display: inline; margin: -10px 0; padding: 10px 0; font-size: 13.5px; text-align: left; }
  .top > .primary, .switch { margin-left: 8px; }
  .rules { display: flex; flex-wrap: wrap; gap: 14px 32px; padding-left: 32px; font-size: 14px; }
  .rules > div { flex: 1 1 260px; }
  h4 { margin: 0; font-size: 14px; font-weight: 680; }
  ul { margin: 2px 0 0; padding-left: 18px; color: var(--text); }
</style>
