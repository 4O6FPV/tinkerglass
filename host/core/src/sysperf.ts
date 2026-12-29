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
import { pushFile, shq, sleep, type Device, type ShellResult } from "./device.ts";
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
  if (name.includes("/") || name.includes("\0") || name.includes(".tar.gz")) {
    throw new Error(`invalid sys_perf hook name: ${name}`);
  }
  const bytes = enc.encode(name).length;
  if (bytes > cfg.max_filename_bytes) {
    throw new Error(`sys_perf hook name is ${bytes} bytes, over the ${cfg.max_filename_bytes}-byte limit`);
  }
  return name;
}

/** Every hook path to arm (all flight dirs and indices, as the monitor scans any active dir). */
export function sysPerfHookPaths(cfg: SysPerfConfig, command: string): string[] {
  const paths: string[] = [];
  for (const dir of cfg.hook_dirs) {
    for (const index of cfg.hook_indices) {
      paths.push(`${cfg.hook_dir}/${dir}/${sysPerfHookName(cfg, index, command)}`);
    }
  }
  return paths;
}

/** One shell line that checks the hook dirs and creates every hook file. No `exit`: Device.sh
 *  appends its RC marker after the command. */
export function sysPerfArmScript(cfg: SysPerfConfig, command: string): string {
  const dirs = cfg.hook_dirs.map((dir) => shq(`${cfg.hook_dir}/${dir}`));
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
 *  once its folder is gone (a purge removes the stop marker too), after 5 min idle or 30 min
 *  total. A lock stops duplicate hook launches from racing. It first leaves the monitor's CPU
 *  group (capped at 10 % of a core), or every command would crawl and a session started from here
 *  would keep the cap until the next restart. */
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
    'mkdir "$LOCK" 2>/dev/null || exit 0',
    '[ -f "$STOP" ] && { rmdir "$LOCK" 2>/dev/null; exit 0; }',
    `echo $$ > ${shq(cfg.cpu_tasks)}`,
    'rm -f "$IN" "$IN".*.tmp "$READY" "$B".out.*',
    'touch "$READY"',
    "idle=0",
    "total=0",
    'while [ -d "$LOCK" ] && [ ! -f "$STOP" ] && [ "$total" -lt 36000 ] && [ "$idle" -lt 6000 ]; do',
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
    // keep "$STOP" so a delayed duplicate hook cannot start a second loop after this one exits
    'rm -f "$SELF" "$B".in "$B".in.* "$B".out.* "$READY"',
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
async function bounded<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  void promise.catch(() => undefined);
  if (ms <= 0) throw new Error(message);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface LocalChannel {
  runRaw(cmd: string, timeoutMs?: number): Promise<ShellResult>;
  run: ServiceRunner;
  close(): Promise<void>;
}

function nextCommandNonce(seq: number): string {
  return `${seq}-${Math.floor(Math.random() * 0x100000000).toString(16)}`;
}

function removeFile(dev: Device, path: string): Promise<unknown> {
  return bounded(dev.sh(`rm -f ${shq(path)}`), 2000, "command cleanup timed out").catch(() => undefined);
}

function decodeCommandResult(raw: Uint8Array): ShellResult {
  const text = dec.decode(raw);
  const match = /\n?__TG_RC=(\d+)\r?\n$/.exec(text);
  if (!match) throw new Error("the dji_services shell returned no exit code");
  return {
    out: text.slice(0, match.index).replace(/\r?\n$/, ""),
    code: Number.parseInt(match[1], 10),
  };
}

function remainingUntil(deadline: number, message: string): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new Error(message);
  return ms;
}

async function sendCommand(
  dev: Device,
  tmpIn: string,
  inPath: string,
  nonce: string,
  cmd: string,
  deadline: number,
  timeoutMs: number,
): Promise<void> {
  const sendTimeout = `could not send the dji_services command within ${Math.round(timeoutMs / 1000)} s`;
  try {
    const data = enc.encode(`${nonce}\n${cmd}`);
    await bounded(pushFile(dev, tmpIn, data, 0o644), remainingUntil(deadline, sendTimeout), sendTimeout);
    const move = await bounded(
      dev.sh(`mv -f ${shq(tmpIn)} ${shq(inPath)}`),
      remainingUntil(deadline, sendTimeout),
      sendTimeout,
    );
    if (move.code !== 0) {
      throw new Error(`could not queue the dji_services command: ${move.out.trim().slice(-200) || `exit ${move.code}`}`);
    }
  } catch (error) {
    await removeFile(dev, tmpIn);
    throw error;
  }
}

