// The N3's launcher (tg_boot.sh) in a local shell: start at power-on only when it is on, the limit of
// failed starts, and the stock UI back after every failure. DJI's UI, pidof, pkill and setprop are
// small stand-ins; the limits are shortened.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { n3BootScript } from "../../../../host/cli/src/build.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { tmpDir } from "../../../../host/leftovers.ts";
import { linuxC } from "../../../../host/testing.ts";

const { test, after } = linuxC;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("n3boot-");
after(() => rmSync(TMP, { recursive: true, force: true }));

const SCRIPT = n3BootScript(ROOT);
const HEALTH_S = 2;

/** `ui`: what the modded UI does: report healthy and stay, stay without a report, or end at once. */
function goggles(name: string, ui: "healthy" | "silent" | "crash" | "init" | "noisy") {
  const root = join(TMP, name), bin = join(root, "bin"), state = join(root, "tg"), data = join(root, "data");
  for (const d of [bin, state, join(data, "current"), join(data, "run")]) mkdirSync(d, { recursive: true });
  mkdirSync(join(data, "state"));
  writeFileSync(join(root, "firmware"), "1.0");
  writeFileSync(join(data, "state/build"), "1.0|1.0\n");
  const put = (path: string, text: string) => { writeFileSync(path, text); chmodSync(path, 0o755); };
  const stock = join(root, "stock");
  writeFileSync(stock, "");
  writeFileSync(join(root, "loader.so"), "");
  writeFileSync(join(data, "current/flat.index"), `preload ${join(root, "loader.so")} lib/loader.so\npreload /vendor/tg_fpv.so mods/fpv/fpv.so\npreload /vendor/tg_core_menu.so core/menu.so\n`);
  put(join(bin, "getprop"), `#!/bin/sh\ncat ${root}/firmware\n`);
  put(join(bin, "pidof"), `#!/bin/sh\n[ -e ${stock} ] || kill -0 $(cat ${state}/ui.pid 2>/dev/null) 2>/dev/null\n`);
  put(join(bin, "pkill"), `#!/bin/sh\nrm -f ${stock}\n`);
  put(join(bin, "setprop"), `#!/bin/sh\necho "$1 $2" >> ${root}/props\n[ "$2" = 1 ] && touch ${stock}\nexit 0\n`);
  put(join(bin, "ui"), `#!/bin/sh\necho run >> ${root}/starts\n` + {
    healthy: `echo "pid=$$ loaded=1 expected=1 frames=3 t=1" > ${data}/run/health\nexec sleep 30\n`,
    silent: "exec sleep 30\n",
    crash: `echo done > ${data}/run/breadcrumb\necho "sig=11 pc=0x1 addr=0x0 lib=/vendor/tg_fpv.so" > ${data}/run/crash\nexit 1\n`,
    init: `echo "init /vendor/tg_core_menu.so" > ${data}/run/breadcrumb\nkill -9 $$\n`,
    noisy: `echo "pid=$$ loaded=1 expected=1 frames=3 t=1" > ${data}/run/health\necho chatter\nsleep 0.5\nhead -c 100000 /dev/zero | tr '\\0' x >&2\necho done > ${root}/noise\nexec sleep 30\n`,
  }[ui]);
  const script = join(root, "boot.sh");
  put(script, SCRIPT.replace(/^ATTEMPTS_MAX=.*$/m, "ATTEMPTS_MAX=2").replace(/^HEALTH_S=.*$/m, `HEALTH_S=${HEALTH_S}`)
    .replaceAll("HEALTH_S + 10", "HEALTH_S + 1").replace("t % 60", "t % 1").replace(/\bsleep 3\b/g, "sleep 0.1").replace(/\bsleep 0\.5\b/g, "sleep 0.05")
    .replaceAll("/data/local/tmp/tg", state).replaceAll("/data/tinkerglass", data).replaceAll("/system/bin/dji_glasses", join(bin, "ui"))
    .replaceAll("/sys/devices/platform/soc/soc:bootmode/bootmode", join(root, "bootmode")));
  // an unrelated library in LD_PRELOAD would make every program of the stand-in UI complain
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  const file = (n: string) => existsSync(join(state, n)) ? readFileSync(join(state, n), "utf8").trim() : null;
  return {
    state, stock, root, file, crash: () => existsSync(join(data, "state/last_crash")) ? readFileSync(join(data, "state/last_crash"), "utf8").trim() : null,
    setCrash: (text: string) => writeFileSync(join(data, "state/last_crash"), text),
    set: (n: string, text = "") => writeFileSync(join(state, n), text),
    run: (...args: string[]) => spawnSync("sh", [script, ...args], { env, encoding: "utf8", timeout: 30_000 }),
    start: (...args: string[]) => {
      const p = spawn("sh", [script, ...args], { env, stdio: "ignore" });
      return new Promise<void>((done) => p.once("exit", () => done()));
    },
    starts: () => existsSync(join(root, "starts")) ? readFileSync(join(root, "starts"), "utf8").split("\n").filter(Boolean).length : 0,
  };
}
async function until(what: string, ok: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !ok();) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("the limits come from the contract", () => {
  assert.match(SCRIPT, new RegExp(`^ATTEMPTS_MAX=${device.limits.boot_attempts_max}$`, "m"));
  assert.match(SCRIPT, new RegExp(`^HEALTH_S=${device.limits.health_check_s}$`, "m"));
  assert.doesNotMatch(SCRIPT, /@\w+@/);
});

