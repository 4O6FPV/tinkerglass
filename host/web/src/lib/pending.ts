import type { InstalledMod } from "#core/mod/installed.ts";
import { isCore, isExperimental, type Manifest } from "#core/mod/manifest.ts";
import { localAction, releaseAction, type MarketplaceChange, type MarketplacePlan } from "#core/mod/plan.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import { isTrusted, summaryTrust } from "#core/mod/trust.ts";
import { formatKb } from "#core/sysinfo.ts";
import { modSelectionKey, modVariantKey, type LocalCheckout } from "./mod-catalog.ts";
import { changeAction, platformAction, reviewWarnings, type ModWarnings, type NamedMod, type PlatformAction } from "./mod-review.ts";

export type PendingSource =
  | { kind: "release"; url: string; tag: string; sha256: string }
  | { kind: "local"; sha256?: string }
  | { kind: "file"; sha256?: string };

export interface PendingLine {
  /** the mod's ID; of a ZIP file, whose mod only the review reads: `file:` and its position */
  id: string;
  name: string;
  kind: "platform" | "mod" | "file";
  /** as in the review (changeAction, platformAction); `file`: not known before the review */
  action: "remove" | "downgrade" | "update" | "replace-source" | "migrate" | "add" | "install" | "file" | "built-in";
  from: string | null;
  /** null also where the version is not known yet */
  to: string | null;
  source?: PendingSource;
  /** what the new version declares it does on the goggles */
  declares?: string[];
  /** the names of the mods it is there for, when the user did not choose it (requirements.ts) */
  neededBy?: string[];
}

const declared = (capabilities: readonly string[] = [], panel = false): string[] =>
  [...capabilities, ...(panel ? ["Adds a page to this app"] : [])];
const declaredBy = (manifest: Manifest | undefined): string[] => declared(manifest?.capabilities, !!manifest?.web?.panel);

export interface PendingInput {
  installed: readonly InstalledMod[];
  selectedMods: readonly KnownMod[];
  selectedLocal: readonly string[];
  locals: readonly LocalCheckout[];
  remove: readonly string[];
  /** the mods that became part of tinkerglass (builtInMods) */
  builtIn?: ReadonlyMap<string, string>;
  files: readonly { name: string }[];
  /** tinkerglass itself: its version on the goggles (null: not installed) and the one an install brings */
  platform?: { installed: string | null; offered: string; downgrade: boolean } | null;
  /** mod ID → the names of the mods it is added or changed for (resolveNeeds) */
  addedFor?: ReadonlyMap<string, string[]>;
}

const ORDER: Record<PendingLine["action"], number> = {
  install: 0, remove: 1, downgrade: 2, update: 3, "built-in": 3, "replace-source": 3, migrate: 3, add: 4, file: 5,
};

/** What the selection changes on the goggles, by the rules the plan goes by (planMarketplace), before anything is
 *  downloaded. What goes away comes first; mods that stay as they are have no line. */
