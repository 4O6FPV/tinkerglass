// dji_services command channel on Goggles N3 firmware 01.00.1000+ where dji_blackbox 19/31 is
// whitelisted. With root ADB, su may write filenames under /blackbox/system/sys_perf; the stock
// sys_perf_monitor runs them as dji_services. A short hook command starts a file-driven service
// loop script there; the host talks to it through files in /data/tinkerglass/tmp over root ADB.
// The hook filenames are removed once the loop reports ready; commands then run as dji_services,
// which may write /vendor and /cache (su may not). No network listener is opened.
// Adapted from OpenDJI's sys_perf_transport.py (MIT, Copyright (c) 2026 LAP87; see
// THIRD-PARTY-NOTICES).
import type { ServiceChannel } from "./backend.ts";
import { devPath, type FirmwareInfo, type SysPerfConfig } from "./contract.ts";
import { pushFile, shq, sleep, type Device } from "./device.ts";
import type { ServiceRunner } from "./vendorpush.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Encode a shell command for a sys_perf hook filename: "/" cannot be in a filename. */
export function encodeSysPerfCommand(command: string): string {
  if (!command) throw new Error("sys_perf command must not be empty");
  if (/[\0\n\r\t]/.test(command)) throw new Error("sys_perf command contains control characters");
  return `x=\${PATH:0:1};${command.replaceAll("/", "${x}")}`;
}

/** The sys_perf_monitor hook filename for one index; it must fit the monitor's 255-byte tar command. */
export function sysPerfHookName(cfg: SysPerfConfig, index: string, command: string): string {
  const name = `${cfg.hook_prefix}${index};${encodeSysPerfCommand(command)}${cfg.hook_suffix}`;
  if (name.includes("/") || name.includes("\0") || name.includes(".tar.gz"))
    throw new Error(`invalid sys_perf hook name: ${name}`);
  const bytes = enc.encode(name).length;
  if (bytes > cfg.max_filename_bytes)
    throw new Error(`sys_perf hook name is ${bytes} bytes, over the ${cfg.max_filename_bytes}-byte limit`);
  return name;
}

/** Every hook path to arm (all flight dirs and indices, as the monitor scans any active dir). */
export function sysPerfHookPaths(cfg: SysPerfConfig, command: string): string[] {
  const paths: string[] = [];
  for (const dir of cfg.hook_dirs)
    for (const index of cfg.hook_indices) paths.push(`${cfg.hook_dir}/${dir}/${sysPerfHookName(cfg, index, command)}`);
  return paths;
}

/** One shell line that checks the hook dirs and creates every hook file. No `exit`: Device.sh
 *  appends its RC marker after the command. */
export function sysPerfArmScript(cfg: SysPerfConfig, command: string): string {
  const dirs = cfg.hook_dirs.map((d) => shq(`${cfg.hook_dir}/${d}`));
  const paths = sysPerfHookPaths(cfg, command).map(shq);
  return `for d in ${dirs.join(" ")}; do test -d "$d" || { echo "missing $d" >&2; false; }; done && touch ${paths.join(" ")}`;
}

/** One shell line removing exactly this command's hook files. */
export function sysPerfCleanupScript(cfg: SysPerfConfig, command: string): string {
  return `rm -f ${sysPerfHookPaths(cfg, command).map(shq).join(" ")}`;
}

/** The device-side loop started by the hook. It polls `base.in` (first line: a per-command
 *  nonce, rest: the shell command), writes `base.out.<nonce>` atomically with a final
 *  `__TG_RC=<code>` line, reports `base.ready` from the hook's domain, and exits on `base.stop`,
 *  after 5 min idle or 30 min total. A lock stops duplicate hook launches from racing. It first
 *  leaves the monitor's CPU group (capped at 10 % of a core), or every command would crawl and a
 *  session started from here would keep the cap until the next restart. */
