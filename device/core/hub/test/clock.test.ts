// `tinkerglass_hub --set-clock`, its SDK header and `tgd clock` (what hosts ask for) against a fake of
// DJI's message tool, which keeps the fake goggles' clock in $TG_ROOT/clock ("UTC_SECONDS ZONE_MIN").
// No hub runs in any of these.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { device } from "../../../../host/core/src/contract.ts";
import firmware from "../../../../contract/firmware.json" with { type: "json" };
import { linuxC } from "../../../../host/testing.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { buildHostHub, buildHostTgd, fakeClockTool } from "../../../runtime/tgd/test/hostbuild.ts";

const { before, describe, test } = linuxC;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const BIN = tmpDir("clock-bin-");
const HUB = join(BIN, "tinkerglass_hub"), CLIENT = join(BIN, "client"), TGD = join(BIN, "tgd"), N3 = join(BIN, "tinkerglass_hub_n3");

before(() => {
  buildHostHub(REPO, HUB);
  buildHostHub(REPO, N3, "zv300");
  buildHostTgd(REPO, TGD);
  execFileSync("cc", ["-DTG_HOST", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-I", join(REPO, "device/sdk"),
    "-o", CLIENT, join(REPO, "device/core/hub/test/clock_client.c")], { stdio: "inherit" });
});


function goggles(tool = "ok") {
  const dir = tmpDir("clock-");
  for (const d of ["run/hub", "log"]) mkdirSync(join(dir, "data/tinkerglass", d), { recursive: true });
  fakeClockTool(dir, tool !== "none");
  const env = { ...process.env, TG_ROOT: dir, TG_TEST_TOOL: tool, TG_TEST_HUB: HUB };
  return {
    env,
    hub: (...args: string[]) => { const r = spawnSync(HUB, ["--set-clock", ...args], { env, encoding: "utf8" }); return [r.status, r.stdout.trim()]; },
    clock: () => readFileSync(join(dir, "clock"), "utf8").trim().split(" ").map(Number),
    calls: () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [],
  };
}
const WANTED = Date.UTC(2027, 1, 28, 23, 59, 40);
const near = (s: number) => assert.ok(s * 1000 >= WANTED && s * 1000 <= WANTED + 2500, new Date(s * 1000).toISOString());