export function pendingChanges(input: PendingInput): PendingLine[] {
  const { installed, selectedMods, selectedLocal, locals, remove, files, platform, builtIn } = input;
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
      declares: declaredBy(mod.manifest),
      actionOn: (own: InstalledMod) => releaseAction(own, { source: mod.source.url, tag: mod.tag, sha256: mod.sha256 }),
    })),
    ...selectedLocal.map((id) => {
      const local = locals.find((item) => item.id === id);
      return {
        id, name: local?.manifest?.name ?? id, to: local?.manifest?.version ?? null,
        source: { kind: "local", ...(local?.sha256 ? { sha256: local.sha256 } : {}) } as PendingSource,
        declares: declaredBy(local?.manifest),
        actionOn: (own: InstalledMod) => localAction(own, local?.sha256),
      };
    }),
  ].filter(({ id }) => !builtIn?.has(id));
  for (const own of installed) {
    const core = builtIn?.get(own.id);
    if (core !== undefined) {
      lines.push({ id: own.id, name: core, kind: "mod", action: "built-in", from: own.version, to: null });
      continue;
    }
    const request = requests.find((item) => item.id === own.id);
    // an incompatible mod that nothing replaces is dropped by the plan
    if (remove.includes(own.id) || (own.incompatible && !request)) {
      const name = own.release?.manifest.name ?? own.local?.meta.manifest.name ?? own.id;
      lines.push({ id: own.id, name, kind: "mod", action: "remove", from: own.version, to: null });
    } else if (request) {
      const { id, name, to, source, declares } = request;
      const action = changeAction({
        action: request.actionOn(own), from: { version: own.version }, to: to === null ? null : { version: to },
      });
      if (action !== "keep") lines.push({ id, name, kind: "mod", action, from: own.version, to, source, declares });
    }
  }
  for (const { id, name, to, source, declares } of requests)
    if (!installed.some((own) => own.id === id)) lines.push({ id, name, kind: "mod", action: "add", from: null, to, source, declares });
  files.forEach((file, index) => lines.push({
    id: `file:${index}`, name: file.name, kind: "file", action: "file", from: null, to: null, source: { kind: "file" },
  }));
  for (const line of lines) {
    const neededBy = line.kind === "mod" && line.action !== "remove" ? input.addedFor?.get(line.id) : undefined;
    if (neededBy) line.neededBy = neededBy;
  }
  return lines.sort((a, b) => ORDER[a.action] - ORDER[b.action]);
}

/** What a line says will happen, below the mod's name. */
export function pendingText(line: PendingLine): string {
  return changeText(line) + (line.neededBy?.length ? `, needed by ${line.neededBy.join(", ")}` : "");
}

function changeText({ action, from, to, source }: PendingLine): string {
  const local = source?.kind === "local";
  const next = local ? `local build${to ? ` ${to}` : ""}` : `${to ?? ""}${source?.kind === "file" ? " from a ZIP file" : ""}`;
  switch (action) {
    case "file": return "Add from this ZIP file; you see what is in it before it is installed";
    case "install": return `Install ${next}`;
    case "add": return `Add ${next}`;
    case "remove": return `Remove ${from}`;
    case "built-in": return `${from} is now part of tinkerglass; its settings stay`;
    case "update": return `Update ${from} → ${next}`;
    case "downgrade": return `Downgrade ${from} → ${next}`;
    case "migrate": return `Replace ${from} with ${next}${source?.kind === "release" ? " from the list" : ""}`;
    case "replace-source": return `Change source: ${from} → ${next}${
      source?.kind === "release" ? ` from ${new URL(source.url).pathname.slice(1)}` : ""}`;
  }
}

const modLine = (id: string, lines: readonly PendingLine[]) => lines.find((line) => line.kind === "mod" && line.id === id);

/** The mod is on the goggles after Apply: what its card's switch says. */
export const staysOn = (id: string, installed: readonly Pick<InstalledMod, "id">[], lines: readonly PendingLine[]): boolean => {
  const line = modLine(id, lines);
  return line ? line.action !== "remove" : installed.some((mod) => mod.id === id);
};

export interface CardOutcome {
  label: string;
  tone: "add" | "remove" | "change" | "older";
  /** the versions, where one replaces another */
  detail?: string;
  /** the button that leaves the installed version alone; not where that version cannot stay */
  keep?: string;
}

