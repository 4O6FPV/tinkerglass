import type { InstalledMod } from "#core/mod/installed.ts";
import { localAction, releaseAction } from "#core/mod/plan.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import { modVariantKey, type LocalCheckout } from "./mod-catalog.ts";
import { changeAction, platformAction, type PlatformAction } from "./mod-review.ts";

export type PendingSource =
  | { kind: "release"; url: string; tag: string; sha256: string }
  | { kind: "local"; sha256?: string }
  | { kind: "file" };

export interface PendingLine {
  /** the mod's ID; of a ZIP file, whose mod only the review reads: `file:` and its position */
  id: string;
  name: string;
  kind: "platform" | "mod" | "file";
  /** as in the review (changeAction, platformAction); `file`: not known before the review */
  action: "remove" | "downgrade" | "update" | "replace-source" | "migrate" | "add" | "install" | "file";
  from: string | null;
  /** null also where the version is not known yet */
  to: string | null;
  source?: PendingSource;
}

export interface PendingInput {
  installed: readonly InstalledMod[];
  selectedMods: readonly KnownMod[];
  selectedLocal: readonly string[];
  locals: readonly LocalCheckout[];
  remove: readonly string[];
  files: readonly { name: string }[];
  /** tinkerglass itself: its version on the goggles (null: not installed) and the one an install brings */
  platform?: { installed: string | null; offered: string; downgrade: boolean } | null;
}

const ORDER: Record<PendingLine["action"], number> = {
  install: 0, remove: 1, downgrade: 2, update: 3, "replace-source": 3, migrate: 3, add: 4, file: 5,
};

/** What the selection changes on the goggles, by the rules the plan goes by (planMarketplace), before anything is
 *  downloaded. What goes away comes first; mods that stay as they are have no line. */
export function pendingChanges(input: PendingInput): PendingLine[] {
  const { installed, selectedMods, selectedLocal, locals, remove, files, platform } = input;
  const lines: PendingLine[] = [];
  if (platform) {
    const action: PlatformAction = platformAction(platform.installed, platform.offered, platform.downgrade);
    if (action !== "keep")
      lines.push({ id: "tinkerglass", name: "tinkerglass", kind: "platform", action, from: platform.installed, to: platform.offered });
  }
  const requests = [
    ...selectedMods.map((mod) => ({
      id: mod.id, name: mod.name, to: mod.version as string | null,
      source: { kind: "release", url: mod.source.url, tag: mod.tag, sha256: mod.sha256 } as PendingSource,
      actionOn: (own: InstalledMod) => releaseAction(own, { source: mod.source.url, tag: mod.tag, sha256: mod.sha256 }),
    })),
    ...selectedLocal.map((id) => {
      const local = locals.find((item) => item.id === id);
      return {
        id, name: local?.manifest?.name ?? id, to: local?.manifest?.version ?? null,
        source: { kind: "local", ...(local?.sha256 ? { sha256: local.sha256 } : {}) } as PendingSource,
        actionOn: (own: InstalledMod) => localAction(own, local?.sha256),
      };
    }),
  ];
  for (const own of installed) {
    const request = requests.find((item) => item.id === own.id);
    // an incompatible mod that nothing replaces is dropped by the plan
    if (remove.includes(own.id) || (own.incompatible && !request)) {
      const name = own.release?.manifest.name ?? own.local?.meta.manifest.name ?? own.id;
      lines.push({ id: own.id, name, kind: "mod", action: "remove", from: own.version, to: null });
    } else if (request) {
      const { id, name, to, source } = request;
      const action = changeAction({
        action: request.actionOn(own), from: { version: own.version }, to: to === null ? null : { version: to },
      });
      if (action !== "keep") lines.push({ id, name, kind: "mod", action, from: own.version, to, source });
    }
  }
  for (const { id, name, to, source } of requests)
    if (!installed.some((own) => own.id === id)) lines.push({ id, name, kind: "mod", action: "add", from: null, to, source });
  files.forEach((file, index) => lines.push({
    id: `file:${index}`, name: file.name, kind: "file", action: "file", from: null, to: null, source: { kind: "file" },
  }));
  return lines.sort((a, b) => ORDER[a.action] - ORDER[b.action]);
}

/** What a line says will happen, below the mod's name. */
export function pendingText({ action, from, to, source }: PendingLine): string {
  const local = source?.kind === "local";
  const next = local ? `local build${to ? ` ${to}` : ""}` : to ?? "";
  switch (action) {
    case "file": return "Add from this ZIP file; the review shows what is in it";
    case "install": return `Install ${next}`;
    case "add": return `Add ${next}`;
    case "remove": return `Remove ${from}`;
    case "update": return `Update ${from} → ${next}`;
    case "downgrade": return `Downgrade ${from} → ${next}`;
    case "migrate": return `Replace ${from} with ${next}${local ? "" : " from the list"}`;
    case "replace-source": return `Change source: ${from} → ${next}${
      source?.kind === "release" ? ` from ${new URL(source.url).pathname.slice(1)}` : ""}`;
  }
}

/** The same releases, in any order. */
export function sameSelection(a: readonly KnownMod[], b: readonly KnownMod[]): boolean {
  const keys = (mods: readonly KnownMod[]) => mods.map((mod) => `${mod.source.url}\0${mod.id}\0${modVariantKey(mod)}`).sort().join("\n");
  return keys(a) === keys(b);
}
