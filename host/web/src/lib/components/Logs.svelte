<script lang="ts">
  import { tick } from "svelte";
  import { resolve } from "$app/paths";
  import { app } from "#web/app.svelte.ts";
  import { devPath } from "#core/contract.ts";
  import ReportButtons from "./ReportButtons.svelte";
  import Icon from "./Icon.svelte";

  let source = $state<"tinkerglass" | "bridge" | "pc">("tinkerglass");
  let comp = $state("all");
  let level = $state<"all" | "warn">("all");
  let follow = $state(false);
  let text = $state("");

  async function load() {
    if (source === "pc") { text = app.lines.join("\n"); return; }
    const g = app.g;
    if (!g) { text = ""; return; }
    text = source === "bridge" ? await g.tail(devPath("run", "pcdisplay/bridge.log"), 400) : await app.deviceLog(600);
  }
  // the browser's own log needs no connection: it is what shows why there is none
  // a lost connection makes these fail: the overview says why, the log just stays as it is
  $effect(() => { void source; void app.g; void app.lines; void load().catch(() => {}); });
  $effect(() => {
    if (!follow || source === "pc") return;
    const t = setInterval(() => void load().catch(() => {}), 3000);
    return () => clearInterval(t);
  });

  const lines = $derived(text.split("\n").filter(Boolean));
  const comps = $derived([...new Set(lines.map((l) => l.match(/^\S+ [DIWE] ([^[\s]+)\[/)?.[1]).filter(Boolean))] as string[]);
  const shown = $derived(source === "pc" ? lines : lines.filter((l) =>
    (comp === "all" || l.includes(` ${comp}[`)) && (level === "all" || / [WE] /.test(l.slice(24, 28)))));
  const severity = (l: string) => (source === "pc" ? undefined : / ([WE]) /.exec(l.slice(24, 28))?.[1]);

  // the newest line is the last one: stay there unless the user scrolled up to read
  let view = $state<HTMLPreElement>();
  let pinned = true;
  const scrolled = () => { pinned = !!view && view.scrollHeight - view.scrollTop - view.clientHeight < 24; };
  const toEnd = () => { if (view && pinned) view.scrollTop = view.scrollHeight; };
  $effect(() => { void shown; toEnd(); });
  // unchanged text runs no effect: scroll here too
  async function reload() {
    pinned = true;
    await load().catch(() => {});
    await tick();
    toEnd();
  }
</script>

<div class="card">
  <div class="row between toolbar">
    <div class="row">
      <select id="log-source" bind:value={source} aria-label="Log">
        <option value="tinkerglass">tinkerglass log</option>
        <option value="bridge">PC Display bridge</option>
        <option value="pc">this computer</option>
      </select>
      {#if source === "tinkerglass"}
        <select id="log-comp" bind:value={comp} aria-label="Component">
          <option value="all">all components</option>
          {#each comps as c (c)}<option>{c}</option>{/each}
        </select>
        <select id="log-level" bind:value={level} aria-label="Level">
          <option value="all">all levels</option>
          <option value="warn">warnings and errors</option>
        </select>
      {/if}
    </div>
    <div class="row">
      <label class="check small follow"><input type="checkbox" id="log-follow" bind:checked={follow} disabled={source === "pc"} /> follow</label>
      <button class="small" onclick={() => void reload()}><Icon name="refresh" size={16} /> Reload</button>
    </div>
  </div>
  <pre class="log view" bind:this={view} onscroll={scrolled}>{#each shown as line, i (i)}<span class={severity(line)}>{line + "\n"}</span>{:else}<span class="muted">(empty)</span>{/each}</pre>
  <div class="row between">
    <ReportButtons />
    <a class="btn small" href={resolve("/app/diagnostics")}><Icon name="stethoscope" size={16} /> Diagnostics</a>
  </div>
  <p class="small muted note-text">The report has the status, the goggles' logs and this computer's log in full (all components and levels, not just what is shown here); it contains no serial numbers.</p>
</div>

<style>
  .toolbar { gap: 12px; }
  .toolbar select, .toolbar button { min-height: 38px; }
  .toolbar select { padding-block: 6px; }
  .follow { align-items: center; }
  /* a fixed height: the buttons below do not move when the log or its filters change */
  .view { height: clamp(260px, 55vh, 640px); max-height: none; }
  .view .W { color: var(--warn); }
  .view .E { color: var(--bad); }
  .note-text { margin: 0; }
</style>
