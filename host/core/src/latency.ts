// `tg dev latency`: from a button to the screen in the console, stage by stage. The programs on the
// goggles append timestamps to run/ui.trace while it exists (device/sdk/tg_trace.h); this file
// creates it, presses the buttons, reads it back and removes it.
import { device, devPath } from "./contract.ts";
import { shOk, shq, type Device } from "./device.ts";
import { keyScript, type KeyName } from "./input.ts";

const TRACE = devPath("run", device.files.ui_trace);

export interface TraceEvent { us: number; stage: string; args: string[] }

export function parseTrace(text: string): TraceEvent[] {
  const events: TraceEvent[] = [];
  for (const line of text.split("\n")) {
    const m = /^(\d+) ([a-z]+)(?: (.*))?$/.exec(line.trim());
    if (m) events.push({ us: Number(m[1]), stage: m[2], args: m[3]?.split(" ") ?? [] });
  }
  return events.sort((a, b) => a.us - b.us);   // stable: several processes append
}

export interface Stats { n: number; median: number; p95: number; max: number }

/** In ms, from µs. */
export function stats(us: number[]): Stats | null {
  if (!us.length) return null;
  const s = [...us].sort((a, b) => a - b);
  const mid = s.length >> 1;
  const ms = (v: number) => Math.round(v / 10) / 100;
  return {
    n: s.length,
    median: ms(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2),
    p95: ms(s[Math.ceil(s.length * 0.95) - 1]),
    max: ms(s[s.length - 1]),
  };
}

/** What each step of a key press and of an opening ends with. */
export const KEY_STAGES = ["read", "draw", "publish", "pickup", "copy", "push"] as const;
export const OPEN_STAGES = ["key", "launch", "start", "fonts", "content", "slide"] as const;
/** From the key that closes the console, once it is read, to the screen without the card. */
export const CLOSE_STAGES = ["release", "repaint"] as const;

export interface Latency {
  key: Record<string, Stats | null>;
  open: Record<string, Stats | null>;
  close: Record<string, Stats | null>;
  /** the slide-in's pictures: how many per opening, and the time from one to the next */
  steps: { count: Stats | null; gap: Stats | null };
  /** keys that changed nothing on screen, or whose frame a later one replaced */
  skipped: number;
  /** presses of LEFT that did not open the console */
  ignored?: number;
  /** rounds whose opening or closing did not reach the screen in the trace */
  missing?: { open: number; close: number };
}

const EXIT = "7";   // TG_UI_EXIT (device/lib/ui/tg_ui.h)
const seqOf = (e: TraceEvent) => Number(e.args[0]);

/** The way of the first frame published in events[from..to): its times, or null if it did not get to the screen. */
function frame(events: TraceEvent[], from: number, to: number): { drawn: number; published: number; seen: number; applied: number; pushed: number } | null {
  let drawn = 0;
  for (let i = from; i < to; i++) {
    const e = events[i];
    if (e.stage === "drawn") drawn = e.us;
    if (e.stage !== "published" || !drawn) continue;
    // core.display can see the frame before the app has written "published"
    const at = (stage: string) => events.slice(from, to).find((x) => x.us >= drawn && x.stage === stage && seqOf(x) === seqOf(e))?.us;
    const seen = at("seen"), applied = at("applied"), pushed = at("pushed");
    return seen && applied && pushed ? { drawn, published: Math.min(e.us, seen), seen, applied, pushed } : null;
  }
  return null;
}

