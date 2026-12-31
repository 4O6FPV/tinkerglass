<script lang="ts">
  import { untrack, type Component } from "svelte";
  import { app } from "#web/app.svelte.ts";
  import { needsReload, parseConfig, settingShown, type Manifest } from "#core/mod/manifest.ts";
  import type { InstalledMods } from "#core/mod/installed.ts";
  import ExternalPanel from "./ExternalPanel.svelte";
  
  let { id, version, manifest: shown, snapshot, active = true, ondirty, onsee }: { id: string; version: string; manifest?: Manifest; snapshot: InstalledMods | null; active?: boolean; ondirty?: (dirty: boolean) => void; /** shows it on the Mods page */ onsee?: () => void } = $props();

  const installed = $derived(snapshot?.mods.find((item) => item.id === id));
  // an incompatible mod offers no settings or panel: the manifest that would describe them is not this host's
  const incompatible = $derived(installed?.incompatible);
  const manifest = $derived(incompatible ? undefined : shown);
  // First-party panels are compiled into the site; release panels run in the sandbox.
  type PanelModule = { default: Component<{ manifest: Manifest }>; handles?: string[] };
  const panels = import.meta.glob("../../../../../mods/*/web/LegacyPanel.svelte") as Record<string, () => Promise<PanelModule>>;
  const panelKey = $derived(Object.keys(panels).find((k) => k.includes(`/mods/${id}/web/`)));
  let panel = $state<PanelModule | null>(null);
  $effect(() => {
    const key = panelKey;
    panel = null;
    if (key)
      panels[key]().then(
        (m) => { if (panelKey === key) panel = m; },
        (e: unknown) => app.log(`${id}: the settings panel did not load: ${e instanceof Error ? e.message : String(e)}`),
      );
  });
  let panelError = $state("");
  const hasPanel = $derived(!!snapshot && !panelError &&
    !!((installed?.release?.panel?.stored && installed.release.panel) || installed?.local?.meta.panel));
  const panelDeclared = $derived(!!(installed?.release?.panel || installed?.local?.meta.panel || manifest?.web?.panel));
  const loadingPanel = $derived(!snapshot && !!manifest?.web?.panel);
  const legacyPanel = $derived(!!snapshot && !!installed && !installed.release && !installed.local && !!panel && !panelError);
  $effect(() => { void snapshot?.dir; void version; panelError = ""; });
  const fields = $derived(
    !manifest?.config ? [] : Object.entries(manifest.config).filter(([k]) => !legacyPanel || !panel?.handles?.includes(k)),
  );

  type Value = boolean | string | number;
  let values = $state<Record<string, Value>>({});
  let savedValues = $state<Record<string, Value>>({});
  let changed = $state<string[]>([]);   // keys edited since the last load or save
  const dirty = $derived(changed.length > 0);
  $effect(() => {
    const d = dirty;
    untrack(() => ondirty?.(d));
  });
  const reload = $derived(!!manifest && needsReload(manifest, changed));
  const hasConfig = $derived(!!manifest?.config && Object.keys(manifest.config).length > 0);
  const hasManual = $derived(fields.some(([, f]) => !f.live));
  const hasData = $derived(!!manifest?.data && Object.keys(manifest.data).length > 0);
  const saveMode = $derived<"dirty" | "manual" | "auto" | "session">(
    dirty ? "dirty" : hasManual ? "manual" : hasConfig || hasData ? "auto" : "session",
  );
  // a save of this mod just finished: the pill says "Saved" in place for a moment (no extra row)
  const justSaved = $derived(app.savedFor === id);

  // as the goggles store them (they check each value against the installed schema)
  const stored = (v: Value) => (typeof v === "boolean" ? (v ? "1" : "0") : String(v));
  const only = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, stored(values[k])]));
  // a live setting (the mod picks it up by itself) is saved at once, on its own; the others wait
  // for Save. Each save sends only its keys: the goggles merge them with the rest.
  const edit = (key: string, v: Value, commit = true) => {
    values[key] = v;
    if (manifest?.config?.[key]?.live) {
      if (!commit) return;
      changed = changed.filter((k) => k !== key);
      void app.setConfig(id, only([key]));
    } else if (!changed.includes(key)) changed = [...changed, key];
  };
  const save = () => {
    const keys = changed;
    changed = [];
    void app.setConfig(id, only(keys)).then(() => { if (!app.error) savedValues = { ...values }; });
  };
  const discard = () => {
    values = { ...savedValues };
    changed = [];
  };

  // read again when the settings changed anywhere (an event over the link) or after a refresh
  $effect(() => {
    const g = app.g;
    if (!active || hasPanel || !manifest?.config || !g) return;
    void app.configTick;
    void app.status?.dir;
    void app.status?.session.running;
    if (!app.link) void app.status;
    let stale = false;
    g.getConfig(id).then((c) => {
      if (stale) return;
      const fresh = parseConfig(manifest!, Object.entries(c).map(([k, v]) => `${k}=${v}`).join("\n"));
      savedValues = { ...fresh };
      for (const k of changed) fresh[k] = values[k];       // keep what is being edited
      values = fresh;
    }, () => {});
    return () => { stale = true; };
  });

  async function upload(slot: { file: string; max_kb: number }, input: HTMLInputElement) {
    const f = input.files?.[0];
    if (!f) return;
    if (f.size > slot.max_kb * 1024) { app.error = `${f.name} is larger than ${slot.max_kb} KB`; return; }
    await app.setData(id, slot.file, new Uint8Array(await f.arrayBuffer()));
    input.value = "";
  }
</script>

