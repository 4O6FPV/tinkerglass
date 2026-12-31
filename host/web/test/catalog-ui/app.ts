// stands in for the web app's connection state (app.svelte.ts) in the catalog browser test: a connected pair of
// goggles whose installed mods and marketplace preview are whatever main.ts sets up
import type { InstalledMods } from "../../../core/src/mod/installed.ts";

export const localMods: { id: string; directory: string }[] = [];
export const app = {
  allowUntrusted: true,
  fw: { version: "01.00.1600" },
  bundle: null as { meta: { version: string; sdk: string; mods: { manifest: unknown }[] } } | null,
  live: { error: null as string | null },
  localBundle: null as { meta: { version: string; sdk: string; mods: { manifest: unknown }[] }; files: Map<string, Uint8Array> } | null,
  busy: null,
  status: { installed: true },
  backend: { ram: false },
  legacy: null,
  claimError: null,
  error: null,
  screen: "marketplace",
  snapshot: null as InstalledMods | null,
  previews: [] as { selections: string[]; remove: string[]; local: string[] }[],
  async installedSnapshot() { return this.snapshot; },
  async loadBundle() {},
  async loadLiveBundle() { return this.localBundle; },
  async releaseMarketplace() {},
  /** the plan the full check returns, once the test lets it (window.app.check); without one it fails */
  plan: null as unknown,
  check: null as (() => void) | null,
  hold: false,
  installs: [] as { mods: string[]; downgrade?: boolean; checked: boolean }[],
  async previewMarketplace(selections: { source: { url: string }; tag: string }[], remove: string[], _files: File[],
    _expected: unknown, local: string[]): Promise<unknown> {
    this.previews.push({ selections: selections.map((mod) => `${mod.source.url}@${mod.tag}`), remove: [...remove], local: [...local] });
    if (this.hold) await new Promise<void>((resolve) => { this.check = resolve; });
    if (this.plan) return this.plan;
    throw new Error("preview recorded");
  },
  async install(mods: string[], opts: { downgrade?: boolean; marketplace?: unknown } = {}) {
    this.installs.push({ mods, downgrade: opts.downgrade, checked: !!this.plan && JSON.stringify(opts.marketplace) === JSON.stringify(this.plan) });
  },
};
