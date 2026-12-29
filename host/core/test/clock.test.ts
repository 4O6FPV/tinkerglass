// The goggles' clock from the host: what `date` says, and a set through the backend: on the Goggles 3
// the SetClock request (tgd clock: device/core/hub/test/clock.test.ts, device/core/link/test), on the
// N3 tgd through dji_services (flat-tgd.test.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkYear, clockOffset, describeOffset, formatWall, formatZone, hostWall, hostZoneMin, parseClock, parseWall, readClock, setClock, zoneAtWall } from "../src/clock.ts";
import { firmwareInfo } from "../src/contract.ts";
import type { Device } from "../src/device.ts";
import type { LinkGoggles } from "../src/goggles.ts";
import { Code, LinkError } from "../src/link.ts";

const DAY = 86_400_000;
const G3 = firmwareInfo("01.00.1600", "zv902");

/** Goggles 3 `behind` ms behind the host, at GMT+2, behind a link whose SetClock sets them as tgd
 *  would; `refuse`: what it answers instead. */
function goggles(o: { behind?: number; refuse?: LinkError } = {}) {
  let t = Date.UTC(2026, 11, 19, 13, 52, 48, 400), ahead = -(o.behind ?? 0), zone = 120;
  const now = () => t, sets: [number, number][] = [];
  const dev: Device = {
    label: "fake",
    sh: async () => ({ out: `${Math.floor((t + ahead) / 1000)} ${formatWall(t + ahead + zone * 60_000)}\n`, code: 0 }),
    push: async () => assert.fail("writes no files"),
    pull: async () => assert.fail("reads no files"),
  };
  const link = {
    async setClock(utcMs: number, zoneMin: number) {
      sets.push([utcMs, zoneMin]);
      if (o.refuse) throw o.refuse;
      t += 300;   // on its way: the server takes the time as right when it arrives
      ahead = utcMs - (t - 300);
      zone = Math.trunc(zoneMin / 60) * 60;
      return "clock set";
    },
  };
  const g = { link, device: () => dev, status: async () => null } as unknown as LinkGoggles;
  return { g, dev, now, sets };
}

test("typed dates: only real ones", () => {
  assert.equal(formatWall(parseWall("2026-12-19 14:52")!), "2026-12-19 14:52:00");
  assert.equal(parseWall("2026-12-19T14:52:49"), parseWall(" 2026-12-19 14:52:49 "));
  for (const bad of ["2026-02-30 10:00", "2026-12-19 25:00", "2026-13-01 10:00", "19.12.2026 14:52", "14:52", ""]) assert.equal(parseWall(bad), null, bad);
});

test("the goggles' date output: time and zone, also half-hour zones", () => {
  assert.deepEqual(parseClock("1797714486 2026-12-19 23:08:06\r\n"), { wall: parseWall("2026-12-19 23:08:06"), zoneMin: 120 });
  assert.equal(parseClock(`${Date.UTC(2026, 0, 1) / 1000} 2025-12-31 20:30:00`)!.zoneMin, -210);
  assert.equal(parseClock("date: bad format"), null);
  assert.equal(formatZone(120), "UTC+2");
  assert.equal(formatZone(-210), "UTC-3:30");
});

test("an offset in words", () => {
  assert.equal(describeOffset(-2), "in step");
  assert.equal(describeOffset(-3), "3 seconds behind");
  assert.equal(describeOffset(3600), "60 minutes ahead");
  assert.equal(describeOffset(-33 * 86_400), "33 days behind");
});


test("sync: the host's time and zone, by the request that runs tgd clock", async () => {
  const g = goggles({ behind: 33 * DAY });
  const before = await readClock(g.dev, g.now);
  assert.equal(describeOffset(clockOffset(before) - 7200 + hostZoneMin(g.now()) * 60), "33 days behind");
  const r = await setClock(g.g, G3, { now: g.now, service: async () => assert.fail("no service channel on the Goggles 3") });
  assert.ok(Math.abs(clockOffset(r)) <= 1);
  const zone = Math.trunc(hostZoneMin(g.now()) / 60) * 60 + 0;
  assert.equal(r.zoneMin, zone);
  assert.deepEqual(g.sets, [[hostWall(Date.UTC(2026, 11, 19, 13, 52, 48, 400)) - zone * 60_000, zone]], "the local time in the zone the goggles keep");
});

test("a chosen time and zone; in a half-hour zone the goggles show the right local time", async () => {
  const g = goggles(), wanted = parseWall("2030-01-02 03:04:05")!;
  const r = await setClock(g.g, G3, { now: g.now, time: () => wanted, zoneMin: -300 });
  assert.deepEqual([r.wall, r.zoneMin], [wanted, -300]);
  for (const [zoneMin, kept] of [[330, 300], [-210, -180], [0, 0]]) {
    const half = await setClock(g.g, G3, { now: g.now, time: () => wanted, zoneMin });
    assert.deepEqual([half.wall, half.zoneMin], [wanted, kept]);
  }
});

test("a year the goggles don't take is refused before anything is sent", async () => {
  const g = goggles();
  await assert.rejects(setClock(g.g, G3, { time: () => parseWall("2101-01-01 00:00")! }), RangeError);
  assert.deepEqual(g.sets, []);
  assert.throws(() => checkYear(parseWall("1999-12-31 23:59")!), /from 2020 to 2099/);
});

test("not installed, too old, refused: each says what to do or what happened", async () => {
  for (const [refuse, error] of [
    [new LinkError("tinkerglass is not installed", Code.NOT_INSTALLED), /^Error: setting the clock needs tinkerglass on the goggles: install it first$/],
    // an older tgd: its usage goes to stderr; core.link answers with the exit code, the N3's channel keeps it
    [new LinkError("tgd clock 1800000000000 60 1234 failed (exit 2)", Code.FAILED), /update it first/],
    [Object.assign(new Error("           power reboot|off|config get|set <mod> [key=value ...]|journal <text>|version"), { exit: 2 }), /update it first/],
    [new LinkError("clock not set: the goggles refused the time", Code.FAILED), /^Error: the clock was not set: the goggles refused the time$/],
    [new LinkError("clock not set: no confirmation; the time may be set", Code.FAILED), /^Error: the goggles did not confirm the new time: it may be set all the same$/],
    [new LinkError("setting the clock: no answer within 25 s", Code.TIMEOUT), /^Error: setting the clock failed, it may be set all the same: setting the clock: no answer/],
  ] as const) await assert.rejects(setClock(goggles({ refuse }).g, G3), error);
});

test("the zone of a chosen time is the one at that date", () => {
  const at = Date.UTC(2026, 6, 1, 12);
  assert.equal(zoneAtWall(hostWall(at)), hostZoneMin(at));
});

test("an unreadable clock is an error with what the goggles said", async () => {
  await assert.rejects(readClock({ ...goggles().dev, sh: async () => ({ out: "date: not found\n", code: 127 }) }), /could not be read: date: not found/);
});

