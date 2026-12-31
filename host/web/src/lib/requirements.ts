// The mods that a selection needs as well, and what keeps it from being installed: by the rules of resolveSelection
// (core/plan.ts), before anything is downloaded. All of it follows from the user's selection, which stays as it is:
// switching off the mod that needs another drops that one again. The full check decides.
import { isCore, type Manifest } from "#core/mod/manifest.ts";
import type { InstalledMod } from "#core/mod/installed.ts";
import type { KnownMod } from "#core/mod/proxy.ts";
import { intersects, prerelease, rcompare, satisfies, valid } from "semver";
import type { NamedMod } from "./mod-review.ts";
import { modVariantKey, needsReplacement, type LocalCheckout } from "./mod-catalog.ts";

export interface NeedsInput {
  installed: readonly InstalledMod[];
  selectedMods: readonly KnownMod[];
  selectedLocal: readonly string[];
  locals: readonly LocalCheckout[];
  remove: readonly string[];
  /** mods in them are not known before the check */
  files: readonly unknown[];
  /** the releases that may be installed on these goggles (catalogChoices: permitted and compatible) */
  choices: readonly (KnownMod & { yanked?: string })[];
  /** the core modules an install brings (coreModules); null: not known */
  core: readonly Manifest[] | null;
}

export type Fix = { label: string } & (
  /** the mods to switch off */
  | { off: string[] }
  /** the mod whose installed version stays */
  | { keep: string });

export interface Problem { key: string; title: string; text: string; fixes: Fix[] }

/** What keeps an update from being included by itself: a problem, another installed mod that it would change, or one
 *  switched off that it would keep. */
interface Issue {
  key: string;
  /** the mods that have a part in it */
  involved: string[];
  /** mod ID → the reason, as its card says it */
  why: ReadonlyMap<string, string>;
}

export interface Needs {
  /** the selection with the releases that its mods need */
  selectedMods: readonly KnownMod[];
  /** without the mods that others need */
  remove: readonly string[];
  /** mod ID → the names of the mods that need it: it cannot be switched off before them */
  lockedBy: ReadonlyMap<string, string[]>;
  /** the same, of the mods that only change because others need them */
  addedFor: ReadonlyMap<string, string[]>;
  /** the other mods that need this one, directly or through others */
  neededBy: (id: string) => string[];
  problems: Problem[];
  issues: Issue[];
  /** the check would refuse this selection; a ZIP file may still bring what is missing */
  blocked: boolean;
}

interface Member {
  id: string;
  name: string;
  /** null: a local checkout that is not built yet */
  version: string | null;
  manifest?: Manifest;
  release?: KnownMod;
  own?: InstalledMod;
  /** a mod that a core module stands in for, and in which versions: neither added nor switched off */
  provided?: string;
}
interface Want { by: string; range: string | null }
type Members = ReadonlyMap<string, Member>;

/** Schema 2 names mods without versions (null). */
const ranges = (field: readonly string[] | Record<string, string> | undefined): [string, string | null][] =>
  Array.isArray(field) ? field.map((id) => [id, null]) : Object.entries(field ?? {});

const fits = (version: string | null, range: string | null): boolean =>
  version === null || range === null || !!valid(version) && satisfies(version, range);

const meets = (member: Member, range: string | null): boolean =>
  member.provided === undefined ? fits(member.version, range) : range === null || intersects(member.provided, range);

const ofRelease = (release: KnownMod): Member =>
  ({ id: release.id, name: release.name, version: release.version, manifest: release.manifest, release });
function ofInstalled(own: InstalledMod): Member {
  const manifest = own.release?.manifest ?? own.local?.meta.manifest;
  return { id: own.id, name: manifest?.name ?? own.id, version: own.version, manifest, own };
}
const sameMember = (a: Member | undefined, b: Member | undefined): boolean =>
  a?.own === b?.own && (a?.release && modVariantKey(a.release)) === (b?.release && modVariantKey(b.release));

/** From `base`, everything it needs that `picks` or `base` has, and who needs what. */
function reach(base: Members, picks: Members): { members: Map<string, Member>; wants: Map<string, Want[]> } {
  const members = new Map<string, Member>(), wants = new Map<string, Want[]>();
  const queue = [...base.keys()];
  for (const id of queue) {
    const member = picks.get(id) ?? base.get(id);
    if (!member || members.has(id)) continue;
    members.set(id, member);
    if (isCore(id)) continue;
    for (const [need, range] of ranges(member.manifest?.requires)) {
      wants.set(need, [...wants.get(need) ?? [], { by: id, range }]);
      queue.push(need);
    }
  }
  return { members, wants };
}