test("at boot nothing starts while start at power-on is off, or with the kill switch", () => {
  const off = goggles("off", "healthy");
  off.run();
  assert.equal(off.starts(), 0);
  assert.ok(existsSync(off.stock), "the stock UI is not touched");
  assert.equal(off.file("last_boot"), null);
  const killed = goggles("killed", "healthy");
  killed.set("BOOT"); killed.set("DISABLED");
  killed.run();
  killed.run("start");
  assert.equal(killed.starts(), 0);
});

test("a host's start works while start at power-on is off, and does not count as a boot start", async () => {
  const g = goggles("manual", "healthy");
  const ended = g.start("start");
  await until("the UI", () => g.starts() === 1);
  g.set("stop");
  await ended;
  assert.deepEqual([g.file("attempts"), g.file("last_boot")], [null, null]);
  assert.ok(existsSync(g.stock), "the stock UI is back");
});

test("a healthy boot start clears the failed starts", async () => {
  const g = goggles("healthy", "healthy");
  g.set("BOOT"); g.set("attempts", "1\n");
  const ended = g.start();
  await until("the count", () => g.file("attempts") === "2" && g.file("launch.lock/checking") === "1");
  await until("the verdict", () => /Z ok$/.test(g.file("last_boot") ?? "") && g.file("launch.lock/checking") === null);
  assert.equal(g.file("attempts"), "0");
  g.set("stop");
  await ended;
  assert.equal(g.file("attempts"), "0");
});

test("a host's stop before the verdict is not a failed start", async () => {
  const g = goggles("stopped", "silent");
  g.set("BOOT");
  const ended = g.start();
  await until("the UI", () => g.starts() === 1);
  g.set("stop");
  await ended;
  assert.equal(g.file("attempts"), "0");
  assert.match(g.file("last_boot")!, /Z ok, stopped/);
});

for (const ui of ["crash", "silent"] as const)
  test(`two boot starts that ${ui === "crash" ? "crash" : "hang"} pause start at power-on; each brings the stock UI back`, () => {
    const g = goggles(`bad-${ui}`, ui);
    g.set("BOOT");
    g.run();
    assert.equal(g.file("attempts"), "1");
    assert.match(g.file("last_boot")!, /Z failed after \d+ s$/);
    assert.ok(existsSync(g.stock));
    g.run();
    assert.equal(g.file("attempts"), "2");
    assert.match(g.file("last_boot")!, /Z failed: boot start paused/);
    assert.ok(existsSync(g.stock));
    g.run();
    assert.equal(g.starts(), 2, "the third boot leaves the stock UI alone");
    assert.match(g.file("last_boot")!, /Z paused: 2 failed starts$/);
  });

