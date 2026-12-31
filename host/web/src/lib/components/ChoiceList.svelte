<script lang="ts">
  // The versions or repositories of a mod in its details dialog. Buttons, not radio buttons: a choice takes effect at
  // once, and the arrow keys would make one with every step.
  import type { VersionOption } from "#web/mod-catalog.ts";

  let { title, text, name, options, value, onchange, disabled = false }: {
    title: string;
    text: string;
    name: string;
    options: VersionOption[];
    value: string;
    onchange: (value: string) => void;
    disabled?: boolean;
  } = $props();
  const uid = $props.id();
</script>

<section aria-labelledby="{uid}-title">
  <h2 id="{uid}-title">{title}</h2>
  <p class="small muted">{text}</p>
  <ul>
    {#each options as option (option.value)}
      <li>
        <button type="button" {name} value={option.value} aria-pressed={option.value === value}
          disabled={disabled || option.disabled} onclick={() => onchange(option.value)}>
          <span class="mark" aria-hidden="true"></span>
          <span class="label">{option.label}</span>
          {#if option.note}<span class="small muted">{option.note}</span>{/if}
        </button>
      </li>
    {/each}
  </ul>
</section>

<style>
  section { display: grid; min-width: 0; line-height: 1.5; }
  section > p { font-size: 14px; }
  h2 { font-size: 16px; font-weight: 700; line-height: 1.5; letter-spacing: normal; }
  ul { list-style: none; margin: 8px 0 0; padding: 0; }
  li { border-top: 1px solid var(--line); }
  button { display: flex; flex-wrap: wrap; justify-content: flex-start; align-items: center; gap: 0 12px; width: 100%; min-height: 44px;
    padding: 4px 0; border: none; border-radius: 0; background: none; box-shadow: none; color: inherit; font-weight: 500; text-align: left; }
  button:hover:not(:disabled) { background: var(--surface-2); }
  button > .small { font-size: 14px; font-weight: 400; }
  .label { min-width: 58px; font-weight: 660; overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
  .mark { flex: none; box-sizing: border-box; width: 20px; height: 20px; border: 1px solid var(--muted); background: var(--surface); border-radius: 50%; }
  button[aria-pressed="true"] .mark { border: 2px solid var(--accent); box-shadow: inset 0 0 0 3px var(--surface); background: var(--accent); }
</style>