export function analyse(events: TraceEvent[]): Latency {
  const key: Record<string, number[]> = Object.fromEntries([...KEY_STAGES, "total"].map((s) => [s, []]));
  const open: Record<string, number[]> = Object.fromEntries([...OPEN_STAGES, "total"].map((s) => [s, []]));
  const close: Record<string, number[]> = Object.fromEntries([...CLOSE_STAGES, "total"].map((s) => [s, []]));
  const slide = { count: [] as number[], gap: [] as number[] };
  let skipped = 0;
  // a key's (or opening's) events end where the next one begins
  const next = (i: number) => {
    const n = events.findIndex((e, j) => j > i && (e.stage === "key" || e.stage === "console" || e.stage === "closed"));
    return n < 0 ? events.length : n;
  };
  events.forEach((e, i) => {
    if (e.stage === "key" && events[next(i)]?.stage === "closed") {
      const closed = next(i), gone = events.slice(closed, next(closed)).find((x) => x.stage === "gone")?.us;
      if (gone) {
        close.release.push(events[closed].us - e.us);
        close.repaint.push(gone - events[closed].us);
        close.total.push(gone - e.us);
      }
      if (gone || e.args[0] === EXIT) return;
    }
    if (e.stage === "key") {
      if (e.args[0] === EXIT) return;   // the BACK held to close
      const pressed = Number(e.args[1]);
      const f = pressed > 0 ? frame(events, i, next(i)) : null;
      if (!f) { skipped++; return; }
      const t = [pressed, e.us, f.drawn, f.published, f.seen, f.applied, f.pushed];
      KEY_STAGES.forEach((s, k) => key[s].push(t[k + 1] - t[k]));
      key.total.push(f.pushed - pressed);
    } else if (e.stage === "console") {
      const end = next(i), pressed = Number(e.args[0]);
      const at = (stage: string) => { const j = events.findIndex((x, k) => k > i && k < end && x.stage === stage); return j < 0 ? null : j; };
      const steps = ["launch", "open", "fonts", "still"].map(at);
      if (!(pressed > 0) || steps.some((j) => j === null)) return;
      const f = frame(events, steps[2]!, end);   // the first frame has the content; the card starts off the screen
      if (!f) return;
      const [launch, start, fonts, still] = steps.map((j) => events[j!].us);
      const t = [pressed, e.us, launch, start, fonts, f.pushed, still];
      OPEN_STAGES.forEach((s, k) => open[s].push(t[k + 1] - t[k]));
      open.total.push(still - pressed);
      const shown = events.slice(i, end).filter((x) => x.stage === "step").map((x) => x.us);
      slide.count.push(shown.length * 1000);   // stats() divides
      for (let k = 1; k < shown.length; k++) slide.gap.push(shown[k] - shown[k - 1]);
    }
  });
  const all = (r: Record<string, number[]>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, stats(v)]));
  return { key: all(key), open: all(open), close: all(close), steps: { count: stats(slide.count), gap: stats(slide.gap) }, skipped };
}

/** Shell: whether the trace has fewer than `n` lines of a stage. */
const fewer = (stage: string, n: number) => `[ "$(grep -c ' ${stage}' ${shq(TRACE)})" -lt ${n} ]`;
/** Shell: wait until it has them, at most `polls` times 50 ms. */
const waitFor = (stage: string, n: number, polls: number) =>
  `i=0; while ${fewer(stage, n)} && [ $i -lt ${polls} ]; do i=$((i+1)); sleep 0.05; done`;

/** One round's shell script: open with LEFT, the keys, close by holding BACK. No key goes out once the
 *  console closed (it would reach DJI's UI) or the trace is removed. LEFT is pressed again when nothing
 *  opened; "presses N" says how often. Exit 9: it did not open, 8: it closed early, 7: it did not close.
 *  With `rows`, RIGHT goes first: the console opens on its categories, where RIGHT only moves on to the
 *  page's rows. A loop, not a line per key: the control link bounds a command's length. */
export function roundScript(round: number, keys: number, rows = false): string {
  const traced = `[ -e ${shq(TRACE)} ]`;
  const open = `{ ${traced} && ${fewer("closed", round)}; } || exit 8`;
  const lines = [
    `p=0; while ${fewer("front", round)}; do ${traced} || exit 8; [ $p -ge 3 ] && exit 9; p=$((p+1)); ${keyScript("LEFT")}; ${waitFor("front", round, 20)}; done; echo "presses $p"`,
    "sleep 0.6",
  ];
  if (rows) lines.push(open, keyScript("RIGHT"), "sleep 0.3");
  lines.push(
    `k=0; while [ $k -lt ${keys} ]; do`,
    open,
    `if [ $((k % 2)) -eq 0 ]; then ${keyScript("DOWN")}; else ${keyScript("UP")}; fi`,
    // uneven gaps (0.250 to 0.269 s), so that the presses don't fall into step with a poll or the screen
    "sleep 0.$((250 + k * 7 % 20)); k=$((k+1))",
    "done",
    open, keyScript("BACK", "tap", 1700), waitFor("closed", round, 40), `${fewer("closed", round)} && exit 7`,
    waitFor("gone", round, 40), "sleep 1",
  );
  return lines.join("\n");
}