/** The mods that need this one, directly or through others. */
function dependents(id: string, wants: ReadonlyMap<string, Want[]>): Set<string> {
  const found = new Set<string>(), queue = [id];
  for (const need of queue)
    for (const { by } of wants.get(need) ?? [])
      if (!found.has(by)) { found.add(by); queue.push(by); }
  return found;
}

export function resolveNeeds(input: NeedsInput): Needs {
  const { installed, selectedMods, selectedLocal, locals, remove, files, choices, core } = input;
  const base = new Map<string, Member>();
  for (const manifest of core ?? []) base.set(manifest.id, { id: manifest.id, name: manifest.name, version: manifest.version, manifest });
  for (const own of installed) if (!needsReplacement(own) && !remove.includes(own.id)) base.set(own.id, ofInstalled(own));
  for (const id of selectedLocal) {
    const manifest = locals.find((item) => item.id === id)?.manifest;
    base.set(id, { id, name: manifest?.name ?? id, version: manifest?.version ?? null, manifest });
  }
  for (const release of selectedMods) base.set(release.id, ofRelease(release));
  // whatever is installed or chosen under that ID gives way to the core module
  for (const { id: by, name, ...manifest } of core ?? [])
    if (manifest.schema === 3) for (const [id, provided] of Object.entries(manifest.provides ?? {})) base.set(id, { id, name: `${name} (${by})`, version: null, provided });
  const ownOf = (id: string) => installed.find((mod) => mod.id === id);
  const chosen = (id: string) => selectedLocal.includes(id) || selectedMods.some((mod) => mod.id === id);

  /** The releases that would do: an installed mod only ever changes within its own repository. */
  function candidates(id: string, wanted: readonly Want[]): KnownMod[] {
    const own = ownOf(id);
    if (own?.local) return [];
    const source = own?.release?.identity.source ?? own?.incompatible?.source;
    return choices.filter((mod) => mod.id === id && mod.yanked === undefined && !prerelease(mod.version) &&
      (!source || mod.source.url === source) && wanted.every(({ range }) => fits(mod.version, range)));
  }
  const places = (mods: readonly KnownMod[]) => new Set(mods.map((mod) => mod.source.url)).size;
  function pick(id: string, wanted: readonly Want[], rejected: ReadonlySet<KnownMod>): Member | undefined {
    const own = ownOf(id);
    if (own && !needsReplacement(own) && wanted.every(({ range }) => fits(own.version, range))) return ofInstalled(own);
    // a ZIP file may be the very mod: the plan refuses it twice
    if (files.length) return undefined;
    const found = candidates(id, wanted).filter((mod) => !rejected.has(mod)).sort((a, b) => rcompare(a.version, b.version));
    // which repository, or which archive of a version, is the user's choice
    return found.length && places(found) === 1 && found[1]?.version !== found[0].version ? ofRelease(found[0]) : undefined;
  }

  let picks = new Map<string, Member>();
  // what is added can need more, or narrow what another may be. A release given up for another does not come back; the
  // limit is for mods that keep undoing each other's needs, which end as a problem below
  const rejected = new Set<KnownMod>();
  for (let pass = 0; pass < 50; pass++) {
    const next = new Map<string, Member>();
    for (const [id, wanted] of reach(base, picks).wants) {
      const have = base.get(id);
      if (isCore(id) || chosen(id) || have && (have.provided !== undefined || wanted.every(({ range }) => fits(have.version, range)))) continue;
      const member = pick(id, wanted, rejected);
      if (member) next.set(id, member);
      const before = picks.get(id);
      if (before?.release && !sameMember(before, member)) rejected.add(before.release);
    }
    const settled = next.size === picks.size && [...next].every(([id, member]) => sameMember(member, picks.get(id)));
    picks = next;
    if (settled) break;
  }
  const { members, wants } = reach(base, picks);
  picks = new Map([...picks].filter(([id]) => members.has(id)));
  const added = [...picks.values()].flatMap(({ release }) => release ? [release] : []);

  /** With the ID where another mod has the same name. */
  const nameOf = (id: string) => {
    const name = members.get(id)?.name ?? choices.find((mod) => mod.id === id)?.name ?? (ownOf(id) ? ofInstalled(ownOf(id)!).name : id);
    return [...members.values()].some((other) => other.id !== id && other.name === name) ? `${name} (${id})` : name;
  };
  const names = (ids: Iterable<string>) => [...new Set([...ids].map(nameOf))];
  const requirers = (id: string) => names((wants.get(id) ?? []).flatMap(({ by }) => by === id ? [] : [by]));
  const lockedBy = new Map<string, string[]>(), addedFor = new Map<string, string[]>();
  for (const [id, { provided }] of members) {
    if (isCore(id) || provided !== undefined) continue;
    if (picks.has(id)) addedFor.set(id, requirers(id));
    // mods that need each other do not hold each other: one of them has to be the first to go
    const held = [...dependents(id, wants)].some((other) => base.has(other) && other !== id && !dependents(other, wants).has(id));
    if (picks.has(id) || held) lockedBy.set(id, requirers(id));
  }

  const problems = new Map<string, Problem>(), issues: Issue[] = [];
  const needText = (id: string, range: string | null) => `${nameOf(id)}${range && range !== "*" ? ` ${range}` : ""}`;
  const raise = (key: string, ids: string[], why: [string, string][]) =>
    issues.push({ key, involved: ids.flatMap((id) => [id, ...dependents(id, wants)]), why: new Map(why) });
  const fixesFor = (id: string, solvedBy: (own: Member) => boolean): Fix[] => {
    if (isCore(id)) return [];
    const off = [id, ...[...dependents(id, wants)].filter((other) => other !== id)];
    const own = ownOf(id);
    const kept = own && chosen(id) && !needsReplacement(own) ? ofInstalled(own) : undefined;
    return [
      ...(kept && solvedBy(kept) ? [{ label: `Keep ${nameOf(id)} ${kept.version}`, keep: id }] : []),
      { label: `Switch off ${names(off).join(" and ")}`, off },
    ];
  };
  const report = (key: string, title: string, text: string, fixes: Fix[]) => {
    const labels = new Set<string>();
    problems.set(key, { key, title, text: files.length ? `${text} A ZIP file you chose may change this: the check will tell.` : text,
      fixes: fixes.filter(({ label }) => !labels.has(label) && labels.add(label)) });
  };
  for (const [id, wanted] of wants) for (const { by, range } of wanted) {
    if (isCore(id) && !core) continue;
    const have = members.get(id);
    if (have && meets(have, range)) continue;
    const need = needText(id, range);
    const withoutNeed = (own: Member) => ranges(own.manifest?.requires).every(([other, wants]) =>
      other !== id || !!have && meets(have, wants));
    const fixes = fixesFor(by, withoutNeed);
    let text: string;
    if (have?.provided !== undefined) text = `This tinkerglass has it built in, for mods that need ${have.provided}.`;
    else if (isCore(id)) text = have ? `This tinkerglass has ${have.version}.` : "This tinkerglass does not have it.";
    else if (have) {
      text = `${have.version} is ${chosen(id) ? "selected" : "on your goggles"}. Choose another version in its details, if one fits.`;
      fixes.unshift(...fixesFor(id, (own) => fits(own.version, range)).filter((fix) => "keep" in fix));
    } else text = candidates(id, wanted).length
      ? "It is offered in several places or builds: switch on the one you want."
      : "The list has no version of it that can be added.";
    report(`${by} needs ${id}`, `${nameOf(by)} needs ${need}.`, text, fixes);
    raise(`${by} needs ${id}`, [by, id], [[id, `${nameOf(by)} needs ${range}`], [by, `it needs ${need}`]]);
  }
  const clashes = (a: Member, b: Member) => ranges(a.manifest?.conflicts).some(([id, range]) =>
    id === b.id && b.version !== null && fits(b.version, range));
  for (const a of members.values()) for (const b of members.values()) {
    if (a === b || !clashes(a, b)) continue;
    const key = [a.id, b.id].sort().join(" and ");
    if (problems.has(key)) continue;
    report(key, `${nameOf(a.id)} and ${nameOf(b.id)} can't be on the goggles together.`, isCore(a.id) || isCore(b.id) ? "" : "Switch one of them off.", [
      ...fixesFor(a.id, (own) => !clashes(own, b) && !clashes(b, own)),
      ...fixesFor(b.id, (own) => !clashes(own, a) && !clashes(a, own)),
    ]);
    raise(key, [a.id, b.id], [[a.id, `it can't be together with ${nameOf(b.id)}`], [b.id, `it can't be together with ${nameOf(a.id)}`]]);
  }
  for (const { id, release } of picks.values()) {
    const own = ownOf(id);
    if (remove.includes(id))
      raise(`keeps ${id}`, [id], (wants.get(id) ?? []).map(({ by }) => [by, `it needs ${nameOf(id)}, which you switched off`]));
    if (release && own && !needsReplacement(own))
      raise(`changes ${id}`, [id], (wants.get(id) ?? []).map(({ by, range }) => [by, `it needs ${needText(id, range)}`]));
  }
  return {
    selectedMods: added.length ? [...selectedMods, ...added] : selectedMods,
    remove: picks.size ? remove.filter((id) => !picks.has(id)) : remove,
    lockedBy, addedFor, neededBy: (id) => [...dependents(id, wants)].filter((other) => other !== id),
    problems: [...problems.values()], issues, blocked: problems.size > 0 && !files.length,
  };
}

