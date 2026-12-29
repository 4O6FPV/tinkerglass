// The goggles' clock: read with `date`, set with DJI's own "set date" message, which core.hub's
// program sends (device/core/hub/clock.c, the one mods use too) as `tgd clock` runs it. `date` in a
// shell would change the running clock alone, and the next power-on would bring the old time back.
//
// The goggles keep local time and a time zone. With a wrong zone, everything they store in UTC (a
// recording's date) is off by the difference. Times here are wall times: what a clock on the wall
// shows, as milliseconds as if that were UTC.
import { backendOf, type HostOpts } from "./backend.ts";
import { device, type FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";
import type { LinkGoggles } from "./goggles.ts";
import type { SessionOpts } from "./install.ts";
import { Code, LinkError } from "./link.ts";

const C = device.clock;

export interface ClockReading {
  /** what the goggles' clock showed */
  wall: number;
  /** their time zone, minutes east of UTC */
  zoneMin: number;
  /** what the host's clock showed at that moment */
  hostWall: number;
}

export interface SetClockOpts extends HostOpts, Pick<SessionOpts, "reconnect" | "reconnected"> {
  /** the wall time to set, asked right before it goes; the host's by default */
  time?: () => number;
  /** its time zone, minutes east of UTC; the host's by default */
  zoneMin?: number;
  now?: () => number;
}

/** Minutes east of UTC of this computer, at that moment (daylight saving time counts) */
export const hostZoneMin = (at = Date.now()) => -new Date(at).getTimezoneOffset();
export const hostWall = (at = Date.now()) => at + hostZoneMin(at) * 60_000;

/** Seconds the goggles are ahead of the host (negative: behind), as both clocks show it */
export const clockOffset = (r: ClockReading) => Math.round((r.wall - r.hostWall) / 1000);

const p2 = (n: number) => String(n).padStart(2, "0");

/** "2026-12-19 14:52:49" */
export const formatWall = (wall: number) => new Date(wall).toISOString().slice(0, 19).replace("T", " ");

/** "UTC+2", "UTC-3:30" */
export function formatZone(min: number): string {
  const a = Math.abs(min), m = a % 60;
  return `UTC${min < 0 ? "-" : "+"}${Math.floor(a / 60)}${m ? `:${p2(m)}` : ""}`;
}

/** "in step", "33 days behind", "2 minutes ahead" */
export function describeOffset(seconds: number): string {
  const a = Math.abs(seconds);
  if (a <= C.tolerance_s) return "in step";
  const [n, unit] = a < 120 ? [a, "second"] : a < 7200 ? [Math.round(a / 60), "minute"]
    : a < 172_800 ? [Math.round(a / 3600), "hour"] : [Math.round(a / 86_400), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"} ${seconds < 0 ? "behind" : "ahead"}`;
}

/** A date and time as typed, "2026-12-19 14:52[:49]"; null when it is not a real one. */
export function parseWall(text: string): number | null {
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?$/.exec(text.trim());
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6] ?? "00"}`;
  const t = Date.parse(`${iso.replace(" ", "T")}Z`);
  return Number.isFinite(t) && formatWall(t) === iso ? t : null;   // 30 February rolls over
}

/** Minutes east of UTC of this computer when its clock shows `wall` (a date in summer has summer's) */
export const zoneAtWall = (wall: number) => {
  const d = new Date(wall);
  return -new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()).getTimezoneOffset();
};

/** The zone the goggles keep for this one: whole hours, the rest dropped */
export const wholeHours = (zoneMin: number) => Math.trunc(zoneMin / 60) * 60;

/** Throws for a wall time in a year the goggles' clock does not take */
export function checkYear(wall: number): void {
  const y = new Date(wall).getUTCFullYear();
  if (!(y >= C.year_min && y <= C.year_max)) throw new RangeError(`the goggles' clock takes a year from ${C.year_min} to ${C.year_max}`);
}

/** `date "+%s %Y-%m-%d %H:%M:%S"`: the zone is the difference, as its name on the goggles
 *  ("GMT" for GMT+2) does not say it */
export function parseClock(out: string): { wall: number; zoneMin: number } | null {
  const m = /^(\d+) (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)$/m.exec(out.replace(/\r/g, ""));
  const wall = m && parseWall(m[2]);
  if (!m || wall === null) return null;
  return { wall, zoneMin: Math.round((wall / 1000 - Number(m[1])) / 60) };
}

/** Read-only. */
export async function readClock(dev: Device, now: () => number = Date.now): Promise<ClockReading> {
  const before = now();
  const r = await dev.sh('date "+%s %Y-%m-%d %H:%M:%S"');
  const c = parseClock(r.out);
  if (!c) throw new Error(`the goggles' clock could not be read: ${r.out.trim().slice(0, 200) || `exit code ${r.code}`}`);
  // the answer is whole seconds, half a second behind on average
  return { ...c, hostWall: hostWall((before + now()) / 2) - 500 };
}

/** Set the clock and the time zone with core.hub's program, the one mods use (the backend says how
 *  to reach it), then read what the goggles show. They keep whole hours of a zone: in a half-hour one
 *  they show the right local time, and what they store in UTC is off by the rest. */
export async function setClock(g: LinkGoggles, fw: FirmwareInfo | null | undefined, o: SetClockOpts = {}): Promise<ClockReading> {
  const now = o.now ?? Date.now, zone = wholeHours(o.zoneMin ?? hostZoneMin(now())) + 0;
  const wall = o.time ?? (() => hostWall(now()));
  let live = g;
  checkYear(wall());   // say so before anything is sent
  try {
    await backendOf(fw).setClock(g, () => ({ utcMs: wall() - zone * 60_000, zoneMin: zone }), { ...o, reconnected: (n) => { live = n; o.reconnected?.(n); } });
  } catch (e) {
    const said = e instanceof Error ? e.message : String(e);
    if ((e instanceof LinkError && e.code === Code.NOT_INSTALLED) || said === "tinkerglass is not installed") throw new Error("setting the clock needs tinkerglass on the goggles: install it first");
    // A tgd from before `tgd clock` prints its usage to stderr and exits 2: core.link then answers
    // "tgd clock … failed (exit 2)", the N3's channel keeps the code. Ours exits 2 only for arguments
    // no host sends.
    if ((e as { exit?: number }).exit === 2 || /^tgd clock .*failed \(exit 2\)$/.test(said)) throw new Error("the tinkerglass on the goggles cannot set the clock yet: update it first");
    // tgd says "clock not set" for every result but OK, also tg_clock_strerror(TG_CLOCK_UNCONFIRMED)'s
    if (said === "clock not set: no confirmation; the time may be set") throw new Error("the goggles did not confirm the new time: it may be set all the same");
    if (said.startsWith("clock not set: ")) throw new Error(`the clock was not set: ${said.slice(15)}`);
    throw new Error(`setting the clock failed, it may be set all the same: ${said}`);   // e.g. no answer
  }
  return readClock(live.device(), now);
}
