import type { TgdStatus } from "#core/tgd.ts";

/** The goggles' state for the desktop app's tray menu, one line each. */
export function trayLines(s: TgdStatus | null): string[] {
  if (!s) return ["Goggles connected"];
  return [
    `Goggles connected${s.battery ? ` · ${s.battery.soc} %${s.battery.charging ? ", charging" : ""}` : ""}`,
    s.installed ? `tinkerglass ${s.version ?? ""} · ${s.session?.running ? "running" : "stopped"}` : "tinkerglass is not installed",
    ...(s.installed ? [`${(s.mods ?? []).filter((m) => m.kind !== "core").length} mods`] : []),
  ];
}