async function waitForOutputFile(
  dev: Device,
  outPath: string,
  deadline: number,
  pollMs: number,
  timeoutMessage: string,
): Promise<void> {
  for (;;) {
    const ms = remainingUntil(deadline, timeoutMessage);
    const check = await bounded(dev.sh(`test -f ${shq(outPath)}`), Math.min(ms, 5000), timeoutMessage);
    if (check.code === 0) return;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

async function readReadyState(dev: Device, readyPath: string): Promise<ShellResult | null> {
  return bounded(dev.sh(`test -e ${shq(readyPath)}`), 1000, "cleanup timed out").catch(() => null);
}

async function waitUntilReadyFilesGone(dev: Device, readyPath: string, attempts: number): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const state = await readReadyState(dev, readyPath);
    if (!state || state.code !== 0) return;
    await sleep(50);
  }
}

function createFileChannel(dev: Device, base: string, pollMs: number): LocalChannel {
  const inPath = `${base}.in`;
  const outPrefix = `${base}.out.`;
  let seq = 0;
  let closed = false;
  let tail: Promise<unknown> = Promise.resolve();

  async function runRaw(cmd: string, timeoutMs = 60_000): Promise<ShellResult> {
    if (closed) throw new Error("the dji_services shell is closed");

    const deadline = Date.now() + timeoutMs;
    const nonce = nextCommandNonce(++seq);
    const outPath = `${outPrefix}${nonce}`;
    const tmpIn = `${base}.in.${nonce}.tmp`;

    await sendCommand(dev, tmpIn, inPath, nonce, cmd, deadline, timeoutMs);

    const waitTimeout = `the dji_services shell did not answer within ${Math.round(timeoutMs / 1000)} s`;
    await waitForOutputFile(dev, outPath, deadline, pollMs, waitTimeout);

    const raw = await bounded(dev.pull(outPath), Math.max(1000, deadline - Date.now()), waitTimeout);
    await removeFile(dev, outPath);
    return decodeCommandResult(raw);
  }

  const run: ServiceRunner = (cmd) => {
    const result = tail.then(async () => {
      const response = await runRaw(cmd);
      if (response.code !== 0) {
        const said = response.out.trim();
        throw new Error(`dji_services command failed (exit ${response.code})${said ? `: ${said.slice(-300)}` : ""}`);
      }
    });
    tail = result.catch(() => undefined);
    return result;
  };

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;

    await bounded(dev.sh(`touch ${shq(`${base}.stop`)}; rm -f ${shq(`${base}.sh`)}`), 2000, "cleanup timed out")
      .catch(() => undefined);
    await waitUntilReadyFilesGone(dev, `${base}.ready`, 40);
    const stillReady = await readReadyState(dev, `${base}.ready`);
    if (!stillReady || stillReady.code !== 0) await removeServiceFiles(dev, base);
  }

  return { runRaw, run, close };
}

export interface SysPerfOpenOpts {
  log?: (s: string) => void;
  /** how long the stock sys_perf_monitor may take to run the hooks (it is log-rotation paced) */
  timeoutMs?: number;
  /** ready-file poll interval while waiting for the hook */
  pollMs?: number;
}

async function requireRootAdb(dev: Device, remaining: () => number): Promise<void> {
  const root = await bounded(
    dev.sh("id"),
    Math.min(remaining(), 10_000),
    "could not check root ADB for the sys_perf service within the startup deadline",
  );
  if (root.code !== 0 || !/\buid=0\b/.test(root.out)) {
    throw new Error(`the sys_perf dji_services channel needs root ADB (got: ${root.out.trim().slice(0, 120) || `exit ${root.code}`})`);
  }
}

async function waitForReadyFile(
  dev: Device,
  readyPath: string,
  remaining: () => number,
  pollMs: number,
  timeoutMs: number,
): Promise<void> {
  const startTimeout = `the sys_perf monitor did not start the service within ${Math.round(timeoutMs / 1000)} s`;
  for (;;) {
    const left = remaining();
    if (left <= 0) throw new Error(startTimeout);
    const check = await bounded(dev.sh(`test -f ${shq(readyPath)}`), left, startTimeout);
    if (check.code === 0) return;

    const rest = remaining();
    if (rest <= 0) throw new Error(startTimeout);
    await sleep(Math.min(pollMs, rest));
  }
}

function removeServiceFiles(dev: Device, base: string): Promise<unknown> {
  // Keep the stop marker: a queued hook may start the script a moment later and must see it.
  return bounded(
    dev.sh(`rm -rf ${shq(base)}.in* ${shq(base)}.out.* ${shq(base)}.sh ${shq(base)}.ready ${shq(base)}.lock`),
    2000,
    "cleanup timed out",
  ).catch(() => undefined);
}