<section class="card mod" aria-labelledby="{id}-title">
  <header>
    <div>
      <h2 id="{id}-title">{shown?.name ?? id}</h2>
      {#if !incompatible && !hasPanel && !loadingPanel}
        <p role="status" class:ok={justSaved && !dirty}>{dirty ? fields.some(([, f]) => f.live) ? "Other changes here take effect right away" : "" : justSaved ? "Saved on the goggles"
          : saveMode === "auto" ? "Changes here take effect right away" : saveMode === "manual" ? "Changes take effect when you save them" : "Nothing to set here"}</p>
      {/if}
    </div>
    {#if onsee}<button type="button" class="ghost" aria-label="See {shown?.name ?? id} in Mods" onclick={onsee} disabled={!!app.busy}>See in Mods</button>{/if}
  </header>

  {#if !incompatible && !hasPanel && hasConfig && app.status && !app.status.session.running}
    <p class="stopped">tinkerglass is stopped. What you change here is kept for the next start.</p>
  {/if}
  {#if incompatible}
    <p class="small" role="alert">
      Built for another tinkerglass version ({incompatible.reason}). Install its current release with Add or remove
      mods; the next install removes it otherwise.
    </p>
  {/if}

  {#if snapshot && installed && hasPanel}
    {#if active}
      {#key `${snapshot.dir}:${version}`}
        <ExternalPanel {snapshot} mod={installed} onerror={(message) => { panelError = message; }} />
      {/key}
    {/if}
  {:else if legacyPanel && panel && manifest}
    <panel.default {manifest} />
  {:else if panelError}
    <p class="small" role="alert">The panel failed to load: {panelError} Generic settings are shown instead.</p>
  {:else if panelDeclared && !loadingPanel}
    <p class="small muted">This mod's panel is not stored on the goggles; install it again to use it. Generic settings are shown instead.</p>
  {/if}

  {#if loadingPanel}
    <p class="small muted" role="status">Loading…</p>
  {/if}

  {#if !hasPanel && !loadingPanel && manifest && fields.length}
    <form onsubmit={(e) => { e.preventDefault(); save(); }}>
      {#each fields.filter(([, f]) => settingShown(manifest.config!, f, values)) as [key, f] (key)}
        <div class="setting">
          <div class="text">
            <label for="{id}-{key}">{f.label}</label>
            {#if f.help}<p>{f.help}</p>{/if}
          </div>
          {#if f.type === "bool"}
            <span class="switch"><input type="checkbox" role="switch" id="{id}-{key}" checked={!!values[key]} onchange={(e) => edit(key, e.currentTarget.checked)} /></span>
          {:else if f.type === "enum"}
            <select id="{id}-{key}" value={String(values[key] ?? f.default)} onchange={(e) => edit(key, e.currentTarget.value)}>
              {#each f.options ?? [] as o (o)}<option>{o}</option>{/each}
            </select>
          {:else if f.type === "int"}
            <span class="range">
              <input id="{id}-{key}" type="range" min={f.min ?? 0} max={f.max ?? 100} step={f.step ?? 1}
                value={Number(values[key] ?? f.default)} oninput={(e) => edit(key, Number(e.currentTarget.value), false)}
                onchange={(e) => edit(key, Number(e.currentTarget.value))} />
              <output for="{id}-{key}">{values[key] ?? f.default}{f.unit ?? ""}</output></span>
          {:else}
            <input id="{id}-{key}" type={f.secret ? "password" : "text"} autocomplete="off" value={String(values[key] ?? f.default)} oninput={(e) => edit(key, e.currentTarget.value, false)}
              onchange={(e) => edit(key, e.currentTarget.value)} />
          {/if}
        </div>
      {/each}

      {#if dirty}
        <div class="save-bar" role="status">
          <span><strong>{changed.length} {changed.length === 1 ? "change" : "changes"} not saved.</strong>{reload ? " Saving restarts tinkerglass once." : ""}</span>
          <div class="row">
            <button type="button" class="ghost" onclick={discard} disabled={!!app.busy}>Discard</button>
            <button class="primary" disabled={!!app.busy}>{reload ? "Save and restart tinkerglass" : "Save"}</button>
          </div>
        </div>
      {/if}
    </form>
  {/if}

  {#if !hasPanel && !loadingPanel && !legacyPanel && manifest?.data}
    {#each Object.entries(manifest.data) as [key, slot] (key)}
      <div class="setting">
        <div class="text"><label for="{id}-data-{key}">{slot.label}</label></div>
        <input id="{id}-data-{key}" type="file" accept={slot.accept} onchange={(e) => upload(slot, e.currentTarget)} />
      </div>
    {/each}
  {/if}
</section>

<style>
  .mod { gap: 0; padding: 22px 24px 10px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 10px 16px; padding-bottom: 18px; }
  header > div { min-width: 0; }
  h2 { font-size: 24px; font-weight: 730; line-height: 1.2; letter-spacing: -0.02em; }
  header p { margin-top: 4px; color: var(--muted); font-size: 14px; }
  header p.ok { color: var(--ok); }
  header button { flex: none; white-space: nowrap; }
  .mod > p { padding-bottom: 14px; }
  .mod > .stopped { margin-bottom: 16px; padding: 12px 14px; border-radius: 12px; background: var(--warn-soft); font-size: 14.5px; }
  .range { display: flex; align-items: center; gap: 12px; }
  .range input { flex: 1; min-width: 0; height: 44px; }
  output { flex: none; min-width: 48px; text-align: right; font-weight: 650; font-variant-numeric: tabular-nums; }
  .save-bar { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 20px;
    margin: 10px -10px 0; padding: 12px 10px; border-top: 1px solid var(--line-strong); background: var(--surface); }
  @media (max-width: 760px) { .mod { padding: 18px 16px 6px; } }
</style>
