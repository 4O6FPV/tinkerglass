// "Apply without X": the mod that most likely stopped tinkerglass is switched off in the pending changes. Nothing is
// installed until the user presses Apply there.
import { device } from "#core/contract.ts";
import { readLocalModRelease } from "#core/mod/compose.ts";
import { isCore, type Manifest } from "#core/mod/manifest.ts";
import type { NamedMod } from "./mod-review.ts";
import { withoutMod, type NeedsInput } from "./requirements.ts";

/** The mod switched off by itself, and what went with it. */
export interface Avoided extends NamedMod {
  /** switched off as well: they need it */
  off: NamedMod[];
  /** they keep their installed version: only the selected one needs it */
  kept: NamedMod[];
}

/** Whether a crash's suspect can be switched off: it is a mod, on the goggles or among the changes to apply. */
export const canLeaveOut = (suspect: string | null | undefined, ...ids: readonly (readonly string[])[]): boolean =>
  !!suspect && suspect !== "loader" && suspect !== "core" && !isCore(suspect) && ids.some((some) => some.includes(suspect));

/** A chosen ZIP file; without a manifest it could not be read, which the check reports. */
export interface ZipMod { file: File; manifest?: Manifest }

/** Which mod a ZIP file has, only its content says. */
export const readZips = (files: readonly File[]): Promise<ZipMod[]> => Promise.all(files.map(async (file) => {
  try {
    if (file.size > device.limits.archive_bytes) return { file };
    return { file, manifest: (await readLocalModRelease(new Uint8Array(await file.arrayBuffer()))).mod.meta.manifest };
  } catch { return { file }; }
}));

/** withoutMod, where the mods in the ZIP files count as chosen too: a file goes with its mod. */
export function withoutModOrZips(id: string, input: Omit<NeedsInput, "files">, zips: readonly ZipMod[]) {
  const read = zips.flatMap(({ file, manifest }) => manifest ? [{ file, id: manifest.id, directory: "", manifest }] : []);
  const unreadable = zips.filter(({ manifest }) => !manifest);
  const all: NeedsInput = { ...input, files: unreadable,
    selectedLocal: [...input.selectedLocal, ...read.map((mod) => mod.id)], locals: [...read, ...input.locals] };
  // a file can be of a mod that is chosen otherwise as well, with other needs: each is looked at as the one chosen
  const keptZips = read.filter((mod) => withoutMod(id, { ...all, locals: [mod, ...all.locals],
    selectedMods: all.selectedMods.filter((other) => other.id !== mod.id) }).selectedLocal.includes(mod.id));
  const stays = new Set(keptZips.map(({ file }) => file));
  // only drop a bad ZIP from the final pass when another surviving source already represents its mod
  const otherSource = new Set([...keptZips.map((mod) => mod.id), ...input.selectedMods.map((mod) => mod.id), ...input.selectedLocal]);
  const finalZips = [...keptZips, ...read.filter((mod) => !stays.has(mod.file) && !otherSource.has(mod.id))];
  const { selectedLocal, ...rest } = withoutMod(id, { ...input, files: unreadable,
    selectedLocal: [...input.selectedLocal, ...finalZips.map((mod) => mod.id)], locals: [...finalZips, ...input.locals] });
  return { ...rest, selectedLocal: input.selectedLocal.filter((other) => selectedLocal.includes(other)),
    files: zips.filter(({ file, manifest }) => !manifest || stays.has(file)).map(({ file }) => file) };
}

const names = (mods: readonly NamedMod[]) => mods.map(({ name }) => name).join(", ");

/** `on`: the user switched it on again */
export function avoidedText({ off, kept }: Avoided, on: boolean): string {
  if (on) return "It is switched on again.";
  const one = off.length === 1;
  return `It is switched off in these changes${off.length ? `, and so ${one ? "is" : "are"} ${names(off)}, which ${one ? "needs" : "need"} it` : ""}.` +
    (kept.length ? ` ${names(kept)} ${kept.length === 1 ? "stays" : "stay"} at the installed version, as the selected one needs it.` : "");
}