export function sysPerfServiceScript(cfg: SysPerfConfig, base: string): string {
  return [
    "#!/system/bin/sh",
    "exec >/dev/null 2>&1",
    `SELF=${shq(base + ".sh")}`,
    `B=${shq(base)}`,
    'IN="$B.in"',
    'READY="$B.ready"',
    'STOP="$B.stop"',
    'LOCK="$B.lock"',
    "mkdir \"$LOCK\" 2>/dev/null || exit 0",
    '[ -f "$STOP" ] && { rmdir "$LOCK" 2>/dev/null; exit 0; }',
    `echo $$ > ${shq(cfg.cpu_tasks)}`,
    'rm -f "$IN" "$IN".*.tmp "$READY" "$B".out.*',
    'touch "$READY"',
    "idle=0",
    "total=0",
    'while [ ! -f "$STOP" ] && [ "$total" -lt 36000 ] && [ "$idle" -lt 6000 ]; do',
    '  if [ -f "$IN" ]; then',
    '    W="$IN.work"',
    '    if mv -f "$IN" "$W" 2>/dev/null; then',
    '      nonce=$(head -n 1 "$W")',
    '      cmd=$(tail -n +2 "$W")',
    '      rm -f "$W"',
    '      out="$B.out.$nonce"',
    '      { eval "$cmd" </dev/null; rc=$?; printf \'\\n__TG_RC=%s\\n\' "$rc"; } > "$out.tmp" 2>&1',
    '      mv -f "$out.tmp" "$out"',
    "      idle=0",
    "    fi",
    "  else",
    "    sleep 0.05",
    "    idle=$((idle + 1))",
    "  fi",
    "  total=$((total + 1))",
    "done",
    'rm -f "$SELF" "$B".in "$B".in.* "$B".out.* "$READY" "$STOP"',
    'rmdir "$LOCK" 2>/dev/null',
    "exit 0",
  ].join("\n") + "\n";
}

function channelId(): string {
  const a = Date.now().toString(16).padStart(12, "0").slice(-4);
  const b = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0").slice(0, 4);
  return `${a}${b}`;
}

/** Bound a promise (including a pending ADB write/read) by a deadline. A late rejection is
 *  swallowed; per-command output paths are unique, so an abandoned operation cannot corrupt a
 *  later one. */
async function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  if (ms <= 0) { void p.catch(() => undefined); throw new Error(what); }
  let timer: ReturnType<typeof setTimeout> | undefined;
  void p.catch(() => undefined);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(what)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface LocalChannel {
  runRaw(cmd: string, timeoutMs?: number): Promise<{ out: string; code: number }>;
  run: ServiceRunner;
  close(): Promise<void>;
}

