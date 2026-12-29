// The backend of the Goggles N3 (see backend.ts): the host's server cannot run tgd in the
// session's domain or write /vendor. The host writes the files itself, flat into /vendor through
// dji_services and the rest to /data/tinkerglass/current, and gives a start and the boot trigger to
// the tgd there (flatsession.ts). Everything else goes through the server. SELinux stays enforcing,
// or, where the firmware has policyLoad, a patched policy makes it permissive (permissive.ts).
import type { Backend, HostOpts } from "./backend.ts";
import { device, type FirmwareInfo } from "./contract.ts";
import { shq, shOk, type Device } from "./device.ts";
import { installFlat, readFlatSnapshot, rollbackFlat, sweepFlat, uninstallFlat } from "./flatinstall.ts";
import { domainTgd, endOldLauncher } from "./flatsession.ts";
import { bootTurnedOff, bootUnconfirmed, Conn, reloadSession, type BootMode, type SessionOpts, type SessionResult } from "./install.ts";
import { makeFlatPlan } from "./flat.ts";
import { ensurePermissive, readUnitPolicy, type UnitPolicy } from "./permissive.ts";
import { makePlan } from "./plan.ts";
import { assertNoOtherMods } from "./other-mods.ts";
import { waitHealthy } from "./session.ts";
import { isHealthy, suspect, type TgdStatus } from "./tgd.ts";
import type { ServiceRunner } from "./vendorpush.ts";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Runs `fn` with the service channel open. `before` runs first, once a channel can be had: the place
 *  for the switch to permissive, as under enforcing the service may not leave the monitor's CPU
 *  group (sysperf.ts). */
async function withService<T>(
  o: HostOpts,
  what: string,
  fn: (run: ServiceRunner) => Promise<T>,
  before?: () => Promise<void>,
): Promise<T> {
  if (!o.service) throw new Error(`${what} needs the goggles' dji_services channel over USB`);
  await before?.();
  const channel = await o.service();
  try {
    return await fn(channel.run);
  } finally {
    await channel.close();
  }
}

/** Throws when nothing is installed: there is no tgd the service channel could run. */
function needInstall(s: TgdStatus | null): void {
  if (!s) throw new Error("tinkerglass is not installed");
}

/** `c`'s connection as a Device: a root shell and files through the server. */
const dev = (c: Conn) => c.g.device();

async function stopRunning(c: Conn, log: (s: string) => void): Promise<void> {
  if (!(await c.status())?.session.running) return;
  log("stopping the running session…");
  await c.stop(log);
}

async function launch(c: Conn, fw: FirmwareInfo, run: ServiceRunner, o: SessionOpts, launched = () => {}): Promise<SessionResult> {
  o.log("starting the mods…");
  await c.live();
  await domainTgd(dev(c), fw.flat!, run, "start --detach");
  launched();
  const s = await waitHealthy(c.g, {
    log: o.log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running,
    reconnect: o.reconnect && (() => c.relink("health check")),
  });
  return { ok: isHealthy(s), status: s };
}

/** Milliseconds since boot (CLOCK_BOOTTIME) when the process whose /proc/<pid>/stat this is started:
 *  `su` may not read /proc/uptime on the N3 (01.00.0900), its own stat it may. Field 22, in ticks of
 *  USER_HZ, 100 on Linux; counted after the command's name, which may hold spaces. */
export function sinceBootMs(stat: string): number | null {
  const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  return ticks && /^\d+$/.test(ticks) ? Number(ticks) * 10 : null;
}

/** The goggles' time since boot and this computer's time at that moment, from the quickest of a few
 *  reads: a read is taken at the middle of its round trip, and one that waited before it ran (behind a
 *  transfer on the same link) is off by up to half that wait; the quickest is off by the least. */