/** What a mod's card says about its line in the panel; nothing when the mod stays as it is. */
export function cardOutcome(id: string, installed: readonly InstalledMod[], lines: readonly PendingLine[]): CardOutcome | undefined {
  const line = modLine(id, lines);
  if (!line) return undefined;
  const { action, from, to, source } = line;
  if (action === "add") return { label: "Will be added", tone: "add" };
  if (action === "remove") return { label: "Will be removed", tone: "remove" };
  if (action === "built-in") return { label: "Now built in", tone: "change" };
  const next = [source?.kind === "local" ? "local build" : "", to ?? ""].filter(Boolean).join(" ");
  const own = installed.find((mod) => mod.id === id);
  const detail = `${from} → ${next}${action === "replace-source" && source?.kind === "release" ? ` from ${new URL(source.url).pathname.slice(1)}` : ""}`;
  const keep = own && (own.release || own.local) && !line.neededBy ? { keep: action === "update" ? "Skip" : `Keep ${from}` } : {};
  switch (action) {
    case "update": return { label: "Will be updated", tone: "change", detail, ...keep };
    case "downgrade": return { label: "Will be downgraded", tone: "older", detail, ...keep };
    default: return { label: "Will be replaced", tone: "change", detail, ...keep };
  }
}

/** The same releases, in any order. */
export function sameSelection(a: readonly KnownMod[], b: readonly KnownMod[]): boolean {
  const keys = (mods: readonly KnownMod[]) => mods.map((mod) => `${mod.source.url}\0${mod.id}\0${modVariantKey(mod)}`).sort().join("\n");
  return keys(a) === keys(b);
}

/** The warnings about the mods that will be on the goggles, as far as the listing and the installed metadata tell:
 *  the full check verifies the attestations, and may find more. */
export function pendingWarnings(
  { installed, selectedMods, selectedLocal, locals, remove, builtIn }: PendingInput, listed: readonly KnownMod[],
): ModWarnings {
  const experimental: NamedMod[] = [], untrusted: NamedMod[] = [];
  const claimsTrust = (mod: KnownMod) => isTrusted(summaryTrust(mod.attestations ?? [], mod.source, mod.tag));
  const add = (id: string, manifest: Manifest | undefined, trusted: boolean) => {
    const mod = { id, name: manifest?.name ?? id };
    if (manifest && isExperimental(manifest)) experimental.push(mod);
    if (!trusted) untrusted.push(mod);
  };
  for (const mod of selectedMods) add(mod.id, mod.manifest, claimsTrust(mod));
  for (const id of selectedLocal) add(id, locals.find((item) => item.id === id)?.manifest, false);
  for (const own of installed) {
    if (builtIn?.has(own.id) || remove.includes(own.id) || selectedLocal.includes(own.id) || selectedMods.some((mod) => mod.id === own.id)) continue;
    if (own.local) add(own.id, own.local.meta.manifest, false);
    else if (own.release) {
      const { source, tag, sha256 } = own.release.identity;
      const known = listed.find((mod) => modSelectionKey(mod) === `${source}\0${own.id}` && modVariantKey(mod) === `${tag}:${sha256}`);
      // one the marketplace does not list says nothing about its trust yet
      add(own.id, own.release.manifest, !known || claimsTrust(known));
    }
  }
  return { experimental, untrusted };
}

/** What the panel showed when Apply was pressed. */
export interface Shown { lines: readonly PendingLine[]; warnings: ModWarnings; selectedLocal: readonly string[] }

/** The full check's result (app.previewMarketplace), as far as the comparison reads it. */
export interface Checked {
  snapshot: { version: string } | null;
  prepared: { plan: Pick<MarketplacePlan["plan"], "version" | "mods" | "warnings">; changes: MarketplaceChange[] };
  downgrade: { from: string; to: string } | null;
  localBuild: boolean;
  bootStart: boolean;
  trustedIds: readonly string[];
}

/** A partition whose free space is smaller than the files to install (storageEstimate). */
export interface Shortage { mount: string; sizeKb: number; freeKb: number }

/** `change`, `space`: only `text` says it. The rest the review shows by itself, `text` says why it stopped. */
export interface Finding { kind: "change" | "space" | "downgrade" | "warning" | "experimental" | "untrusted" | "boot"; text: string }