function createFileChannel(dev: Device, base: string, pollMs: number): LocalChannel {
  const inPath = `${base}.in`, outPrefix = `${base}.out.`;
  let seq = 0, closed = false, tail: Promise<unknown> = Promise.resolve();

  async function runRaw(cmd: string, timeoutMs = 60_000): Promise<{ out: string; code: number }> {
    if (closed) throw new Error("the dji_services shell is closed");
    const deadline = Date.now() + timeoutMs;
    const nonce = `${++seq}-${Math.floor(Math.random() * 0x100000000).toString(16)}`;
    const outPath = `${outPrefix}${nonce}`;
    const tmpIn = `${base}.in.${nonce}.tmp`;
    const left = (what: string) => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new Error(what);
      return ms;
    };
    const cleanup = (path: string) => bounded(dev.sh(`rm -f ${shq(path)}`), 2000, "command cleanup timed out").catch(() => undefined);
    const sendTimeout = `could not send the dji_services command within ${Math.round(timeoutMs / 1000)} s`;
    try {
      await bounded(pushFile(dev, tmpIn, enc.encode(`${nonce}\n${cmd}`), 0o644), left(sendTimeout), sendTimeout);
      const mv = await bounded(dev.sh(`mv -f ${shq(tmpIn)} ${shq(inPath)}`), left(sendTimeout), sendTimeout);
      if (mv.code !== 0) throw new Error(`could not queue the dji_services command: ${mv.out.trim().slice(-200) || `exit ${mv.code}`}`);
    } catch (e) {
      await cleanup(tmpIn);
      throw e;
    }

    const waitTimeout = `the dji_services shell did not answer within ${Math.round(timeoutMs / 1000)} s`;
    for (;;) {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new Error(waitTimeout);
      const chk = await bounded(dev.sh(`test -f ${shq(outPath)}`), Math.min(ms, 5000), waitTimeout);
      if (chk.code === 0) break;
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }

    const raw = await bounded(dev.pull(outPath), Math.max(1000, deadline - Date.now()), waitTimeout);
    await cleanup(outPath);
    const text = dec.decode(raw);
    const m = /\n?__TG_RC=(\d+)\r?\n$/.exec(text);
    if (!m) throw new Error("the dji_services shell returned no exit code");
    return { out: text.slice(0, m.index).replace(/\r?\n$/, ""), code: Number.parseInt(m[1], 10) };
  }

  const run: ServiceRunner = (cmd) => {
    const p = tail.then(async () => {
      const r = await runRaw(cmd);
      if (r.code !== 0) {
        const said = r.out.trim();
        throw new Error(`dji_services command failed (exit ${r.code})${said ? `: ${said.slice(-300)}` : ""}`);
      }
    });
    tail = p.catch(() => undefined);
    return p;
  };

  return {
    runRaw,
    run,
    async close() {
      if (closed) return;
      closed = true;
      await bounded(dev.sh(`touch ${shq(`${base}.stop`)}; rm -f ${shq(`${base}.sh`)}`), 2000, "cleanup timed out").catch(() => undefined);
      for (let i = 0; i < 40; i++) {
        const r = await bounded(dev.sh(`test -e ${shq(`${base}.ready`)}`), 1000, "cleanup timed out").catch(() => null);
        if (!r || r.code !== 0) break;
        await sleep(50);
      }
      const gone = await bounded(dev.sh(`test -e ${shq(`${base}.ready`)}`), 1000, "cleanup timed out").catch(() => null);
      if (!gone || gone.code !== 0) await bounded(dev.sh(`rm -rf ${shq(base)}.*`), 2000, "cleanup timed out").catch(() => undefined);
    },
  };
}

export interface SysPerfOpenOpts {
  log?: (s: string) => void;
  /** how long the stock sys_perf_monitor may take to run the hooks (it is log-rotation paced) */
  timeoutMs?: number;
  /** ready-file poll interval while waiting for the hook */
  pollMs?: number;
}

