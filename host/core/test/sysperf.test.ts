// The N3 01.00.1000+ dji_services service over root ADB and the stock sys_perf monitor.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import {
  encodeSysPerfCommand, openSysPerfService, sysPerfArmScript, sysPerfCleanupScript,
  sysPerfHookName, sysPerfHookPaths, sysPerfServiceScript,
} from "../src/sysperf.ts";

const N3_1500 = firmwareInfo("01.00.1500", "zv300");
const N3_0900 = firmwareInfo("01.00.0900", "zv300");

test("N3 firmware selects the service channel and carries the sys_perf/DCS contract", () => {
  assert.equal(N3_0900.serviceChannel, "blackbox");
  assert.equal(N3_1500.serviceChannel, "sys_perf");
  assert.equal(firmwareInfo("01.00.1600", "zv902").serviceChannel, null);
  assert.equal(N3_1500.sysPerf?.hook_dir, "/blackbox/system/sys_perf");
  assert.equal(N3_1500.sysPerf?.max_filename_bytes, 85);
  assert.equal(N3_1500.dcs?.export_dir, "/data/export/exported");
  assert.equal(N3_1500.dcs?.adb_script, "/data/dji/tg-adb-dcs.sh");
});

test("sys_perf hook names encode /, fit the monitor limit, and the service uses files only", () => {
  const cfg = N3_1500.sysPerf!;
  const cmd = "sh /data/dji/tg-adb-dcs.sh";
  assert.equal(encodeSysPerfCommand(cmd), "x=${PATH:0:1};sh ${x}data${x}dji${x}tg-adb-dcs.sh");
  assert.throws(() => encodeSysPerfCommand("a\nb"), /control/);
  assert.throws(() => encodeSysPerfCommand(""), /empty/);
  const name = sysPerfHookName(cfg, "1", cmd);
  assert.equal(name, "ktop.log.1;x=${PATH:0:1};sh ${x}data${x}dji${x}tg-adb-dcs.sh #.9999");
  assert.ok(new TextEncoder().encode(name).length <= cfg.max_filename_bytes);

  const scriptPath = "/data/tinkerglass/tmp/.t12345678.sh";
  const serviceName = sysPerfHookName(cfg, "1", `sh ${scriptPath} &`);
  assert.ok(new TextEncoder().encode(serviceName).length <= cfg.max_filename_bytes);
  assert.match(serviceName, /x=\$\{PATH:0:1\};sh \$\{x\}data\$\{x\}tinkerglass\$\{x\}tmp\$\{x\}\.t12345678\.sh & #\.9999$/);

  const paths = sysPerfHookPaths(cfg, cmd);
  assert.equal(paths.length, 16);
  assert.ok(paths.every((p) => p.startsWith("/blackbox/system/sys_perf/")));
  assert.equal(new Set(paths).size, 16);
  assert.equal(paths[0], `/blackbox/system/sys_perf/0/${name}`);

  const arm = sysPerfArmScript(cfg, cmd);
  assert.match(arm, /for d in '\/blackbox\/system\/sys_perf\/0'/);
  assert.match(arm, /test -d "\$d"/);
  assert.match(arm, /touch '\/blackbox\/system\/sys_perf\/0\/ktop\.log\.1;/);
  assert.match(arm, /&& touch /);
  assert.doesNotMatch(arm, /\bexit\b/);
  const clean = sysPerfCleanupScript(cfg, cmd);
  assert.match(clean, /^rm -f '/);
  assert.equal(clean.split("'").length - 1 >= 32, true);

  const script = sysPerfServiceScript(cfg, "/data/tinkerglass/tmp/.t12345678");
  assert.match(script, /mkdir "\$LOCK" 2>\/dev\/null \|\| exit 0/);
  assert.match(script, /touch "\$READY"/);
  assert.match(script, /__TG_RC=/);
  assert.match(script, /rm -f "\$SELF"/);
  assert.match(script, /sleep 0\.05/);
  // out of the monitor's CPU group (10 % of one core) before anything else runs, tgd's session included
  assert.equal(cfg.cpu_tasks, "/dev/cpuctl/tasks");
  assert.ok(script.indexOf("echo $$ > '/dev/cpuctl/tasks'") > 0 && script.indexOf("echo $$ >") < script.indexOf('touch "$READY"'));

  assert.throws(() => sysPerfHookName({ ...cfg, max_filename_bytes: 10 }, "1", "true"), /over the 10-byte limit/);
});

type Opts = {
  root?: boolean;
  context?: string;
  failArm?: boolean;
  failArmReject?: boolean;
  failPush?: boolean;
  readyAfterPolls?: number | null;
  hangReady?: boolean;
  slowArmMs?: number;
  commandCode?: number;
  hangCleanup?: string;
};

/** A root-ADB device with an in-memory filesystem and a simulated sys_perf service loop. */
function fakeDevice(opts: Opts = {}) {
  const files = new Map<string, Uint8Array>();
  const commands: string[] = [];
  const pushes: string[] = [];
  const pulled: string[] = [];
  let armCalls = 0, cleanupCalls = 0, readyPolls = 0, hungCleanup = false;
  const unquote = (s: string) => s.startsWith("'") && s.endsWith("'") ? s.slice(1, -1).replaceAll("'\\''", "'") : s;
  const tokens = (cmd: string) => {
    const out: string[] = [];
    for (const m of cmd.matchAll(/'[^']*'|"[^"]*"|\S+/g)) out.push(unquote(m[0]));
    return out;
  };
  const drop = (path: string) => {
    if (path.endsWith(".*")) {
      const prefix = path.slice(0, -1);
      for (const k of [...files.keys()]) if (k.startsWith(prefix)) files.delete(k);
    } else files.delete(path);
  };
  const runServiceCommand = (cmd: string) => {
    if (cmd === "id") return { out: opts.root === false ? "uid=2000(u0_a2000) gid=2000\n" : "uid=0(root) gid=0(root)\n", code: 0 };
    if (cmd === "cat /proc/self/attr/current") return { out: `${opts.context ?? "u:r:dji_services:s0"}\n`, code: 0 };
    if (cmd === "fail") return { out: "boom\n", code: 3 };
    return { out: "", code: opts.commandCode ?? 0 };
  };
  const dev: Device & { commands: string[]; pushes: string[]; pulled: string[]; files: Map<string, Uint8Array>; get armCalls(): number; get cleanupCalls(): number; get cleanupHung(): boolean } = {
    label: "fake-root-adb",
    commands, pushes, pulled, files,
    get armCalls() { return armCalls; },
    get cleanupCalls() { return cleanupCalls; },
    get cleanupHung() { return hungCleanup; },
    async sh(cmd: string): Promise<ShellResult> {
      commands.push(cmd);
      if (cmd === "id") return { out: opts.root === false ? "uid=2000(u0_a2000) gid=2000\n" : "uid=0(root) gid=0(root)\n", code: 0 };
      if (cmd.startsWith("for d in ")) {
        armCalls++;
        if (opts.slowArmMs) await new Promise<void>((r) => setTimeout(r, opts.slowArmMs));
        if (opts.failArmReject) throw new Error("ADB dropped while arming");
        if (opts.failArm) return { out: "missing /blackbox/system/sys_perf\n", code: 1 };
        return { out: "", code: 0 };
      }
      if (cmd.startsWith("rm -f '/blackbox/system/sys_perf/")) { cleanupCalls++; return { out: "", code: 0 }; }
      const test = /^test -([fe]) ('[^']*')$/.exec(cmd);
      if (test) {
        const path = unquote(test[2]);
        if (opts.hangReady && test[1] === "f" && path.endsWith(".ready")) return new Promise<ShellResult>(() => {});
        if (path.endsWith(".ready")) {
          readyPolls++;
          if (opts.readyAfterPolls !== null && readyPolls >= (opts.readyAfterPolls ?? 1) && !files.has(path)) {
            const base = path.slice(0, -".ready".length);
            const scriptPaths = [...files.keys()].filter((k) => k.startsWith(`${base}.`) && k.endsWith(".sh"));
            if (scriptPaths.length) files.set(path, new Uint8Array());
          }
        }
        const exists = test[1] === "e" ? files.has(path) || [...files.keys()].some((k) => k.startsWith(path.slice(0, -1))) : files.has(path);
        return { out: "", code: exists ? 0 : 1 };
      }
      const mv = /^mv -f ('[^']*') ('[^']*')$/.exec(cmd);
      if (mv) {
        const from = unquote(mv[1]), to = unquote(mv[2]);
        const data = files.get(from);
        if (!data) return { out: "No such file", code: 1 };
        files.delete(from);
        files.set(to, data);
        if (to.endsWith(".in")) {
          const text = new TextDecoder().decode(data);
          const nl = text.indexOf("\n");
          const nonce = text.slice(0, nl), body = text.slice(nl + 1);
          const result = runServiceCommand(body);
          const outPath = `${to.slice(0, -".in".length)}.out.${nonce}`;
          const payload = `${result.out}${result.out.endsWith("\n") || !result.out ? "" : "\n"}\n__TG_RC=${result.code}\n`;
          files.set(outPath, new TextEncoder().encode(result.out ? `${result.out}${result.out.endsWith("\n") ? "" : "\n"}\n__TG_RC=${result.code}\n` : `\n__TG_RC=${result.code}\n`));
          void payload;
        }
        return { out: "", code: 0 };
      }
      if (cmd.startsWith("touch ")) {
        for (const part of cmd.split(";").map((x) => x.trim())) {
          if (part.startsWith("touch ")) {
            const path = unquote(part.slice(6).trim());
            files.set(path, new Uint8Array());
            if (path.endsWith(".stop")) {
              const base = path.slice(0, -".stop".length);
              for (const k of [...files.keys()]) if (k.startsWith(`${base}.`) && k.endsWith(".ready")) files.delete(k);
            }
          } else if (part.startsWith("rm -f ") || part.startsWith("rm -rf ")) {
            const arg = part.split(/\s+/).slice(2).join(" ");
            for (const tok of tokens(arg)) drop(tok);
          }
        }
        return { out: "", code: 0 };
      }
      if (cmd.startsWith("rm -f ") || cmd.startsWith("rm -rf ")) {
        if (cmd.startsWith("rm -f ") && opts.hangCleanup && cmd.includes(opts.hangCleanup) && !hungCleanup) {
          hungCleanup = true;
          return new Promise<ShellResult>(() => {});
        }
        for (const tok of tokens(cmd.split(/\s+/).slice(2).join(" "))) drop(tok);
        return { out: "", code: 0 };
      }
      return { out: "", code: 0 };
    },
    async push(path: string, data: Uint8Array) {
      if (opts.failPush) throw new Error("ADB push failed");
      pushes.push(path);
      files.set(path, data);
    },
    async pull(path: string) {
      pulled.push(path);
      const data = files.get(path);
      if (!data) throw new Error(`no such remote file: ${path}`);
      return data;
    },
  };
  return { dev, files };
}

test("openSysPerfService arms hooks, starts the file loop, probes dji_services, runs commands and cleans up", async () => {
  const { dev, files } = fakeDevice({ readyAfterPolls: 2 });
  const logs: string[] = [];
  const ch = await openSysPerfService(dev, N3_1500, { log: (s) => logs.push(s), pollMs: 1, timeoutMs: 500 });
  assert.ok(dev.commands.some((c) => c.startsWith("for d in ") && c.includes("touch ")));
  assert.ok(dev.commands.some((c) => c.startsWith("rm -f '/blackbox/system/sys_perf/")));
  assert.ok(dev.pushes.some((p) => /^\/data\/tinkerglass\/tmp\/\.t[0-9a-f]{8}\.sh$/.test(p)));
  assert.ok(logs.some((l) => l.includes("sys_perf")));
  const scriptPath = dev.pushes.find((p) => p.endsWith(".sh"))!;
  const base = scriptPath.slice(0, -3);
  assert.ok(new TextEncoder().encode(sysPerfHookName(N3_1500.sysPerf!, "1", `sh ${scriptPath} &`)).length <= N3_1500.sysPerf!.max_filename_bytes);
  assert.ok(files.has(`${base}.ready`), "service loop is ready after the handshake");
  assert.equal(files.has(`${base}.sh`), true, "script stays while the channel is open");
  const before = dev.commands.length;
  await ch.run("touch /vendor/tg_test");
  await ch.run("rm -f /vendor/tg_test");
  assert.ok(dev.commands.slice(before).some((c) => c.startsWith("mv -f '") && c.endsWith(`'${base}.in'`)));
  assert.ok(dev.pulled.some((p) => p.startsWith(`${base}.out.`)));
  await ch.close();
  assert.equal(files.has(`${base}.ready`), false, "close removes the ready file");
  assert.equal(files.has(`${base}.sh`), false, "close removes the script");
  assert.equal(files.has(`${base}.stop`), true, "close keeps the stop marker for delayed hook launches");
  assert.equal(dev.cleanupCalls >= 1, true);
});


test("openSysPerfService refuses non-root ADB, non-dji_services, failed arm and a missing ready signal", async () => {
  const nonRoot = fakeDevice({ root: false });
  await assert.rejects(openSysPerfService(nonRoot.dev, N3_1500, { timeoutMs: 20 }), /needs root ADB/);
  assert.equal(nonRoot.dev.armCalls, 0);

  const wrongContext = fakeDevice({ context: "u:r:su:s0" });
  await assert.rejects(openSysPerfService(wrongContext.dev, N3_1500, { pollMs: 1, timeoutMs: 100 }), /not in dji_services/);
  assert.equal(wrongContext.dev.cleanupCalls >= 1, true);
  assert.equal([...wrongContext.files.keys()].some((k) => k.endsWith(".ready")), false);

  const failArm = fakeDevice({ failArm: true });
  await assert.rejects(openSysPerfService(failArm.dev, N3_1500, { timeoutMs: 20 }), /could not arm/);
  assert.equal(failArm.dev.cleanupCalls >= 1, true);

  const rejectArm = fakeDevice({ failArmReject: true });
  await assert.rejects(openSysPerfService(rejectArm.dev, N3_1500, { timeoutMs: 20 }), /ADB dropped while arming/);
  assert.equal(rejectArm.dev.cleanupCalls >= 1, true, "cleanup runs even when the arm command rejects");

  const failPush = fakeDevice({ failPush: true });
  await assert.rejects(openSysPerfService(failPush.dev, N3_1500, { timeoutMs: 20 }), /ADB push failed/);
  assert.equal(failPush.dev.armCalls, 0);

  const noReady = fakeDevice({ readyAfterPolls: null });
  await assert.rejects(openSysPerfService(noReady.dev, N3_1500, { pollMs: 1, timeoutMs: 20 }), /did not start the service/);
  assert.equal(noReady.dev.cleanupCalls >= 1, true);
  assert.equal([...noReady.files.keys()].some((k) => k.endsWith(".ready")), false);
});

test("openSysPerfService bounds a pending ready check by the startup deadline and cleans up", async () => {
  const hang = fakeDevice({ hangReady: true });
  const t0 = Date.now();
  await assert.rejects(openSysPerfService(hang.dev, N3_1500, { pollMs: 1, timeoutMs: 30 }), /did not start the service/);
  assert.ok(Date.now() - t0 < 1000, "the pending request did not outlast the deadline");
  assert.equal(hang.dev.cleanupCalls >= 1, true);
  assert.equal([...hang.files.keys()].some((k) => k.endsWith(".ready")), false);
});

test("openSysPerfService reports a nonzero service command and lets later commands run", async () => {
  const { dev } = fakeDevice();
  const ch = await openSysPerfService(dev, N3_1500, { pollMs: 1, timeoutMs: 500 });
  try {
    await assert.rejects(ch.run("fail"), /dji_services command failed \(exit 3\): boom/);
    await ch.run("ok");
  } finally {
    await ch.close();
  }
});

test("openSysPerfService bounds a hung command cleanup so the queue advances", async () => {
  const opts: Opts = {};
  const { dev } = fakeDevice(opts);
  const ch = await openSysPerfService(dev, N3_1500, { pollMs: 1, timeoutMs: 500 });
  try {
    // Startups probes and cleans up too; hang only the first command's cleanup afterwards.
    opts.hangCleanup = ".out.";
    const t0 = Date.now();
    const first = ch.run("ok"), second = ch.run("ok");
    await Promise.all([first, second]);
    assert.equal(dev.cleanupHung, true, "cleanup stalled during the first command");
    assert.ok(Date.now() - t0 < 5000, "both queued commands settled after the cleanup timeout");
  } finally {
    await ch.close();
  }
});

test("openSysPerfService cleans hooks again when a timed-out arm settles later", async () => {
  const slow = fakeDevice({ slowArmMs: 50 });
  await assert.rejects(openSysPerfService(slow.dev, N3_1500, { pollMs: 1, timeoutMs: 20 }), /could not arm/);
  const first = slow.dev.cleanupCalls;
  assert.ok(first >= 1);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(slow.dev.cleanupCalls > first, "cleanup runs again after the delayed arm completes");
});

test("openSysPerfService refuses a firmware that does not use sys_perf", async () => {
  const { dev } = fakeDevice();
  await assert.rejects(openSysPerfService(dev, N3_0900, { timeoutMs: 20 }), /does not use the sys_perf/);
});

test("the service loop ends when a purge removes its folder with the stop marker", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "tg-sysperf-")), dir = join(root, "tmp"), base = join(dir, ".t1");
  mkdirSync(dir);
  const script = join(root, "loop.sh");
  writeFileSync(script, sysPerfServiceScript({ ...N3_1500.sysPerf!, cpu_tasks: join(root, "tasks") }, base));
  const loop = spawn("sh", [script], { stdio: "ignore" });
  const ended = new Promise<number | null>((done) => loop.on("exit", (code) => done(code)));
  try {
    for (let i = 0; i < 200 && !existsSync(`${base}.ready`); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(existsSync(`${base}.ready`), "the loop runs");
    rmSync(dir, { recursive: true });
    const timeout = new Promise<string>((r) => setTimeout(r, 5000, "still running").unref());
    assert.equal(await Promise.race([ended, timeout]), 0);
  } finally {
    loop.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});