function plannedLines({ snapshot, prepared: { plan, changes }, downgrade }: Checked, selectedLocal: readonly string[]): PendingLine[] {
  const current = snapshot?.version ?? null;
  const platform = platformAction(current, plan.version, !!downgrade);
  const lines: PendingLine[] = platform === "keep" ? []
    : [{ id: "tinkerglass", name: "tinkerglass", kind: "platform", action: platform, from: current, to: plan.version }];
  for (const change of changes) {
    const action = changeAction(change);
    if (action === "keep") continue;
    const { id, from, to } = change;
    const source: PendingSource | undefined = !to ? undefined
      : to.identity ? { kind: "release", url: to.identity.source, tag: to.identity.tag, sha256: to.identity.sha256 }
      : { kind: selectedLocal.includes(id) ? "local" : "file", sha256: to.localSha256 };
    lines.push({
      id, name: plan.mods.find(({ manifest }) => manifest.id === id)?.manifest.name ?? id, kind: "mod", action,
      from: from?.version ?? null, to: to?.version ?? null, source, ...(to ? { declares: declared(to.capabilities, to.panel) } : {}),
    });
  }
  return lines;
}

function sameSource(a: PendingSource | undefined, b: PendingSource | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind === "release" && b.kind === "release") return a.url === b.url && a.tag === b.tag && a.sha256 === b.sha256;
  // a digest not known before the check is something the panel did not show
  return a.kind === "local" && b.kind === "local" && !!a.sha256 && a.sha256 === b.sha256;
}

/** The planned change is the one shown. The name of what is removed is only a label: the plan has no manifest of it. */
const sameLine = (shown: PendingLine, planned: PendingLine): boolean =>
  shown.kind === planned.kind && shown.id === planned.id && shown.action === planned.action &&
  shown.from === planned.from && shown.to === planned.to && sameSource(shown.source, planned.source) &&
  (["remove", "built-in"].includes(planned.action) || shown.name === planned.name) &&
  (planned.declares ?? []).every((text) => shown.declares?.includes(text));

/** What the full check found that the panel had not shown before the click. Only when this is empty may an install
 *  follow without asking; a downgrade of tinkerglass, the plan's own warnings, a ZIP file and an untested build that
 *  starts at power-on always ask. */
export function unshown(shown: Shown, checked: Checked, shortages: readonly Shortage[] = []): Finding[] {
  const { prepared: { plan, changes }, downgrade, localBuild, bootStart, trustedIds } = checked;
  const found: Finding[] = [];
  const planned = plannedLines(checked, shown.selectedLocal);
  for (const line of planned)
    if (!shown.lines.some((item) => sameLine(item, line))) found.push({ kind: "change", text: `${line.name}: ${pendingText(line)}` });
  for (const line of shown.lines) {
    if (line.kind === "file") found.push({ kind: "change", text: `${line.name} was read: its mod is in the list below` });
    else if (!planned.some((item) => item.kind === line.kind && item.id === line.id))
      found.push({ kind: "change", text: `${line.name}: no change after all` });
  }
  for (const { manifest: { id, name } } of plan.mods)
    if (!isCore(id) && !changes.some((change) => change.id === id)) found.push({ kind: "change", text: `${name}: installed as well` });
  if (downgrade) found.push({ kind: "downgrade", text: `Platform downgrade: ${downgrade.from} → ${downgrade.to}` });
  for (const text of plan.warnings) found.push({ kind: "warning", text });
  const warnings = reviewWarnings({ plan, changes }, trustedIds);
  for (const kind of ["experimental", "untrusted"] as const)
    for (const { id, name } of warnings[kind])
      if (!shown.warnings[kind].some((mod) => mod.id === id && mod.name === name)) found.push({ kind, text: name });
  if (localBuild && bootStart) found.push({ kind: "boot", text: "A local build starts at power-on" });
  for (const { mount, sizeKb, freeKb } of shortages)
    found.push({ kind: "space", text: `There may not be enough space: ${formatKb(sizeKb)} to install on ${mount}, ${formatKb(freeKb)} free` });
  return found;
}