/** Open a dji_services command channel over the goggles' root ADB and the stock sys_perf monitor. */
export async function openSysPerfService(dev: Device, fw: FirmwareInfo, opts: SysPerfOpenOpts = {}): Promise<ServiceChannel> {
  const cfg = fw.sysPerf;
  if (fw.serviceChannel !== "sys_perf" || !cfg)
    throw new Error(`firmware ${fw.version ?? "unknown"} does not use the sys_perf dji_services channel`);
  const log = opts.log ?? (() => {});
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const openDeadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(0, openDeadline - Date.now());

  const root = await bounded(dev.sh("id"), Math.min(remaining(), 10_000), "could not check root ADB for the sys_perf service within the startup deadline");
  if (root.code !== 0 || !/\buid=0\b/.test(root.out))
    throw new Error(`the sys_perf dji_services channel needs root ADB (got: ${root.out.trim().slice(0, 120) || `exit ${root.code}`})`);

  const base = `${devPath("tmp")}/.t${channelId()}`;
  const scriptPath = `${base}.sh`, readyPath = `${base}.ready`, stopPath = `${base}.stop`;
  const hookCommand = `sh ${scriptPath} &`;
  // Build the hook names before writing anything, so an over-long path fails cleanly.
  sysPerfHookPaths(cfg, hookCommand);

  const stopScript = async () => {
    await bounded(dev.sh(`touch ${shq(stopPath)}; rm -f ${shq(scriptPath)}`), 2000, "cleanup timed out").catch(() => undefined);
    for (let i = 0; i < 20; i++) {
      const r = await bounded(dev.sh(`test -e ${shq(readyPath)}`), 1000, "cleanup timed out").catch(() => null);
      if (!r || r.code !== 0) break;
      await sleep(50);
    }
    const still = await bounded(dev.sh(`test -e ${shq(readyPath)}`), 1000, "cleanup timed out").catch(() => null);
    if (!still || still.code !== 0) {
      // Keep the stop marker: a queued hook may start the script a moment later and must see it.
      await bounded(dev.sh(`rm -rf ${shq(base)}.in* ${shq(base)}.out.* ${shq(base)}.sh ${shq(base)}.ready ${shq(base)}.lock`), 2000, "cleanup timed out").catch(() => undefined);
    }
  };

  let channel: LocalChannel | null = null;
  let armAttempt: Promise<{ out: string; code: number }> | null = null;
  let armTimedOut = false;
  const cleanupHooks = () => bounded(dev.sh(sysPerfCleanupScript(cfg, hookCommand)), 10_000, "hook cleanup timed out");
  log("starting the dji_services service through the stock sys_perf monitor…");
  try {
    await bounded(pushFile(dev, scriptPath, enc.encode(sysPerfServiceScript(cfg, base)), 0o644), Math.min(remaining(), 30_000),
      "could not write the sys_perf service script within the startup deadline");
    armAttempt = dev.sh(sysPerfArmScript(cfg, hookCommand));
    let armSettled = false;
    armAttempt.then(() => { armSettled = true; }, () => { armSettled = true; });
    let arm: { out: string; code: number };
    try {
      arm = await bounded(armAttempt, Math.min(remaining(), 30_000), "could not arm the sys_perf hooks within the startup deadline");
    } catch (e) {
      if (!armSettled) armTimedOut = true;
      throw e;
    }
    if (arm.code !== 0) throw new Error(`could not arm the sys_perf hooks: ${arm.out.trim().slice(-300) || `exit ${arm.code}`}`);

    const startTimeout = `the sys_perf monitor did not start the service within ${Math.round(timeoutMs / 1000)} s`;
    for (;;) {
      const left = remaining();
      if (left <= 0) throw new Error(startTimeout);
      const r = await bounded(dev.sh(`test -f ${shq(readyPath)}`), left, startTimeout);
      if (r.code === 0) break;
      const rest = remaining();
      if (rest <= 0) throw new Error(startTimeout);
      await sleep(Math.min(opts.pollMs ?? 500, rest));
    }
    channel = createFileChannel(dev, base, 80);
    // 15 s: dji_services runs the loop for us; under load its first answer can outlast a shorter
    // wait (seen live on an N3 under load, 2026-12-28: 5 s timed out, the loop was just slow)
    const probe = await channel.runRaw("id", 15_000);
    if (!/\buid=0\b/.test(probe.out)) throw new Error(`the sys_perf service is not root (${probe.out.trim().slice(0, 120)})`);
    const context = await channel.runRaw("cat /proc/self/attr/current", 15_000);
    if (!/dji_services/.test(context.out)) throw new Error(`the sys_perf service is not in dji_services (${context.out.trim().slice(0, 120)})`);
    const clean = await cleanupHooks();
    if (clean.code !== 0) throw new Error(`could not remove the sys_perf hooks: ${clean.out.trim().slice(-200) || `exit ${clean.code}`}`);
    const ready = channel;
    channel = null;
    return {
      run: ready.run,
      close: async () => { await ready.close(); },
    };
  } catch (e) {
    await cleanupHooks().catch(() => undefined);
    if (channel) await channel.close().catch(() => undefined);
    await stopScript();
    if (armTimedOut && armAttempt) {
      // bounded() only stopped waiting; a late arm can still create the hooks. Retire them when it settles.
      void armAttempt.then(() => cleanupHooks().catch(() => undefined), () => cleanupHooks().catch(() => undefined));
    }
    throw e;
  }
}