/** Shell: create the trace, which only one measurement may own. A running one writes to it all the
 *  time: one untouched for a minute was left by a measurement that was cut off. */
const CLAIM = `(f=${shq(TRACE)}; [ -e $f ] && [ $(($(date +%s) - $(stat -c %Y $f))) -lt 60 ] && exit 6; rm -f $f; set -C; : > $f)`;

export async function measureLatency(dev: Device,
  o: { rounds: number; keys: number; rows?: boolean; log?: (s: string) => void; signal?: AbortSignal }): Promise<Latency> {
  let ignored = 0;
  const claim = await dev.sh(CLAIM);
  if (claim.code === 6) throw new Error("another latency measurement is running on these goggles (or was cut off less than a minute ago)");
  if (claim.code !== 0) throw new Error(`the trace file was not created (exit ${claim.code}): ${claim.out.trim()}`);
  const remove = async () => { await shOk(dev, `rm -f ${shq(TRACE)}`); };
  // without the file, the running round sends no further key
  const abort = () => { void remove().catch(() => {}); };
  o.signal?.addEventListener("abort", abort);
  let failed = true;
  try {
    for (let round = 1; round <= o.rounds; round++) {
      o.signal?.throwIfAborted();
      // in a subshell: its exit code is the script's, not the end of the ADB shell
      const r = await dev.sh(`(\n${roundScript(round, o.keys, o.rows)}\n)`);
      o.signal?.throwIfAborted();
      if (r.code === 8) throw new Error("the console closed during the measurement: stopped, no more keys sent");
      if (r.code === 7) throw new Error("the console did not close when BACK was held");
      if (r.code === 9) throw new Error("the console did not open with LEFT: is a session running, the home screen showing (no menu, no other app), "
        + "core.display's console_key on and the screens on?");
      if (r.code !== 0) throw new Error(`round ${round} failed (exit ${r.code}): ${r.out.trim()}`);
      const presses = Number(/^presses (\d+)$/m.exec(r.out)?.[1] ?? 1);
      ignored += presses - 1;
      o.log?.(`round ${round} of ${o.rounds}${presses > 1 ? `: LEFT pressed ${presses} times` : ""}`);
    }
    const l = analyse(parseTrace(await shOk(dev, `cat ${shq(TRACE)}`)));
    failed = false;
    return { ...l, ignored, missing: { open: o.rounds - (l.open.total?.n ?? 0), close: o.rounds - (l.close.total?.n ?? 0) } };
  } finally {
    o.signal?.removeEventListener("abort", abort);
    await remove().catch((e: Error) => {
      const left = `${TRACE} was not removed, the goggles keep writing timestamps to it: tg dev shell rm -f ${TRACE} (${e.message})`;
      if (!failed) throw new Error(left);
      o.log?.(left);   // the first error is the one to report
    });
  }
}

export function latencyText(l: Latency): string {
  const table = (title: string, rows: Record<string, Stats | null>) => {
    const n = rows.total?.n ?? 0;
    return [`${title} (${n}), ms`.padEnd(28) + ["median", "p95", "max"].map((h) => h.padStart(9)).join(""),
      ...Object.entries(rows).map(([k, s]) => `  ${k}`.padEnd(28) + (s ? [s.median, s.p95, s.max].map((v) => v.toFixed(2).padStart(9)).join("") : "        -"))];
  };
  return [...table("key to screen", l.key), "", ...table("console opening", l.open), "", ...table("console closing", l.close),
    ...(l.steps.count ? ["", ...table("slide-in", { "pictures (count)": l.steps.count, "time between two": l.steps.gap, total: l.steps.count }).slice(0, 3)] : []),
    ...(l.skipped ? [`${l.skipped} key(s) without a frame of their own, not counted`] : []),
    ...(l.ignored ? [`${l.ignored} press(es) of LEFT did not open the console`] : []),
    ...(l.missing?.open || l.missing?.close ? [`incomplete: ${l.missing.open} opening(s) and ${l.missing.close} closing(s) not measured`] : [])].join("\n");
}
