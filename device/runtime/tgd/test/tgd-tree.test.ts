// Host tests for tgd: uninstall, the directory tree and the hub. Fixtures in tgd.fixture.ts.
// Run: pnpm test (or tsx --test device/runtime/tgd/test/tgd-tree.test.ts)
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { FAKE_HUB, FAKE_LINK } from "./hostbuild.ts";
import { makeRoot, withEnv, type Root, stage, tgd, healthyNow, read, ctl, vendorRo, sleep, until, session, exited, remounts, describe, test } from "./tgd.fixture.ts";

test("uninstall with nothing on /vendor does not remount it", () => {
  const r = makeRoot();
  mkdirSync(join(r.dir, "data/tinkerglass/state"), { recursive: true });
  assert.equal(tgd(r, "uninstall").ok, true);
  assert.equal(remounts(r), "");
});

describe("tree", () => {
  const mode = (r: Root, p: string) => (statSync(join(r.dir, p)).mode & 0o7777).toString(8);

  test("commit creates every data dir with the contract mode, also over dirs a umask-000 shell made", () => {
    const r = makeRoot();
    mkdirSync(join(r.dir, "data/tinkerglass/log"), { recursive: true, mode: 0o777 });
    chmodSync(join(r.dir, "data/tinkerglass"), 0o777);
    chmodSync(join(r.dir, "data/tinkerglass/log"), 0o777);
    assert.equal(tgd(r, "commit", stage(r)).ok, true);
    for (const d of ["", "/config", "/data", "/state", "/log", "/run", "/run/demo", "/data/demo", "/run/display"])
      assert.equal(mode(r, `data/tinkerglass${d}`), "771", d || "data_root");
    const cur = readlinkSync(join(r.dir, "vendor/tinkerglass/current"));
    for (const d of ["vendor/tinkerglass", `vendor/tinkerglass/${cur}`, `vendor/tinkerglass/${cur}/mods/demo`])
      assert.equal(mode(r, d), "755", d);
    assert.equal(tgd(r, "status").tree, null);
  });

  test("the folder where mods leave their mDNS services is made with core.network, and only with it", async () => {
    const r = makeRoot(), dir = join(r.dir, "data/tinkerglass/run/network/mdns.d");
    assert.equal(tgd(r, "commit", stage(r)).ok, true);
    assert.ok(!existsSync(dirname(dir)));
    assert.equal(tgd(r, "commit", stage(r, { version: "0.2.0", extra: ["mod core.network 1.0.0 core", "dir network"] })).ok, true);
    assert.equal(mode(r, "data/tinkerglass/run/network/mdns.d"), "771");
    rmSync(dir, { recursive: true });
    assert.match(String(tgd(r, "status").tree), /mdns\.d missing/);
    assert.equal(tgd(r, "start", "--detach").ok, true);
    await until(() => existsSync(dir));
    tgd(r, "stop");
  });

  test("a session start repairs a deleted dir; status reports problems without fixing them", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    rmSync(join(r.dir, "data/tinkerglass/log"), { recursive: true });
    chmodSync(join(r.dir, "data/tinkerglass/config"), 0o777);
    assert.match(String(tgd(r, "status").tree), /log missing/);
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass/log")), "status changes nothing");
    const res = tgd(r, "start", "--detach");
    assert.equal(res.ok, true, JSON.stringify(res));
    await until(() => existsSync(join(r.dir, "data/tinkerglass/log")));
    assert.equal(mode(r, "data/tinkerglass/config"), "771");
    tgd(r, "stop");
  });

  test("a symlink where a dir belongs is refused, not followed", () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    rmSync(join(r.dir, "data/tinkerglass/log"), { recursive: true });
    mkdirSync(join(r.dir, "elsewhere"));
    symlinkSync(join(r.dir, "elsewhere"), join(r.dir, "data/tinkerglass/log"));
    const res = tgd(r, "start");
    assert.equal(res.ok, false);
    assert.match(String(res.error), /not a directory \(symlink\)/);
    assert.equal(read(r, "ui.log"), "", "no session");
  });

  test("tmp dir is checked for mode 0755 and repaired without touching its contents", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r)).ok, true);
    assert.equal(mode(r, "data/tinkerglass/tmp"), "755");
    writeFileSync(join(r.dir, "data/tinkerglass/tmp/keep"), "x");
    chmodSync(join(r.dir, "data/tinkerglass/tmp/keep"), 0o600);
    chmodSync(join(r.dir, "data/tinkerglass/tmp"), 0o777);
    assert.match(String(tgd(r, "status").tree), /tmp has mode 777, not 755/);
    const res = tgd(r, "start", "--detach");
    assert.equal(res.ok, true, JSON.stringify(res));
    await until(() => mode(r, "data/tinkerglass/tmp") === "755");
    assert.equal(mode(r, "data/tinkerglass/tmp/keep"), "600");
    assert.equal(tgd(r, "status").tree, null);
    tgd(r, "stop");
  });

  test("boot does not touch the tree when not armed", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    rmSync(join(r.dir, "data/tinkerglass/log"), { recursive: true });
    assert.equal(await exited(session(r, "boot")), 0);
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass/log")));
  });
});