/** A selection without this mod and the mods that need it. Where only the selected version of an installed mod needs it,
 *  the installed one stays (`kept`). */
export function withoutMod(id: string, input: NeedsInput): Pick<NeedsInput, "selectedMods" | "selectedLocal" | "remove"> & { off: NamedMod[]; kept: NamedMod[] } {
  const named = (ids: readonly string[]) => ids.map((id) => {
    const own = input.installed.find((mod) => mod.id === id);
    return { id, name: input.selectedMods.find((mod) => mod.id === id)?.name ?? input.locals.find((mod) => mod.id === id)?.manifest?.name ??
      (own ? ofInstalled(own).name : id) };
  });
  const deselect = (from: NeedsInput, ids: readonly string[]): NeedsInput => ({ ...from,
    selectedMods: from.selectedMods.filter((mod) => !ids.includes(mod.id)), selectedLocal: from.selectedLocal.filter((other) => !ids.includes(other)) });
  const switchOff = (from: NeedsInput, ids: readonly string[]): NeedsInput => ({ ...deselect(from, ids),
    remove: [...new Set([...from.remove, ...ids.filter((other) => input.installed.some((mod) => mod.id === other))])] });
  const chosen = (from: NeedsInput, other: string) => from.selectedLocal.includes(other) || from.selectedMods.some((mod) => mod.id === other);

  let now = switchOff(input, [id]);
  const kept = resolveNeeds(now).neededBy(id).filter((other) => chosen(now, other) &&
    now.installed.some((mod) => mod.id === other && !needsReplacement(mod)) && !now.remove.includes(other));
  now = deselect(now, kept);
  const off: string[] = [];
  for (;;) {
    const needs = resolveNeeds(now);
    // what is only there because others need it goes with them
    const found = needs.neededBy(id).filter((other) => !needs.addedFor.has(other));
    if (!found.length) break;
    off.push(...found);
    now = switchOff(now, found);
  }
  return { selectedMods: now.selectedMods, selectedLocal: now.selectedLocal, remove: now.remove,
    off: named(off), kept: named(kept.filter((other) => !off.includes(other))) };
}

