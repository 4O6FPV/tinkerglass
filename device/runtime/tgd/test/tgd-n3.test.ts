// Host tests for tgd as it is built for the Goggles N3 (the versioned layout): the
// permissive policy it carries as a file, arm's boot rc and its gate, and the cleanup of an older
// flat install.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { device } from "../../../../host/core/src/contract.ts";
import { describeLeftovers, killAll, leftovers, reap, tmpDir } from "../../../../host/leftovers.ts";
import { linuxC } from "../../../../host/testing.ts";
import { buildHostTgd, fakeEnv, makeFakeRoot } from "./hostbuild.ts";

const { test, before, after, afterEach } = linuxC;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TMP = tmpDir("tgd-n3-"), TGD = join(TMP, "tgd");
const STATE = "data/tinkerglass/state", CURRENT = "vendor/tinkerglass/current", FLAT_CURRENT = "data/tinkerglass/current";
const BLOCK = "cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD";
const POLICY_RC = `${STATE}/policy.rc`, ENFORCE = "sys/fs/selinux/enforce";

before(() => buildHostTgd(REPO, TGD, "zv300"));
after(() => rmSync(TMP, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const running: { r: Root; c: ChildProcess }[] = [];
type Root = { dir: string; env: NodeJS.ProcessEnv };
let n = 0;

function root(env: NodeJS.ProcessEnv = {}): Root {
  const dir = join(TMP, `g${n++}`);
  makeFakeRoot(dir);
  writeFileSync(join(dir, "stock_age"), "60000\n");
  return { dir, env: { ...fakeEnv(dir), TG_TEST_STOCK_WAIT_MS: "600", ...env } };
}
const read = (r: Root, path: string) => existsSync(join(r.dir, path)) ? readFileSync(join(r.dir, path), "utf8") : "";
const put = (r: Root, path: string, text: string, mode = 0o644) => {
  mkdirSync(dirname(join(r.dir, path)), { recursive: true });
  writeFileSync(join(r.dir, path), text, { mode });
};
function tgd(r: Root, ...args: string[]) {
  const p = spawnSync(TGD, args, { env: r.env, encoding: "utf8", timeout: 20000 });
  return { ok: p.status === 0, line: p.stdout.trim().split("\n").pop() ?? "", code: p.status };
}
function session(r: Root, mode: "boot" | "start"): ChildProcess {
  // a boot session switches USB in a detached child; the tests that are not about USB leave it off
  const usb = join(r.dir, "data/tinkerglass/state/usb_mode");
  if (mode === "boot" && existsSync(dirname(usb)) && !existsSync(usb)) writeFileSync(usb, "off\n");
  const c = spawn(TGD, [mode], { env: r.env, stdio: "ignore" });
  running.push({ r, c });
  return c;
}
const ended = (c: ChildProcess) => new Promise<number | null>((res) => { if (c.exitCode !== null || c.signalCode !== null) res(c.exitCode); else c.once("exit", res); });
async function until(what: string, f: () => boolean, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (f()) return; await sleep(30); }
  assert.fail(`timed out: ${what}`);
}

afterEach(async () => {
  const all = running.splice(0);
  for (const { r } of all) spawnSync(TGD, ["stop"], { env: r.env, timeout: 10000 });
  await Promise.all(all.map(async ({ c }) => { if (!await Promise.race([ended(c).then(() => true), sleep(5000).then(() => false)])) await killAll([c]); }));
  const left = all.flatMap(({ r }) => reap(r.dir));
  if (left.length) assert.fail(`left running by the test:\n  ${describeLeftovers(left)}`);
});

/** A stage for `version`; `policy` adds the permissive policy file the N3 versions carry. */
function stage(r: Root, opts: { version?: string; policy?: string; tgd?: string | Buffer } = {}): string {
  const st = join(r.dir, "data/tinkerglass/stage");
  rmSync(st, { recursive: true, force: true });
  const files: [string, string | Buffer, string, string][] = [
    ["bin/tgd", opts.tgd ?? "tgd-binary", "0755", "exec"],
    ["lib/loader.so", "loader", "0644", "lib"],
    ["core/display.so", "display", "0644", "lib"],
    ["mods/demo/demo.so", "demo", "0644", "lib"],
    ["boot.rc", "service tinkerglass_boot /x\n", "0644", "file"],
    ["menu", "", "0644", "file"],
  ];
  if (opts.policy !== undefined) files.push(["sepolicy", opts.policy, "0644", "file"]);
  const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
  const lines = ["tinkerglass-index 1", `version ${opts.version ?? "0.1.0"}`, `id ${sha(Buffer.concat(files.map((f) => Buffer.concat([Buffer.from(f[0]), Buffer.from(f[1])])))).slice(0, 8)}`, `sdk ${device.sdk}`];
  for (const [path, data, mode, label] of files) {
    mkdirSync(dirname(join(st, "files", path)), { recursive: true });
    writeFileSync(join(st, "files", path), data);
    lines.push(`file ${path} ${mode} ${label} ${sha(data)} ${Buffer.byteLength(data)}`);
  }
  lines.push("preload lib/loader.so", "preload core/display.so", "preload mods/demo/demo.so",
    "mod core.display 0.1.0 core", "mod demo 1.0.0 hook", "dir display", "dir demo", "boot_rc boot.rc");
  writeFileSync(join(st, "index"), lines.join("\n") + "\n");
  return st;
}

test("arm writes the policy rc and the trigger has init read it; boot loads the policy after the gates", async () => {
  const r = root();
  assert.equal(tgd(r, "commit", stage(r, { policy: "patched-policy" })).ok, true);
  assert.equal(existsSync(join(r.dir, POLICY_RC)), false, "no rc before arming");
  const arm = tgd(r, "arm");
  assert.equal(arm.ok, true, arm.line);
  assert.equal(read(r, POLICY_RC), "# written by tgd with the boot trigger; loads the installed version's permissive policy\n"
    + "on property:dji.tinkerglass.policy=1\n"
    + `    copy /${CURRENT}/sepolicy /sys/fs/selinux/load\n`
    + "    write /sys/fs/selinux/enforce 0\n");
  const payload = read(r, BLOCK);
  assert.ok(payload.includes(`setprop ctl.loadrc /${POLICY_RC};`), payload);
  assert.match(payload, /setprop ctl\.loadrc \/vendor\/tinkerglass\/boot\.rc;/);
  const c = session(r, "boot");
  await until("healthy", () => read(r, `${STATE}/last_boot`).trim().endsWith("ok"));
  const log = read(r, "data/tinkerglass/log/tinkerglass.log");
  assert.match(log, /boot: SELinux permissive \(patched policy\)/);
  assert.ok(log.indexOf("SELinux permissive") < log.indexOf("starting dji_glasses"), "before the modded session");
  assert.equal(read(r, ENFORCE), "0");
  assert.equal(tgd(r, "stop").ok, true);
  await ended(c);
});

test("a policy that does not take is a failed start: stock UI, attempt counted, trigger kept", async () => {
  const r = root({ TG_TEST_SELINUX_STUCK: "1", TG_TEST_POLICY_WAIT_MS: "200" });
  assert.equal(tgd(r, "commit", stage(r, { policy: "patched-policy" })).ok, true);
  assert.equal(tgd(r, "arm").ok, true);
  assert.equal(await ended(session(r, "boot")), 0);
  assert.equal(read(r, "ui.log"), "", "no modded UI");
  assert.equal(read(r, ENFORCE), "1");
  assert.equal(read(r, `${STATE}/attempts`).trim(), "1", "counted like any failed start");
  assert.match(read(r, `${STATE}/last_boot`), /skipped: SELinux switch failed/);
  assert.equal(existsSync(join(r.dir, BLOCK)), true, "the next boot tries again");
  const log = read(r, "data/tinkerglass/log/tinkerglass.log");
  assert.match(log, /boot: the permissive policy did not take/);
  assert.match(log, /boot: SELinux switch failed, stock UI/);
});

test("the gates leave the stock UI alone and ask init for no policy", async () => {
  const cases: [string, (r: Root) => void][] = [
    ["BACK", (r) => { r.env.TG_TEST_KEY_HELD = String(device.keys.BACK.code); }],
    ["firmware", (r) => put(r, "props/ro.build.display.id", "another")],
    ["attempts", (r) => put(r, `${STATE}/attempts`, "2\n")],
    ["charger", (r) => put(r, "sys/devices/platform/soc/soc:bootmode/bootmode", "1\n")],
  ];
  await Promise.all(cases.map(async ([name, arrange]) => {
    const r = root();
    assert.equal(tgd(r, "commit", stage(r, { policy: "patched-policy" })).ok, true);
    assert.equal(tgd(r, "arm").ok, true);
    arrange(r);
    assert.equal(await ended(session(r, "boot")), 0, name);
    assert.equal(read(r, "ui.log"), "", name);
    assert.equal(read(r, ENFORCE), "1", name);
    assert.equal(existsSync(join(r.dir, "props/dji.tinkerglass.policy")), false, name);
  }));
});

test("arm requires the policy file; disarm and a removed trigger remove its rc", () => {
  const missing = root();
  assert.equal(tgd(missing, "commit", stage(missing)).ok, true);
  assert.equal(tgd(missing, "arm").ok, false);
  assert.match(tgd(missing, "arm").line, /no SELinux policy to start with at power-on/);

  const r = root();
  assert.equal(tgd(r, "commit", stage(r, { policy: "patched-policy" })).ok, true);
  assert.equal(tgd(r, "arm").ok, true);
  assert.equal(existsSync(join(r.dir, POLICY_RC)), true);
  assert.equal(tgd(r, "disarm").ok, true);
  assert.equal(existsSync(join(r.dir, POLICY_RC)), false);
  assert.equal(existsSync(join(r.dir, BLOCK)), false);
});

test("commit removes what an install of the older firmware left, keeping settings", () => {
  const r = root();
  put(r, "vendor/tg_tgd", "old flat tgd", 0o755);
  put(r, "vendor/tg_loader.so", "old flat loader");
  put(r, "vendor/tg_boot.rc", "old flat rc");
  put(r, "vendor/etc/stock", "keep");
  put(r, `${FLAT_CURRENT}/flat.index`, "tinkerglass-flat 1\n");
  put(r, "data/tinkerglass/config/demo.conf", "colour=amber\n");
  mkdirSync(join(r.dir, "data/tinkerglass/log"), { recursive: true });
  assert.equal(tgd(r, "commit", stage(r, { policy: "patched-policy" })).ok, true);
  for (const f of ["vendor/tg_tgd", "vendor/tg_loader.so", "vendor/tg_boot.rc", `${FLAT_CURRENT}/flat.index`])
    assert.equal(existsSync(join(r.dir, f)), false, f);
  assert.equal(existsSync(join(r.dir, FLAT_CURRENT)), false);
  assert.equal(read(r, "vendor/etc/stock"), "keep");
  assert.equal(read(r, "data/tinkerglass/config/demo.conf"), "colour=amber\n");
  assert.equal(tgd(r, "status").ok, true);
  assert.match(read(r, "data/tinkerglass/log/tinkerglass.log"), /removed 3 file\(s\) of an install from older firmware/);
});

test("a commit over a flat install turns its boot start off before the new version runs", async () => {
  const r = root();
  put(r, "vendor/tg_tgd", "old flat tgd", 0o755);
  put(r, "vendor/tg_boot.rc", "old flat rc");
  put(r, `${FLAT_CURRENT}/flat.index`, "tinkerglass-flat 1\n");
  put(r, `${STATE}/armed`, "armed\n");
  const old = "/system/bin/setprop ctl.loadrc /vendor/tg_boot.rc; /system/bin/setprop dji.tinkerglass.boot 1; : upgrade_test";
  put(r, BLOCK, old, 0o600);
  put(r, "cache/upgrade_test/upgrade_info", `upgrade_tag:${device.init.cache_tag_key}\nvalue:0x${old.length.toString(16)}\n`, 0o600);
  assert.equal(tgd(r, "commit", stage(r, { policy: "patched-policy" })).ok, true);
  assert.deepEqual([existsSync(join(r.dir, STATE, "armed")), existsSync(join(r.dir, BLOCK))], [false, false]);
  session(r, "start");
  await until("the UI", () => read(r, "ui.log") !== "");
  assert.equal(existsSync(join(r.dir, BLOCK)), false, "no trigger for a version that is not healthy yet");

  // an update of a versioned install keeps it, as before
  const v = root();
  assert.equal(tgd(v, "commit", stage(v, { policy: "patched-policy" })).ok, true);
  assert.equal(tgd(v, "arm").ok, true);
  assert.equal(tgd(v, "commit", stage(v, { version: "9.9.9", policy: "patched-policy" })).ok, true);
  assert.deepEqual([existsSync(join(v.dir, STATE, "armed")), existsSync(join(v.dir, BLOCK))], [true, true]);
});

test("uninstall also removes an older flat install without a versioned one, keeping settings", () => {
  const r = root();
  put(r, "vendor/tg_tgd", "old flat tgd", 0o755);
  put(r, "vendor/tg_boot.rc", "old flat rc");
  put(r, "vendor/etc/stock", "keep");
  put(r, `${FLAT_CURRENT}/flat.index`, "tinkerglass-flat 1\n");
  put(r, "data/tinkerglass/config/demo.conf", "colour=amber\n");
  assert.equal(existsSync(join(r.dir, "vendor/tinkerglass")), false);
  const res = tgd(r, "uninstall");
  assert.equal(res.ok, true, res.line);
  for (const f of ["vendor/tg_tgd", "vendor/tg_boot.rc", FLAT_CURRENT]) assert.equal(existsSync(join(r.dir, f)), false, f);
  assert.equal(read(r, "vendor/etc/stock"), "keep");
  assert.equal(read(r, "data/tinkerglass/config/demo.conf"), "colour=amber\n");
  assert.equal(existsSync(join(r.dir, "mounts/vendor.rw")), false, "/vendor is read-only again");
  assert.match(read(r, "mounts/remount.log"), /rw\n.*ro\n$/);
});

test("uninstall removes the temporary file of a cut-off flat write, and no other dotfile", () => {
  const r = root();
  put(r, "vendor/.tg_1234abcd", "half a file");
  put(r, "vendor/.tg_notes", "keep");
  assert.equal(tgd(r, "uninstall").ok, true);
  assert.equal(existsSync(join(r.dir, "vendor/.tg_1234abcd")), false);
  assert.equal(read(r, "vendor/.tg_notes"), "keep");
});

test("a switch to another tgd hands the session over without waiting for a stock UI", async () => {
  const r = root();
  const own = readFileSync(TGD);
  assert.equal(tgd(r, "commit", stage(r, { tgd: own })).ok, true);
  const v1 = readdirSync(join(r.dir, "vendor/tinkerglass")).find((d) => d.startsWith("v"))!;
  const worker = spawn(join(r.dir, "vendor/tinkerglass", v1, "bin/tgd"), ["start"], { env: r.env, stdio: "ignore" });
  running.push({ r, c: worker });
  try {
    await until("the first UI healthy", () => /healthy/.test(read(r, "data/tinkerglass/log/tinkerglass.log")));
    // a handover has no stock UI; on the N3 the boot wait for one would run out and skip the start
    rmSync(join(r.dir, "stock_age"));
    r.env.TG_TEST_STOCK_WAIT_MS = "1500";
    const v2 = String(tgd(r, "commit", stage(r, { version: "0.2.0", tgd: Buffer.concat([own, Buffer.from("\0handover")]) })).line.match(/v0\.2\.0-[0-9a-f]+/)![0]);
    writeFileSync(join(r.dir, "data/tinkerglass/run/switch.req"), "switch\n");
    await until("the handed-over UI healthy", () => read(r, "data/tinkerglass/run/session").includes("healthy=1") && read(r, "data/tinkerglass/run/session").includes(`dir=${v2}`));
    const log = read(r, "data/tinkerglass/log/tinkerglass.log");
    assert.match(log, /handing the session over/);
    assert.doesNotMatch(log, /no stock UI to take over from/);
  } finally {
    tgd(r, "stop");
    await ended(worker);
  }
});
