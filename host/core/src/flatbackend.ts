// The backend of the Goggles N3 (see backend.ts): SELinux stays enforcing there, so the hosts write
// the files themselves, flat into /vendor through dji_services and the rest to
// /data/tinkerglass/current. tgd, built for that layout, runs the sessions as on the Goggles 3.
import type { Backend, BootOpts, HostOpts } from "./backend.ts";
import { device } from "./contract.ts";
import { shq, shOk, type Device } from "./device.ts";
import { installFlat, readFlatSnapshot, rollbackFlat, stopSession, sweepFlat, uninstallFlat } from "./flatinstall.ts";
import { domainTgd, flatLayout, oldBuildStatus } from "./flatsession.ts";
import { getConfig, reloadSession, setBootMode, setBootStart, setConfig, setSafeMode, type DomainTgd, type SessionOpts, type SessionResult } from "./install.ts";
import { readInstalledModsFrom } from "./mod/installed.ts";
import { makePlan, type Plan } from "./plan.ts";
import { requireInstallable } from "./selinux.ts";
import { waitHealthy } from "./session.ts";
import { isHealthy, journal, log, status, suspect, tgd, type TgdStatus } from "./tgd.ts";
import type { ServiceRunner } from "./vendorpush.ts";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const flatDir = (plan: Plan) => `v${plan.version}-${plan.id}`;

/** Runs `fn` with the service channel open. */
async function withService<T>(o: HostOpts, what: string, fn: (run: ServiceRunner) => Promise<T>): Promise<T> {
  if (!o.service) throw new Error(`${what} needs the goggles' dji_services channel over USB`);
  const channel = await o.service();
  try { return await fn(channel.run); } finally { await channel.close(); }
}

const domain = (dev: Device, run: ServiceRunner): DomainTgd => async (args) => {
  const r = await domainTgd(dev, run, args);
  if (!r.ok) throw new Error(r.error);
  return r;
};

/** tgd's copy outlives an install that was cut off: without an index nothing is installed. */
const installedStatus = async (dev: Device): Promise<TgdStatus | null> => {
  const s = await status(dev);
  if (!s) return oldBuildStatus(dev);
  return s.installed || s.index_error ? s : null;
};

/** Throws while the kill switch is on, before anything that runs is stopped: nothing would start again. */
async function refuseKilled(dev: Device): Promise<void> {
  if ((await status(dev))?.disabled) throw new Error("the kill switch is on (start at power-on is set to never): turn it off first");
}

async function startSession(dev: Device, run: ServiceRunner, o: Pick<SessionOpts, "log" | "healthTimeoutMs" | "session" | "running">, launched = () => {}): Promise<SessionResult> {
  o.log("starting the mods…");
  await domain(dev, run)("start --detach");
  launched();
  const s = await waitHealthy(dev, { log: o.log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running });
  return { ok: isHealthy(s), status: s };
}

const start: Backend["start"] = async (dev, o) => {
  requireInstallable(dev);
  await refuseKilled(dev);
  return withService(o, "starting the mods", async (run) => {
    await stopSession(dev, o.log);
    return startSession(dev, run, o);
  });
};

const bootCommand = <T>(dev: Device, o: BootOpts, fn: (tgd: DomainTgd) => Promise<T>) =>
  withService(o, "changing start at power-on", (run) => fn(domain(dev, run)));

