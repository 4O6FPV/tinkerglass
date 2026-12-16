// Fixtures for the tgd host tests (tgd-*.test.ts): a host build of tgd, temporary roots ($TG_ROOT)
// with a fake dji_glasses, and the checks after each test. Each test file imports this, so its
// hooks run in that file; the files run side by side.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, closeSync, openSync, readSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../../host/testing.ts";
import { device } from "../../../../host/core/src/contract.ts";
import { fileURLToPath } from "node:url";
import { buildHostTgd, fakeEnv, makeFakeRoot } from "./hostbuild.ts";
import { describeLeftovers, killAll, leftovers, reap, tmpDir } from "../../../../host/leftovers.ts";

export const { describe, test } = linuxC;
const { after, afterEach, before } = linuxC;

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
export const BIN_DIR = tmpDir("tgd-bin-");
export const TGD = join(BIN_DIR, "tgd");

before(() => buildHostTgd(REPO, TGD));
after(() => rmSync(BIN_DIR, { recursive: true, force: true }));

// ---- fixtures ----------------------------------------------------------------

export const roots: string[] = [];
export const sessions: ChildProcess[] = [];

/** After each test its sessions are stopped as init would stop them: `tgd stop` for each root
 *  (boot and start detach, so a session outlives the tgd the test spawned), SIGTERM and then
 *  SIGKILL after 5 s for the tgds it spawned. What is still alive after that (a UI orphaned by a
 *  tgd the test killed, a forgotten helper) is killed and fails the test, naming it; a test that
 *  orphans the UI on purpose kills it in its own body (`killUi`). */
afterEach(async () => {
  const dirs = roots.splice(0);
  for (const dir of dirs) spawnSync(TGD, ["stop"], { env: fakeEnv(dir), timeout: 10000 });
  for (const c of sessions.splice(0)) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    c.kill("SIGTERM");
    const gone = await Promise.race([exited(c).then(() => true), sleep(5000).then(() => false)]);
    if (!gone) await killAll([c]);
  }
  const end = Date.now() + 3000;   // a stopping session needs a moment to wind down
  while (Date.now() < end && dirs.some((dir) => leftovers(dir).length > 0)) await sleep(50);
  const left = dirs.flatMap((dir) => reap(dir));
  if (left.length > 0) assert.fail(`left running by the test:\n  ${describeLeftovers(left)}`);
});

export function makeRoot(base = tmpdir()): Root {
  const dir = base === tmpdir() ? tmpDir("tgd-root-") : realpathSync(mkdtempSync(join(base, "tgd-root-")));
  roots.push(dir);
  makeFakeRoot(dir);
  return { dir, env: fakeEnv(dir) };
}

export const withEnv = (r: Root, env: NodeJS.ProcessEnv): Root => ({ ...r, env: { ...r.env, ...env } });
export const vendorEntries = (r: Root) => readdirSync(join(r.dir, "vendor/tinkerglass")).sort();
export const published = (r: Root, dir: unknown) => existsSync(join(r.dir, "vendor/tinkerglass", String(dir)));

export function leaseBase(info = readFileSync("/proc/self/mountinfo", "utf8")): string | null {
  const unesc = (s: string) => s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
  const mounts = info.trim().split("\n").map((l) => {
    const [pre, post] = l.split(" - ");
    const f = pre.split(" ");
    return { point: unesc(f[4]), opts: f[5].split(","), fstype: post.split(" ")[0] };
  });
  for (const base of [tmpdir(), "/dev/shm"]) {
    if (!existsSync(base)) continue;
    const real = realpathSync(base);
    const under = mounts.filter((m) => m.point === "/" || real === m.point || real.startsWith(m.point + "/"));
    const m = under.reduce((best, x) => (x.point.length >= best.point.length ? x : best));
    if (m.fstype !== "overlay" && !m.opts.includes("noexec")) return base;
  }
  return null;
}

export const leasePrerequisite = "needs an executable non-overlay temp directory; ./tg dev test --container supplies one";

export interface Root {
  dir: string;
  env: NodeJS.ProcessEnv;
}

export const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export interface StageFile { path: string; data: string | Buffer; mode?: string; label?: string }