/** The issues that these updates bring to a selection. */
function newIssues(updates: readonly KnownMod[], base: NeedsInput): Issue[] {
  const issues = (mods: readonly KnownMod[]) => resolveNeeds({ ...base,
    selectedMods: [...base.selectedMods.filter(({ id }) => !mods.some((mod) => mod.id === id)), ...mods] }).issues;
  const before = new Set(issues([]).map(({ key }) => key));
  return issues(updates).filter(({ key }) => !before.has(key));
}

/** The updates that can be included without asking: together they bring no issue that `base` does not have. Whatever
 *  the order they come in, the same ones are left out; between two that exclude each other, the first by ID stays. */
export function fittingUpdates(updates: readonly KnownMod[], base: NeedsInput): KnownMod[] {
  const sorted = [...updates].sort((a, b) => a.id < b.id ? -1 : 1);
  let kept = sorted;
  for (let issues = newIssues(kept, base); issues.length; issues = newIssues(kept, base)) {
    const involved = new Set(issues.flatMap((issue) => issue.involved));
    const rest = kept.filter(({ id }) => !involved.has(id));
    kept = rest.length < kept.length ? rest : [];
  }
  // left out with the one that broke something: they may fit without it, alone or two together
  for (;;) {
    const left = sorted.filter((mod) => !kept.includes(mod));
    const groups = [...left.map((mod) => [mod]), ...left.flatMap((a, i) => left.slice(i + 1).map((b) => [a, b]))];
    const group = groups.find((mods) => !newIssues([...kept, ...mods], base).length);
    if (!group) break;
    kept = [...kept, ...group];
  }
  return updates.filter((mod) => kept.includes(mod));
}

/** Why an update does not fit a selection; nothing when it does. */
export function updateReason(update: KnownMod, base: NeedsInput): string | undefined {
  const [issue] = newIssues([update], base);
  return issue && (issue.why.get(update.id) ?? "it does not fit the other mods");
}