export async function bootAnchor(d: Device, reads = 3): Promise<{ at: number; hostMs: number }> {
  let best: { at: number; hostMs: number; rtt: number } | null = null;
  for (let i = 0; i < reads; i++) {
    const before = Date.now(), at = sinceBootMs((await d.sh("cat /proc/self/stat")).out), after = Date.now();
    if (at === null) throw new Error("the goggles' time since boot could not be read");
    if (!best || after - before < best.rtt) best = { at, hostMs: (before + after) / 2, rtt: after - before };
  }
  return { at: best!.at, hostMs: best!.hostMs };
}

const PARTS = { usbMode: false, rollback: false } as const;

/** Turns start at power-on on or off. */
const arm = (c: Conn, fw: FirmwareInfo, run: ServiceRunner, on: boolean) => domainTgd(dev(c), fw.flat!, run, on ? "arm" : "disarm");

export const flatBackend = (fw: FirmwareInfo): Backend => {
  const start: Backend["start"] = async (g, o) => {
    const c = new Conn(g, o);
    const status = await c.status();
    needInstall(status);
    return withService(
      o,
      "starting the mods",
      async (run) => {
        await stopRunning(c, o.log);
        return launch(c, fw, run, o);
      },
      async () => {
        if (fw.policyLoad) await ensurePermissive(dev(c), o.log);
      },
    );
  };

  return {
    ownPaths: [`${fw.flat!.vendor_prefix}*`, device.paths.data_root],
    async installBytes(plan) {
      const bytes = { vendor: 0, data: 0 };
      for (const file of (await makeFlatPlan(plan, fw)).files) bytes[file.kind] += file.data.length;
      return bytes;
    },
    ...PARTS,
    start,
    reload: (g, o) => reloadSession(g, o, () => start(g, o)),

    async setBootMode(g, mode: BootMode, o) {
      if (mode === "on" && !fw.bootStart) throw new Error(`start at power-on is not possible on firmware ${fw.version ?? "unknown"}: ${fw.bootStartNote ?? "untested"}`);
      needInstall(await g.status());
      return withService(o, "changing start at power-on", (run) => arm(new Conn(g, { log: () => {}, ...o }), fw, run, mode === "on"));
    },

    // The server (`su`, enforcing) can't send DJI's message (measured on 01.00.0900: DJI's tool can't
    // create its lock in /tmp, and its library no bus client), so dji_services runs `tgd clock`. That
    // channel takes seconds: the time is stamped with the goggles' time since boot, which tgd's program
    // counts on.
    async setClock(g, time, o) {
      needInstall(await g.status());
      const c = new Conn(g, { log: () => {}, ...o });
      return withService(o, "setting the clock", async (run) => {
        // opening the channel can take long enough to lose the link
        const d = (await c.live()).device(), { at, hostMs } = await bootAnchor(d), now = Date.now(), t = time();
        return domainTgd(d, fw.flat!, run, `clock ${Math.round(t.utcMs - (now - hostMs))} ${t.zoneMin} ${at}`);
      });
    },

    async install(g, bundle, sel, opts) {
      const { log } = opts, selection = { mods: sel.mods, bootStart: false }, c = new Conn(g, opts);
      opts.step?.("check");
      const plan = await makePlan(bundle, selection, fw.version, fw.platform);
      await opts.preflight?.();
      await assertNoOtherMods(dev(c));
      const before = await c.status();
      let policy: UnitPolicy | undefined;
      const preparePolicy = async (): Promise<void> => {
        if (!fw.policyLoad) return;
        try {
          policy = await readUnitPolicy(dev(c));
        } catch (error) {
          log(`warning: no permissive policy for these goggles: ${message(error)}`);
          return;
        }
        await ensurePermissive(dev(c), log, policy);
      };
      return withService(opts, "installing", async (run) => {
        opts.step?.("prepare");
        const previous = await readFlatSnapshot(dev(c), fw, log);
        let written = false, wasArmed = false;
        const failed = async (error: string, more: object = {}) => ({ ok: false, plan, status: await c.status().catch(() => null), rolledBack: false, error, ...more });
        try {
          wasArmed = await endOldLauncher(dev(c), log);
          await stopRunning(c, log);
          opts.step?.("upload");
          log("installing flat into /vendor and /data (do not switch the goggles off until this step ends)…");
          await installFlat(dev(c), bundle, selection, fw, run, { log, progress: opts.progress, policy: policy?.patched });
          written = true;
          opts.written?.();
          await c.g.link.journal(`install ${plan.dir} (${plan.mods.map((m) => m.manifest.id).join(",")}) by ${opts.client ?? "host"}`);
          opts.step?.("start");
          const r = await launch(c, fw, run, opts, () => opts.step?.("health"));
          if (!r.ok) throw new Error(r.status?.last_crash ?? "it did not become healthy");
        } catch (e) {
          const who = written ? suspect(await c.status().catch(() => null)) : undefined;
          const why = `the new version ${written ? "did not start" : "could not be written"}${who ? ` (suspect: ${who})` : ""}: ${message(e)}`;
          log(why);
          if (!previous) {
            await stopRunning(c, log).catch(() => {});
            return failed(why, { suspect: who });
          }
          let rolledBack = false, rollbackError: string | undefined;
          try {
            log("returning to the previous version…");
            await stopRunning(c, log);
            await rollbackFlat(dev(c), fw, previous, run, log);
            rolledBack = true;
            if (!(await launch(c, fw, run, opts)).ok) throw new Error("not healthy");
          } catch (f) { log(rollbackError = `${rolledBack ? "the previous version is back, but did not start" : "returning to the previous version failed"}: ${message(f)}`); }
          return failed(rollbackError ? `${why}; ${rollbackError}` : why, { suspect: who, rolledBack, rollbackError });
        }
        opts.step?.("finish");
        // the new version runs: nothing from here on undoes the install
        await sweepFlat(dev(c), fw, run, log).catch((e: unknown) => log(`warning: files of an earlier version stay in /vendor: ${message(e)}`));
        const now = await c.status().catch(() => null);
        if (!now) {
          const error = `${plan.dir} started healthy, but start at power-on could not be read: it stays as it is`;
          log(error);
          return { ok: false, plan, status: now, rolledBack: false, error };
        }
        let boot = (sel.bootStart || wasArmed) && fw.bootStart && !bootTurnedOff(before, now, opts);
        if (boot) await arm(c, fw, run, true).catch((e: unknown) => { boot = false; log(`warning: start at power-on stays off: ${message(e)}`); });
        if (!boot) await arm(c, fw, run, false).catch((e: unknown) => log(`warning: could not turn start at power-on off: ${message(e)}`));
        const st = await c.status().catch(() => null), unconfirmed = bootUnconfirmed(st, boot);
        if (unconfirmed) {
          const error = `${plan.dir} started healthy, but ${unconfirmed}`;
          log(error);
          return { ok: false, plan, status: st, rolledBack: false, error };
        }
        log(boot ? "start at power-on is on" : "start at power-on is off");
        log(`${plan.dir} is running and healthy`);
        return { ok: true, plan, status: st, rolledBack: false };
      }, preparePolicy);
    },

    async uninstall(g, purge, o) {
      const { log } = o;
      const c = new Conn(g, o);
      // Close the service channel before purging: its stop marker and loop live under data_root.
      const status = await withService(o, "uninstalling", async (run) => {
        const purgeText = purge ? "removing tinkerglass, its settings and data" : "removing tinkerglass (settings and data are kept)";
        log(`${purgeText}: this writes /vendor, do not switch the goggles off until it ends…`);
        await endOldLauncher(dev(c), log);
        await stopRunning(c, log);
        const result = await uninstallFlat(dev(c), fw, run, { log });
        log(`removed ${result.removed.length} flat file(s); the stock UI is running`);
        return c.status().catch(() => null);
      });
      if (purge) await shOk(dev(c), `rm -rf ${shq(device.paths.data_root)}`);
      return { left: null, status };
    },
  };
};