test("a lock and a pid from before the last power-on are not believed, even when the pids are in use", async () => {
  const g = goggles("power-cut", "healthy");
  mkdirSync(join(g.state, "launch.lock"));
  g.set("launch.lock/boot", "another boot\n"); g.set("launch.lock/pid", `${process.pid}\n`); g.set("ui.pid", `${process.pid}\n`);
  const ended = g.start("start");
  await until("the UI", () => g.starts() === 1);
  assert.equal(g.file("launch.lock/boot"), readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
  g.run("start");
  assert.equal(g.starts(), 1, "a second launcher of this boot leaves");
  g.set("stop");
  await ended;
  assert.ok(!existsSync(join(g.state, "launch.lock")));
});

test("a changed firmware turns start at power-on off; a host can still start the mods", async () => {
  const g = goggles("firmware", "healthy");
  g.set("BOOT");
  writeFileSync(join(g.root, "firmware"), "2.0");
  g.run();
  assert.equal(g.starts(), 0);
  assert.match(g.file("last_boot")!, /Z skipped: firmware build changed since install$/);
  assert.equal(g.file("BOOT"), null);
  const ended = g.start("start");
  await until("the UI", () => g.starts() === 1);
  g.set("stop");
  await ended;
  const unknown = goggles("firmware-unknown", "healthy");
  unknown.set("BOOT");
  rmSync(join(unknown.root, "data/state/build"));
  unknown.run();
  assert.equal(unknown.starts(), 0, "no record is not a match");
});

test("a crash names the mod, in the words tgd uses; a host's stop is no crash; a healthy start ends the story", async () => {
  const crash = goggles("suspect-crash", "crash");
  crash.run("start");
  assert.match(crash.crash()!, /^\S+Z dji_glasses exited with 1; suspect=fpv; sig=11 pc=0x1 addr=0x0 lib=\/vendor\/tg_fpv\.so$/);
  const init = goggles("suspect-init", "init");
  init.run("start");
  assert.match(init.crash()!, /killed by signal 9; suspect=core\.menu; died during init of \/vendor\/tg_core_menu\.so$/);
  const hang = goggles("suspect-hang", "silent");
  hang.set("BOOT");
  hang.run();
  assert.match(hang.crash()!, /not healthy after \d+ s; suspect=unknown$/);
  const good = goggles("suspect-none", "healthy");
  good.setCrash("an earlier one\n");
  const ended = good.start("start");
  await until("the health check", () => good.crash() === null);
  good.set("stop");
  await ended;
  assert.equal(good.crash(), null);
});

test("the logs on flash stay small, and the UI's stdout is not kept", async () => {
  const g = goggles("noisy", "noisy");
  g.set("boot.log", "an old line\n".repeat(20_000));
  const ended = g.start("start");
  await until("the UI", () => g.starts() === 1);
  // only after all of it was written: before that the log is small by itself
  await until("the log to be cut", () => existsSync(join(g.root, "noise")) && readFileSync(join(g.state, "ui.log")).length <= 65_536);
  g.set("stop");
  await ended;
  assert.ok(readFileSync(join(g.state, "ui.log")).length <= 65_536);
  assert.doesNotMatch(g.file("ui.log")!, /chatter/);
  assert.ok(readFileSync(join(g.state, "boot.log")).length < 10_000);
  assert.match(g.file("boot.log")!, /modded UI pid=/);
});

test("a pid left by a restart is not our UI, even when the stock UI has it now", async () => {
  const g = goggles("restart", "healthy");
  g.set("ui.pid", `${process.pid}\n`);                 // in use, by someone else
  g.set("ui.boot", "another boot\n");
  const ended = g.start("start");
  await until("the UI", () => g.starts() === 1);
  assert.notEqual(g.file("ui.pid"), String(process.pid));
  g.set("stop");
  await ended;
});

test("an unreadable count means paused", () => {
  const g = goggles("garbage", "healthy");
  g.set("BOOT"); g.set("attempts", "x\n");
  g.run();
  assert.equal(g.starts(), 0);
});
