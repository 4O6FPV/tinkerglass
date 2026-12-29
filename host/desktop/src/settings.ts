import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DesktopSettings } from "../../core/src/desktop.ts";

/** The app's settings in one JSON file; a missing or broken file gives the defaults. */
export function loadSettings(file: string): DesktopSettings {
  try {
    const stored = JSON.parse(readFileSync(file, "utf8")) as Partial<DesktopSettings>;
    const programs = Array.isArray(stored.programs) ? stored.programs.filter((x) => typeof x === "string") : [];
    return { tray: stored.tray === true, openOnStart: stored.openOnStart !== false, programs };
  } catch {
    return { tray: false, openOnStart: true, programs: [] };
  }
}

export function saveSettings(file: string, settings: DesktopSettings): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
}