export const flatBackend: Backend = {
  status: installedStatus,
  installedMods: (dev) => readInstalledModsFrom(() => installedStatus(dev),
    (path, limit) => shOk(dev, `head -c ${limit + 1} ${shq(path)}`), flatLayout(dev.firmware)),
  log,

  async install(dev, bundle, sel, opts) {
    const { log, firmware: fw } = opts, selection = { mods: sel.mods, bootStart: false };
    opts.step?.("check");
    const plan = await makePlan(bundle, selection, fw.version, fw.platform);
    if (opts.target === "ram") throw new Error("a RAM install is not supported on this firmware: it installs flat into /vendor");
    requireInstallable(dev);
    await opts.preflight?.();
    await refuseKilled(dev);   // the start after the install would be refused
    return withService(opts, "installing", async (run) => {
      opts.step?.("prepare");
      const previous = await readFlatSnapshot(dev, fw, log);
      let written = false, started: TgdStatus | null = null;
      try {
        opts.step?.("upload");
        log("installing flat into /vendor and /data (enforcing backend)…");
        await installFlat(dev, bundle, selection, fw, run, { log, progress: opts.progress });
        written = true;
        opts.step?.("commit");
        await journal(dev, `install ${flatDir(plan)} (${plan.mods.map((m) => m.manifest.id).join(",")}) by ${opts.client ?? "host"}`);
        opts.step?.("start");
        started = (await startSession(dev, run, opts, () => opts.step?.("health"))).status;
        if (!isHealthy(started)) throw new Error(started?.last_crash ?? "it did not become healthy");
      } catch (e) {
        const who = written ? suspect(await flatBackend.status(dev).catch(() => null)) : null;
        const why = `the new version ${written ? "did not start" : "could not be written"}${who && who !== "unknown" ? ` (suspect: ${who})` : ""}: ${message(e)}`;
        log(why);
        if (!previous) {
          await stopSession(dev, log).catch(() => {});
          return { ok: false, plan, status: await flatBackend.status(dev).catch(() => null), rolledBack: false, error: why, ...(written ? { suspect: who } : {}) };
        }
        let rolledBack = false, rollbackError: string | undefined;
        try {
          log("returning to the previous version…");
          await rollbackFlat(dev, fw, previous, run, log);
          rolledBack = true;
          if (!(await startSession(dev, run, opts)).ok) throw new Error("not healthy");
        } catch (f) { log(rollbackError = `${rolledBack ? "the previous version is back, but did not start" : "returning to the previous version failed"}: ${message(f)}`); }
        return { ok: false, plan, status: await flatBackend.status(dev).catch(() => null), rolledBack, rollbackError,
          error: rollbackError ? `${why}; ${rollbackError}` : why, ...(written ? { suspect: who } : {}) };
      }
      opts.step?.("finish");
      // the new version runs: nothing from here on undoes the install
      await sweepFlat(dev, fw, run, log).catch((e: unknown) => log(`warning: files of an earlier version stay in /vendor: ${message(e)}`));
      let boot = sel.bootStart && fw.bootStart && (opts.bootStartWanted?.() ?? true);
      if (boot) await domain(dev, run)("arm").catch((e: unknown) => { boot = false; log(`warning: start at power-on stays off: ${message(e)}`); });
      if (!boot) await domain(dev, run)("disarm");
      log(boot ? "start at power-on is on" : "start at power-on is off");
      log(`${flatDir(plan)} is running and healthy`);
      return { ok: true, plan, status: await flatBackend.status(dev), rolledBack: false };
    });
  },

  async uninstall(dev, purge, opts) {
    const { log } = opts, fw = dev.firmware!;
    requireInstallable(dev);
    return withService(opts, "uninstalling", async (run) => {
      log(purge ? "removing tinkerglass, its settings and data…" : "removing tinkerglass (settings and data are kept)…");
      const r = await uninstallFlat(dev, fw, run, { log });
      if (purge) await shOk(dev, `rm -rf ${shq(device.paths.data_root)}`);
      log(`removed ${r.removed.length} flat file(s); the stock UI is running`);
      return { left: null };
    });
  },

  start,
  reload: (dev, o) => reloadSession(dev, o, () => start(dev, o)),
  stop: (dev) => tgd(dev, "stop"),
  async setBootStart(dev, on, o) {
    const fw = dev.firmware;
    if (on && !fw?.bootStart) throw new Error(`start at power-on is not possible on firmware ${fw?.version ?? "unknown"}: ${fw?.bootStartNote ?? "untested"}`);
    return bootCommand(dev, o, (tgd) => setBootStart(dev, on, tgd));
  },
  getConfig, setConfig,

  killSwitch: {
    set: (dev, on, o) => on ? setSafeMode(dev, true) : bootCommand(dev, o, (tgd) => setSafeMode(dev, false, tgd)),
    setBootMode: (dev, mode, o) => mode === "never" ? setBootMode(dev, mode) : bootCommand(dev, o, (tgd) => setBootMode(dev, mode, tgd)),
  },
  power: (dev, action) => tgd(dev, `power ${action}`),
};