describe("hub", () => {
  const hubLog = (r: Root) => read(r, "hub.log").split("\n").filter(Boolean);
  const hubStarts = (r: Root) => hubLog(r).filter((l) => l.startsWith("start"));
  const pidOf = (line: string) => Number(line.match(/pid=(\d+)/)![1]);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const tgLog = (r: Root) => read(r, "data/tinkerglass/log/tinkerglass.log");

  test("starts with the session, after the UI, and stops with it", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { hub: FAKE_HUB })).ok, true);
    assert.ok(existsSync(join(r.dir, "data/tinkerglass/run/hub")), "its run dir comes from the index");
    const c = session(r, "start");
    await until(() => hubStarts(r).length === 1);
    assert.match(read(r, "ui.log"), /^start /);
    const log = tgLog(r);
    assert.ok(log.indexOf("starting dji_glasses") < log.indexOf("hub started"), "the UI first");
    const pid = pidOf(hubStarts(r)[0]);
    assert.equal(tgd(r, "stop").ok, true);
    assert.equal(await exited(c), 0);
    assert.ok(hubLog(r).includes(`stop pid=${pid}`), "SIGTERM, an orderly stop");
    assert.ok(!alive(pid));
    assert.match(tgLog(r), /hub stopped/);
    assert.ok(!hubLog(r).some((l) => l.startsWith("stopper")), "no stopper without the IMU marker");
  });

  test("a hub that dies is restarted; the UI and the crash record are untouched", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r, { hub: FAKE_HUB }));
    const c = session(r, "start");
    try {
      await until(() => hubStarts(r).length === 1);
      process.kill(pidOf(hubStarts(r)[0]), "SIGKILL");
      await until(() => hubStarts(r).length === 2);
      assert.match(tgLog(r), /hub killed by signal 9 after \d+ ms; restarting in 100 ms/);
      assert.equal(read(r, "ui.log").split("\n").filter((l) => l.startsWith("start")).length, 1, "one UI start");
      assert.equal(read(r, "data/tinkerglass/state/last_crash"), "");
    } finally {
      tgd(r, "stop");
      await exited(c);
    }
  });

  test("a hub that keeps crashing backs off and changes nothing for health or boot start", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { hub: FAKE_HUB })).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    writeFileSync(join(r.dir, "hub.mode"), "crash");
    const c = session(r, "boot");
    try {
      await until(() => read(r, "data/tinkerglass/state/last_boot").includes("ok"));
      assert.equal(read(r, "data/tinkerglass/state/attempts").trim(), "0", "the boot counts as good");
      await sleep(600);
      const n = hubStarts(r).length;
      assert.ok(n >= 3 && n <= 7, `${n} starts in ~2.5 s with 100, 200, 400, 800 ms between them`);
      assert.match(tgLog(r), /restarting in 800 ms/);
      assert.equal(read(r, "data/tinkerglass/state/last_crash"), "");
    } finally {
      tgd(r, "stop");
      await exited(c);
    }
  });

  test("a hub that ignores SIGTERM is killed, and a left IMU marker makes tgd run its stopper", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r, { hub: FAKE_HUB }));
    writeFileSync(join(r.dir, "hub.mode"), "stubborn");
    r.env.TG_TEST_HUB_STOP_MS = "300";
    const c = session(r, "start");
    await until(() => hubStarts(r).length === 1);
    await until(() => existsSync(join(r.dir, "data/tinkerglass/run/hub/imu_on")));
    const pid = pidOf(hubStarts(r)[0]);
    assert.equal(tgd(r, "stop").ok, true);
    assert.equal(await exited(c), 0);
    assert.ok(!alive(pid), "killed");
    assert.match(tgLog(r), /hub did not stop in 300 ms, killed/);
    assert.ok(hubLog(r).includes("stopper -Z"), "the stopper ran");
    assert.ok(!existsSync(join(r.dir, "data/tinkerglass/run/hub/imu_on")));
    assert.match(ctl(r), /ctl\.start dji_glasses\n$/, "the stock UI is back");
  });

  test("the link starts with the session (with the version dir), is no menu app, and stops with it", async () => {
    const r = makeRoot();
    assert.equal(tgd(r, "commit", stage(r, { hub: FAKE_HUB, link: FAKE_LINK })).ok, true);
    const linkLog = () => read(r, "link.log").split("\n").filter(Boolean);
    const c = session(r, "start");
    await until(() => linkLog().length === 1 && hubStarts(r).length === 1);
    const [start] = linkLog();
    assert.match(start, /^start pid=\d+ dir=\/.*\/vendor\/tinkerglass\/v[^/]+$/, "the resolved version dir");
    const pid = pidOf(start);
    process.kill(pid, "SIGKILL");
    await until(() => linkLog().filter((l) => l.startsWith("start")).length === 2);
    assert.match(tgLog(r), /link killed by signal 9 after \d+ ms; restarting in 100 ms/);
    const pid2 = pidOf(linkLog().filter((l) => l.startsWith("start"))[1]);
    assert.equal(tgd(r, "stop").ok, true);
    assert.equal(await exited(c), 0);
    assert.ok(linkLog().includes(`stop pid=${pid2}`), "SIGTERM, an orderly stop");
    assert.doesNotMatch(tgLog(r), /stopping tinkerglass_link/, "not stopped as a menu app");
    assert.match(tgLog(r), /link stopped/);
  });

  test("a version without the hub runs without one", async () => {
    const r = makeRoot();
    tgd(r, "commit", stage(r));
    const c = session(r, "start");
    await until(() => healthyNow(r));
    tgd(r, "stop");
    await exited(c);
    assert.doesNotMatch(tgLog(r), /hub/);
  });
});
