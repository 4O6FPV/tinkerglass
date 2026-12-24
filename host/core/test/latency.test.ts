// The latency trace (device/sdk/tg_trace.h): each frame is followed by its number through the stages.
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyse, measureLatency, parseTrace, roundScript, stats } from "../src/latency.ts";
import type { Device } from "../src/device.ts";

const KEY = ["10000 key 2 8000", "13000 drawn", "14000 published 6", "14500 seen 6", "18000 applied 6", "26000 pushed 6"];

test("a key's stages add up to its total", () => {
  const l = analyse(parseTrace(KEY.join("\n")));
  assert.deepEqual(Object.entries(l.key).map(([k, s]) => [k, s?.median]),
    [["read", 2], ["draw", 3], ["publish", 1], ["pickup", 0.5], ["copy", 3.5], ["push", 8], ["total", 18]]);
  assert.equal(l.skipped, 0);
});

test("keys without a frame of their own are not counted, nor given the next key's frame", () => {
  const l = analyse(parseTrace(["1000 key 1 500", "2000 drawn", ...KEY].join("\n")));
  assert.equal(l.key.total?.n, 1);
  assert.equal(l.skipped, 1);
  assert.equal(analyse(parseTrace("1000 key 7 500\n2000 closed")).skipped, 0, "holding BACK closes: no frame expected");
  // an event time on another clock (0) says nothing
  assert.equal(analyse(parseTrace(KEY.join("\n").replace("8000", "0"))).skipped, 1);
});

test("an opening ends when the card, drawn with its content, is where it stays", () => {
  const l = analyse(parseTrace(["2000 console 1000", "4000 launch core.settings.0", "9000 open settings", "12000 fonts",
    "20000 drawn", "21000 published 2", "21100 seen 2", "22000 applied 2", "23000 front", "24000 pushed 2",
    "24001 step", "36001 step", "50000 still", "50001 step", "90000 closed"].join("\n")));
  assert.deepEqual(Object.entries(l.open).map(([k, s]) => [k, s?.median]),
    [["key", 1], ["launch", 2], ["start", 5], ["fonts", 3], ["content", 12], ["slide", 26], ["total", 49]]);
  assert.deepEqual([l.steps.count?.median, l.steps.gap?.max], [3, 14], "three pictures, the longest wait 14 ms");
});

test("a closing ends with the first frame without the card", () => {
  const l = analyse(parseTrace([...KEY, "30000 key 6 29000", "38000 closed", "138000 gone", "200000 key 7 150000", "210000 closed",
    "300000 gone", "400000 key 6 1", "410000 closed"].join("\n")));
  assert.deepEqual(Object.entries(l.close).map(([k, s]) => [k, s?.n, s?.median]), [["release", 2, 9], ["repaint", 2, 95], ["total", 2, 104]]);
  assert.equal(l.key.total?.n, 1);
});

test("lines of several writers are put in order; torn ones are left out", () => {
  assert.deepEqual(parseTrace("20 seen 2\n10 published 2\n30 pus\u0000\nnoise\n").map((e) => e.us), [10, 20]);
});

test("median, 95th percentile and slowest", () => {
  assert.deepEqual(stats(Array.from({ length: 100 }, (_, i) => (i + 1) * 1000)), { n: 100, median: 50.5, p95: 95, max: 100 });
  assert.equal(stats([]), null);
});

test("each key is sent only after a look that the console is still open", () => {
  const lines = roundScript(2, 3).split("\n");
  const keys = lines.flatMap((l, i) => (/^(if .*)?sendevent|^if /.test(l) ? [i] : []));
  assert.equal(keys.length, 2, "the loop's key and BACK; LEFT is in the opening loop");
  for (const i of keys) assert.match(lines[i - 1], / closed.*-lt 2 \]; \} \|\| exit 8/);
  const rows = roundScript(2, 3, true).split("\n").filter((l) => l.startsWith("sendevent"));
  assert.equal(rows.length, 2, "RIGHT to the rows, then the same BACK");
  assert.match(lines[0], /^p=0; while .* front.*-lt 2 \]; do .*\[ \$p -ge 3 \] && exit 9;/);
  assert.ok(roundScript(50, 100, true).length < 8000, "fits the control link's command limit");
});

test("a frame seen before the app wrote that it published it still counts", () => {
  const l = analyse(parseTrace(KEY.join("\n").replace("14500 seen", "13900 seen")));
  assert.deepEqual([l.skipped, l.key.publish?.median, l.key.pickup?.median, l.key.total?.median], [0, 0.9, 0, 18]);
});

test("a second measurement is refused and leaves the first one's trace", async () => {
  const cmds: string[] = [];
  const dev = { sh: async (c: string) => { cmds.push(c); return { code: 6, out: "" }; } } as unknown as Device;
  await assert.rejects(measureLatency(dev, { rounds: 1, keys: 1 }), /another latency measurement/);
  assert.equal(cmds.length, 1);
});

test("the trace file is removed also when the console does not open", async () => {
  const cmds: string[] = [];
  const dev = { sh: async (c: string) => { cmds.push(c); return { code: c.includes("sendevent") ? 9 : 0, out: "" }; } } as unknown as Device;
  await assert.rejects(measureLatency(dev, { rounds: 3, keys: 2 }), /did not open with LEFT/);
  assert.match(cmds.at(-1)!, /^rm -f .*ui\.trace/);
  assert.equal(cmds.length, 3, "no further round");
});