async function stopServiceLoop(dev: Device, base: string, scriptPath: string, stopPath: string, readyPath: string): Promise<void> {
  await bounded(dev.sh(`touch ${shq(stopPath)}; rm -f ${shq(scriptPath)}`), 2000, "cleanup timed out")
    .catch(() => undefined);
  await waitUntilReadyFilesGone(dev, readyPath, 20);
  const stillReady = await readReadyState(dev, readyPath);
  if (!stillReady || stillReady.code !== 0) await removeServiceFiles(dev, base);
}

/** Open a dji_services command channel over the goggles' root ADB and the stock sys_perf monitor. */
export async function openSysPerfService(dev: Device, fw: FirmwareInfo, opts: SysPerfOpenOpts = {}): Promise<ServiceChannel> {
  const cfg = fw.sysPerf;
  if (fw.serviceChannel !== "sys_perf" || !cfg) {
    throw new Error(`firmware ${fw.version ?? "unknown"} does not use the sys_perf dji_services channel`);
  }

  const log = opts.log ?? (() => undefined);
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const openDeadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(0, openDeadline - Date.now());

  await requireRootAdb(dev, remaining);

  const base = `${devPath("tmp")}/.t${channelId()}`;
  const scriptPath = `${base}.sh`;
  const readyPath = `${base}.ready`;
  const stopPath = `${base}.stop`;
  const hookCommand = `sh ${scriptPath} &`;
  // Build the hook names before writing anything, so an over-long path fails cleanly.
  sysPerfHookPaths(cfg, hookCommand);

  const cleanupHooks = () => bounded(dev.sh(sysPerfCleanupScript(cfg, hookCommand)), 10_000, "hook cleanup timed out");
  const stopScript = () => stopServiceLoop(dev, base, scriptPath, stopPath, readyPath);

  let channel: LocalChannel | null = null;
  let armAttempt: Promise<ShellResult> | null = null;
  let armSettled = false;
  let armTimedOut = false;

  log("starting the dji_services service through the stock sys_perf monitor…");
  try {
    const script = enc.encode(sysPerfServiceScript(cfg, base));
    await bounded(
      pushFile(dev, scriptPath, script, 0o644),
      Math.min(remaining(), 30_000),
      "could not write the sys_perf service script within the startup deadline",
    );

    const arm = dev.sh(sysPerfArmScript(cfg, hookCommand));
    armAttempt = arm;
    void arm.then(() => { armSettled = true; }, () => { armSettled = true; });
    let armResult: ShellResult;
    try {
      armResult = await bounded(
        arm,
        Math.min(remaining(), 30_000),
        "could not arm the sys_perf hooks within the startup deadline",
      );
    } catch (error) {
      if (!armSettled) armTimedOut = true;
      throw error;
    }
    if (armResult.code !== 0) {
      throw new Error(`could not arm the sys_perf hooks: ${armResult.out.trim().slice(-300) || `exit ${armResult.code}`}`);
    }

    await waitForReadyFile(dev, readyPath, remaining, opts.pollMs ?? 500, timeoutMs);

    channel = createFileChannel(dev, base, 80);
    // 15 s: dji_services runs the loop for us; under load its first answer can outlast a shorter
    // wait (seen live on an N3 under load, 2026-12-28: 5 s timed out, the loop was just slow)
    const probe = await channel.runRaw("id", 15_000);
    if (!/\buid=0\b/.test(probe.out)) {
      throw new Error(`the sys_perf service is not root (${probe.out.trim().slice(0, 120)})`);
    }
    const context = await channel.runRaw("cat /proc/self/attr/current", 15_000);
    if (!/dji_services/.test(context.out)) {
      throw new Error(`the sys_perf service is not in dji_services (${context.out.trim().slice(0, 120)})`);
    }

    const cleaned = await cleanupHooks();
    if (cleaned.code !== 0) {
      throw new Error(`could not remove the sys_perf hooks: ${cleaned.out.trim().slice(-200) || `exit ${cleaned.code}`}`);
    }

    const ready = channel;
    channel = null;
    return {
      run: ready.run,
      close: () => ready.close(),
    };
  } catch (error) {
    await cleanupHooks().catch(() => undefined);
    if (channel) await channel.close().catch(() => undefined);
    await stopScript();
    if (armTimedOut && armAttempt) {
      // bounded() only stopped waiting; a late arm can still create the hooks. Retire them when it settles.
      const retire = () => cleanupHooks().catch(() => undefined);
      void armAttempt.then(retire, retire);
    }
    throw error;
  }
}