describe("hub: --set-clock", () => {
  test("sends DJI's message and reads the clock back; west, east and half-hour zones", () => {
    for (const [zone, kept] of [[60, 60], [0, 0], [-300, -300], [330, 300], [-210, -180]]) {
      const g = goggles();
      assert.deepEqual(g.hub(String(WANTED), String(zone)), [0, "clock: set"]);
      const [utc, z] = g.clock();
      near(utc);
      assert.equal(z, kept);
      assert.match(g.calls()[0], /^-J \S+ -S test -R diag -g 28 -t 1 -s 0 -c 4a -a 40 eb07[0-9a-f]{14} /);
    }
  });

  test("the sender: test/0 from our own config on the Goggles 3, DJI's test/diag on the N3", () => {
    const g = goggles(), n3 = goggles();
    assert.equal(g.hub(String(WANTED), "60")[0], 0);
    const path = /^-J (\S+) /.exec(g.calls()[0])![1], { platform, test: { mb_route_table: { diag } } } = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(path, join(g.env.TG_ROOT, device.paths.run, device.files.hub_clock_bus));
    assert.deepEqual([platform, diag.host, diag.index, diag["1c1"].target, diag["1c1"].index], [{}, "test", 0, "glass", 1]);
    assert.equal(spawnSync(N3, ["--set-clock", String(WANTED), "60"], { env: n3.env }).status, 0);
    assert.match(n3.calls()[0], /^-S test -R diag /);
    assert.ok(!existsSync(join(n3.env.TG_ROOT, device.paths.run, device.files.hub_clock_bus)));
  });

  test("a config that cannot be written: nothing is sent", () => {
    const g = goggles();
    rmSync(join(g.env.TG_ROOT, device.paths.run, "hub"), { recursive: true });
    assert.equal(g.hub(String(WANTED), "60")[0], 5);
    assert.deepEqual(g.calls(), []);
  });

  test("keep: the zone the goggles have", () => {
    const g = goggles();
    assert.deepEqual(g.hub(String(WANTED), "keep"), [0, "clock: set"]);
    assert.equal(g.clock()[1], 120);
    near(g.clock()[0]);
  });

  test("the tool starts shortly before the second it sends, for the time the message takes", () => {
    const leads = [1, 2, 3].map(() => {
      const g = goggles();
      assert.equal(g.hub(String(Date.now()), "0")[0], 0);
      return g.clock()[0] * 1000 - Number(readFileSync(join(g.env.TG_ROOT, "started"), "utf8"));
    });
    // a busy machine only makes it later
    const best = Math.max(...leads), lead = firmware.platforms.zv902.clock.send_lead_ms;
    assert.ok(best > lead / 2 && best <= lead, `${leads} ms`);
  });

  test("a refusal, silence, a clock that does not follow, a missing tool and a taken address are told apart", () => {
    for (const [tool, code] of [["refuse", 3], ["silent", 4], ["stuck", 4], ["none", 5], ["taken", 6]] as const) {
      const g = goggles(tool), [status, said] = g.hub(String(WANTED), "60");
      assert.equal(status, code, tool);
      assert.match(String(said), /^clock: (?!set$)/);
      assert.deepEqual(g.clock(), [1700000000, 120]);
    }
  });

  test("a tool that closes its output and never ends is given up on", () => {
    const started = Date.now();
    assert.equal(goggles("hang").hub(String(WANTED), "60")[0], 4);
    assert.ok(Date.now() - started < 12_000, `${Date.now() - started} ms`);
  });

  test("bad arguments send nothing", () => {
    const g = goggles();
    for (const args of [[], ["x", "60"], [String(WANTED)], [String(WANTED), "900"], [String(WANTED), "60", "-1"], [String(Date.UTC(2101, 0, 1)), "0"], [String(Date.UTC(2001, 0, 1)), "0"]])
      assert.equal(g.hub(...args)[0], 2, args.join(" "));
    assert.deepEqual(g.calls(), []);
  });

  test("the SDK header: same result, without the caller's LD_PRELOAD; two callers take turns and neither is late", async () => {
    const g = goggles(), run = () => spawn(CLIENT, [String(WANTED), "60"], { env: { ...g.env, LD_PRELOAD: "libm.so.6" }, stdio: "ignore" });
    const t0 = Date.now(), codes = await Promise.all([run(), run()].map(async (p) => (await once(p, "exit"))[0]));
    assert.deepEqual(codes, [0, 0]);
    assert.equal(g.calls().length, 2);
    assert.deepEqual(readdirSync(join(g.env.TG_ROOT, device.paths.run, "hub")).sort(), ["clock.lock", "clock_bus.json"]);
    assert.ok(g.calls().every((c) => c.endsWith("preload=")), g.calls().join("\n"));
    const late = g.clock()[0] * 1000 - WANTED;
    assert.ok(late >= 0 && late <= Date.now() - t0 + 1000, `${late} ms`);
    const missing = spawnSync(CLIENT, [String(WANTED), "60"], { env: { ...g.env, TG_TEST_HUB: "/nonexistent" }, encoding: "utf8" });
    assert.equal(missing.stdout, "5 could not be sent\n");
  });

  test("the SDK header: a caller that ignores SIGCHLD still gets the result", () => {
    for (const [tool, said] of [["ok", "0 set\n"], ["refuse", "3 the goggles refused the time\n"], ["none", "5 could not be sent\n"]] as const) {
      const g = goggles(tool), r = spawnSync(CLIENT, [String(WANTED), "60"], { env: { ...g.env, TG_TEST_NOCHLD: "1" }, encoding: "utf8" });
      assert.equal(r.stdout, said, tool);
    }
  });

  test("tgd clock: a host's time, right at the uptime it names; one line and tgd's exit codes", () => {
    const g = goggles(), up = () => Math.round(Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000);
    const tgd = (...args: string[]) => { const r = spawnSync(TGD, ["clock", ...args], { env: g.env, encoding: "utf8" }); return [r.status, r.stdout.trim()]; };
    // the request came 3 s ago: the time is set 3 s later than the one asked for
    assert.deepEqual(tgd(String(WANTED), "60", String(up() - 3000)), [0, "clock set"]);
    const [utc, zone] = g.clock();
    assert.ok(utc * 1000 >= WANTED + 3000 && utc * 1000 <= WANTED + 5500, new Date(utc * 1000).toISOString());
    assert.equal(zone, 60);
    for (const args of [["x", "60", "1"], [String(WANTED), "60"], [String(WANTED), "900", "1"]])   // the contract's zones end at ±840
      assert.equal(tgd(...args)[0], 2, args.join(" "));
    const no = goggles("refuse"), r = spawnSync(TGD, ["clock", String(WANTED), "60", String(up())], { env: no.env, encoding: "utf8" });
    assert.deepEqual([r.status, r.stdout.trim()], [1, "clock not set: the goggles refused the time"]);
  });
});