/** Write a stage dir and return its device path. */
export function stage(r: Root, opts: { version?: string; sdk?: string; rc?: boolean; rcData?: string; extra?: string[]; files?: StageFile[]; binaries?: Record<string, Buffer>; corrupt?: string; hub?: string; link?: string } = {}) {
  const st = join(r.dir, "data/tinkerglass/stage");
  rmSync(st, { recursive: true, force: true });
  const files: StageFile[] = opts.files ?? [
    { path: "bin/tgd", data: "tgd-binary", mode: "0755", label: "exec" },
    { path: "lib/loader.so", data: "loader", label: "lib" },
    { path: "core/display.so", data: "display", label: "lib" },
    { path: "mods/demo/demo.so", data: "demo " + (opts.version ?? "1"), label: "lib" },
    { path: "boot.rc", data: opts.rcData ?? "service tinkerglass_boot /x\n", label: "file" },
    { path: "menu", data: "", label: "file" },
  ];
  if (opts.hub !== undefined) files.push({ path: "core/bin/tinkerglass_hub", data: opts.hub, mode: "0755", label: "exec" });
  if (opts.link !== undefined) files.push({ path: "core/bin/tinkerglass_link", data: opts.link, mode: "0755", label: "exec" });
  for (const f of files) f.data = opts.binaries?.[f.path] ?? f.data;
  const lines = ["tinkerglass-index 1", `version ${opts.version ?? "0.1.0"}`];
  lines.push(`id ${sha(files.map((f) => f.path + sha(f.data)).join()).slice(0, 8)}`, `sdk ${opts.sdk ?? device.sdk}`);
  for (const f of files) {
    const p = join(st, "files", f.path);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, f.path === opts.corrupt ? f.data + "x" : f.data);
    lines.push(`file ${f.path} ${f.mode ?? "0644"} ${f.label ?? "file"} ${sha(f.data)} ${Buffer.byteLength(f.data)}`);
  }
  lines.push("preload lib/loader.so", "preload core/display.so", "preload mods/demo/demo.so");
  lines.push("mod core.display 0.1.0 core", "mod demo 1.0.0 hook", "dir display", "dir demo");
  if (opts.hub !== undefined) lines.push("mod core.hub 1.0.0 core", "dir hub");
  if (opts.link !== undefined) lines.push("mod core.link 1.0.0 core", "dir link");
  if (opts.rc !== false) lines.push("boot_rc boot.rc");
  lines.push(...(opts.extra ?? []));
  writeFileSync(join(st, "index"), lines.join("\n") + "\n");
  return "/data/tinkerglass/stage";
}

export function tgd(r: Root, ...args: string[]): { ok: boolean; [k: string]: unknown } {
  const p = spawnSync(TGD, args, { env: r.env, encoding: "utf8", timeout: 20000 });
  const line = p.stdout.trim().split("\n").filter(Boolean).pop() ?? "{}";
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`tgd ${args.join(" ")}: bad output ${JSON.stringify(p.stdout)} ${p.stderr}`);
  }
}

export const read = (r: Root, p: string) => (existsSync(join(r.dir, p)) ? readFileSync(join(r.dir, p), "utf8") : "");
export const ctl = (r: Root) => read(r, "props/ctl.log");
/** The install ID of the receipt, if it is current's. */
export const installId = (r: Root) => {
  const [, id, dir] = read(r, "data/tinkerglass/state/install_id").split(" ");
  return dir === readlinkSync(join(r.dir, "vendor/tinkerglass/current")) ? id : "";
};
export const vendorRo = (r: Root) => !existsSync(join(r.dir, "mounts/vendor.rw"));
export const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

export async function until(f: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return; await sleep(50); }
  throw new Error("timed out");
}

export function session(r: Root, mode: "boot" | "start"): ChildProcess {
  // A boot session switches USB in a detached child that waits ~5 s for a tg-usbd no host test
  // runs and would outlive the test; the USB mode is off unless a test turns it on.
  const usb = join(r.dir, "data/tinkerglass/state/usb_mode");
  if (mode === "boot" && existsSync(dirname(usb)) && !existsSync(usb)) writeFileSync(usb, "off\n");
  const c = spawn(TGD, [mode], { env: r.env, stdio: "ignore" });
  sessions.push(c);
  return c;
}

/** Kill the UI the root's last session started (its pid from ui.log); fails unless that pid is
 *  still this root's fake UI. */
export function killUi(r: Root, why: string) {
  const pid = Number([...read(r, "ui.log").matchAll(/^start pid=(\d+)/gm)].at(-1)?.[1]);
  assert.ok(pid > 0, "the UI started");
  const left = leftovers(r.dir);
  const argv = (() => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { return []; } })();
  assert.ok(left.some((p) => p.pid === pid) && argv.includes(join(r.dir, "system/bin/dji_glasses")), `${why}: pid ${pid} not among\n  ${describeLeftovers(left)}`);
  process.kill(pid, "SIGKILL");
}

export const exited = (c: ChildProcess) => new Promise<number | null>((res) => {
  if (c.exitCode !== null || c.signalCode !== null) res(c.exitCode); else c.once("exit", (code) => res(code));
});

export async function finishUninstall(remove: ChildProcess, met: boolean) {
  if (met) { await exited(remove); return; }
  if (remove.exitCode === null && remove.signalCode === null) remove.kill("SIGKILL");
  await until(() => remove.exitCode !== null || remove.signalCode !== null, 2000);
}

export async function withHealthy(r: Root, check: () => void) {
  const worker = session(r, "start");
  try {
    await until(() => read(r, "data/tinkerglass/run/session").includes("healthy=1"));
    check();
  } finally { tgd(r, "stop"); await exited(worker); }
}

export function installArmed(r: Root) {
  assert.equal(tgd(r, "commit", stage(r)).ok, true);
  assert.equal(tgd(r, "arm").ok, true);
}

export const CACHE = "cache/upgrade_test";
export const triggerFiles = (r: Root) => ({
  tag: read(r, `${CACHE}/upgrade_info`),
  block: read(r, `${CACHE}/UP_INFO_BLK_UP_TEST_SAVED_CMD`),
});
export const remounts = (r: Root) => read(r, "mounts/remount.log");
export const triggerPresent = (r: Root) => tgd(r, "status").boot_trigger === true;

export function memWord(r: Root, at: number): number {
  const fd = openSync(join(r.dir, "dev/mem"), "r");
  const b = Buffer.alloc(4);
  readSync(fd, b, 0, 4, at);
  closeSync(fd);
  return b.readUInt32LE();
}