// Install, update (= reinstall), uninstall, and the session's start, stop and boot start. The same code runs in the web app and in `tg`, over either transport of
// the control protocol (goggles.ts): every change is a request core.link answers by running tgd
// (link.ts), so an update works over the tinkerglass USB mode without ADB as well.
//
// The phases of an install (`Step`): check, prepare, upload (into a stage in the goggles' temp
// folder), commit (the stage's own tgd writes /vendor: the one dangerous write, `writing` in the
// progress lines), start (the running session switches in place; its tgd hands over to the new one
// when tgd changed), health, finish (settle, or revert to the previous version).
//
// This is the versioned layout (Goggles 3 and N3); hosts come here through backend.ts.
import { requireBundleFor, type Bundle } from "./bundle.ts";
import { failedStarts } from "./bootstart.ts";
import type { FirmwareInfo } from "./contract.ts";
import { device } from "./contract.ts";
import { sleep } from "./device.ts";
import type { LinkGoggles } from "./goggles.ts";
import { BootMode as LinkBootMode, Code, LinkError, UsbAction, type OnProgress, type UsbState } from "./link.ts";
import { isHealthy, suspect, type TgdStatus } from "./tgd.ts";
import { makePlan, resolveSelection, type Plan, type Selection } from "./plan.ts";
import { assertNoOtherMods } from "./other-mods.ts";
import { readUnitPolicy } from "./permissive.ts";
import { UsbHeld } from "./usb.ts";
import { sessionView, waitHealthy, type SessionProgress } from "./session.ts";

export type Step = "check" | "prepare" | "upload" | "commit" | "start" | "health" | "finish";

/** A new link after the one in use went (a stop over the USB link ends it with the session; the
 *  USB switch ends an ADB connection; a cable can drop). The web app falls back to ADB with its
 *  own server here when the USB link does not come back. `ended`: this host stopped the session,
 *  so the USB link has no server until the next start (connect over ADB at once). */
export type Reconnect = (o?: { ended?: boolean }) => Promise<LinkGoggles>;

export interface SessionOpts {
  log: (s: string) => void;
  healthTimeoutMs?: number;
  /** how long a session may take to run the version a switch asked for (tests) */
  switchTimeoutMs?: number;
  session?: (p: SessionProgress) => void;
  running?: (s: TgdStatus) => void;
  /** tgd's log lines while a change runs; `writing`: /vendor or the boot trigger is being written */
  detail?: OnProgress;
  reconnect?: Reconnect;
  /** the link in use changed (after `reconnect`) */
  reconnected?: (g: LinkGoggles) => void;
}

export interface InstallOpts extends SessionOpts {
  firmware: FirmwareInfo;
  step?: (s: Step) => void;
  /** bytes uploaded so far */
  progress?: (done: number, total: number) => void;
  /** label for the device journal, e.g. "web 0.1.0" */
  client?: string;
  /** Recheck a confirmed installed snapshot before changing device state. */
  preflight?: () => Promise<void>;
  /** a running session was stopped (the stock UI is back and must settle before the mods
   *  start again); not called when the session switches to the new version in place */
  stopped?: () => void;
  /** the commit request returned: neither /vendor nor the boot trigger is being written any more
   *  (the USB switch, the start and the health check follow, none of them a write) */
  written?: () => void;
  /** asked right before the install arms boot start (after the health check): false when the
   *  user turned it off meanwhile */
  bootStartWanted?: () => boolean;
  /** over ADB: put the goggles into the tinkerglass USB mode after the commit (the switch ends
   *  the ADB connection: needs `reconnect`) */
  usbSwitch?: boolean;
}

export interface SessionResult {
  ok: boolean;
  status: TgdStatus | null;
}

export interface InstallResult {
  ok: boolean;
  plan: Plan;
  status: TgdStatus | null;
  rolledBack: boolean;
  error?: string;
  /** the rollback failed or left /vendor writable (also part of error) */
  rollbackError?: string;
  /** set when the health check failed (null: no suspect); absent when a later step failed */
  suspect?: string | null;
}

const STOP_POLL_MS = 500;

/** The link in use, replaced when it goes (`reconnect`). */
export class Conn {
  g: LinkGoggles;
  private readonly o: SessionOpts;
  constructor(g: LinkGoggles, o: SessionOpts) { this.g = g; this.o = o; }

  /** A new link: the old one went, or ends now. */
  async relink(why: string, ended = false): Promise<LinkGoggles> {
    if (!this.o.reconnect) throw new Error(`${why}: the link to the goggles ended and there is no way to reconnect`);
    await this.g.link.close().catch(() => {});
    this.g = await this.o.reconnect(ended ? { ended } : undefined);
    this.o.reconnected?.(this.g);
    return this.g;
  }

  /** The current link, a new one when it was lost. */
  async live(): Promise<LinkGoggles> {
    return this.g.link.lost ? this.relink("the link was lost") : this.g;
  }

  async status(): Promise<TgdStatus | null> { return (await this.live()).status(); }

  /** Stop the session; over the USB link that ends the link (Code.ENDING: only accepted): wait
   *  until it went, reconnect (the web app: over ADB) and check that the session stopped. */
  async stop(log: (s: string) => void): Promise<void> {
    const d = await (await this.live()).link.stop(this.o.detail);
    if (!d.ending) return;
    log("the mods stop, and with them the USB link; reconnecting…");
    await linkGone(this.g, device.limits.ui_settle_s * 1000 + 15_000);
    await this.relink("stop", true);
    // the server answered before tgd's stop ended: the session may report running a moment longer
    const end = Date.now() + 2 * device.limits.stop_timeout_ms;
    for (;;) {
      const st = await this.status();
      if (!st) throw new Error("the stop could not be confirmed: the goggles report no installed version");
      if (!st.session.running) return;
      if (Date.now() >= end) throw new Error("the session did not stop (see tg logs, or the Logs tab)");
      await sleep(STOP_POLL_MS);
    }
  }
}

/** Resolves once the link went (or after `ms`). */
async function linkGone(g: LinkGoggles, ms: number) {
  const end = Date.now() + ms;
  while (!g.link.lost && Date.now() < end) {
    await g.link.status(2000).catch(() => {});
    if (!g.link.lost) await sleep(300);
  }
}

/** Whether the session comes to run `dir` within the time a switch it took may need: the old UI's
 *  settle time, unless that UI is past it (`settled`), then its stop and the new one's start. */
async function runsDir(c: Conn, dir: string, settled: boolean, o: SessionOpts): Promise<boolean> {
  const end = Date.now() + (o.switchTimeoutMs ?? (settled ? 0 : device.limits.ui_settle_s * 1000) + 15_000);
  for (;;) {
    if ((await c.status().catch(() => null))?.session.info?.dir === dir) return true;
    if (Date.now() >= end) return false;
    await sleep(1000);
  }
}

/** Upload the plan into a new stage; returns its device path. */
async function upload(g: LinkGoggles, plan: Plan, opts: InstallOpts): Promise<string> {
  const stage = await g.link.newStage();
  opts.log(`upload stage: ${stage}`);
  const total = plan.files.reduce((s, f) => s + f.data.length, 0);
  const t0 = Date.now();
  let done = 0;
  try {
    for (const f of plan.files) {
      const base = done;
      await g.link.writeFile(`${stage}/files/${f.path}`, f.data, (n) => opts.progress?.(base + n, total));
      done += f.data.length;
    }
    await g.link.writeFile(`${stage}/${device.files.index}`, new TextEncoder().encode(plan.index));
  } catch (e) {
    try { await g.link.discard(stage); }
    catch (d) {
      opts.log(`warning: the unused upload stage ${stage} could not be removed (${(d as Error).message}); it is cleared at the next boot`);
    }
    throw e;
  }
  const s = (Date.now() - t0) / 1000;
  opts.log(`uploaded ${plan.files.length} files, ${Math.round(total / 1024)} KB in ${s.toFixed(1)} s (${Math.round(total / 1024 / Math.max(s, 0.001))} KB/s over ${g.via})`);
  return stage;
}

/** The USB mode as one line (the answers to a switch are logged once each). */
const usbText = (u: UsbState) => `${u.enabled ? "on" : "off"} at boot start, ${u.active ? "active" : "not active"} now (sys.usb.config ${u.config || "?"})${u.switching ? ", switching" : ""}`;

/** Another program that has them in two tries in a row keeps them (an adb server takes them as they come back). */
const HELD_TRIES = 2;

/** How a host switches the goggles into the tinkerglass USB mode, the same in `tg` and the web
 * app (over ADB: the switch ends the ADB connection). core.link has init run the switch; `reconnect`
 * is polled until the goggles answer in the new mode. When the mode cannot be confirmed in time
 * this warns and carries on with what answers (ADB in DJI's mode). A session started from the
 * shell dies with adbd (the same cgroup): a running one is started again here. */
export async function enterUsbMode(g: LinkGoggles, o: SessionOpts): Promise<LinkGoggles> {
  const { log } = o;
  const c = new Conn(g, o);
  const wasRunning = !!(await g.status().catch(() => null))?.session.running;
  try {
    const u = await g.link.usb(UsbAction.SWITCH, o.detail);
    log(`USB switch: ${u.message || usbText(u)}`);
    if (!u.switching) return g;
  } catch (e) {
    // the link may go as the switch takes effect (it ends the ADB connection): a refusal leaves it
    if (!g.link.lost) {
      log(`USB mode not switched: ${(e as Error).message}`);
      return g;
    }
    log(`the link went with the USB switch request (${(e as Error).message})`);
  }
  log("switching USB to the tinkerglass mode; ADB drops for a few seconds…");
  await g.link.close().catch(() => {});
  await sleep(5000);
  let confirmed = false, last = "", held = 0;
  for (let i = 0; i < 30 && !confirmed; i++) {
    try {
      const n = await c.relink("USB switch");
      const t = usbText(await n.link.usb());
      if (t !== last) log(`USB mode: ${t}`);
      last = t;
      confirmed = (await n.link.usb()).active;
      held = 0;
    } catch (e) {
      held = e instanceof UsbHeld ? held + 1 : 0;
      if (held === HELD_TRIES) throw e;
      const t = `waiting for the goggles in the new mode: ${(e as Error).message}`;
      if (t !== last) log(t);
      last = t;
    }
    if (!confirmed) await sleep(1500);
  }
  if (!confirmed) {
    log("warning: the tinkerglass USB mode could not be confirmed; carrying on over ADB (PC apps need it: restart the goggles with boot start on)");
    if (c.g === g || c.g.link.lost) await c.relink("USB switch");
  } else log("in the tinkerglass USB mode");
  if (wasRunning && !(await c.status().catch(() => null))?.session.running) {
    log("the switch ended the session started from this shell; starting it again");
    await startSession(c.g, { ...o, reconnected: (n) => { c.g = n; o.reconnected?.(n); } });
  }
  return c.g;
}

/** An install's note when init still runs the previous USB rules (tgd's usb.restart). */
const USB_RESTART = "the goggles still run the previous USB rules: restart them once to use the tinkerglass USB mode";

/** Installed, the mode enabled and not active, no restart pending, over ADB: the USB switch
 * applies. */
export const usbSwitchWanted = (g: LinkGoggles, s: TgdStatus | null) =>
  g.via === "adb" && !!s?.installed && s.usb.enabled && !s.usb.active && !s.usb.restart;

/** `enterUsbMode` when `usbSwitchWanted` (any start of the mods from a host goes through this, in
 * `tg` and the web app, before the session starts: nothing to kill then); else `g` unchanged. */
export async function maybeEnterUsbMode(g: LinkGoggles, o: SessionOpts): Promise<LinkGoggles> {
  return usbSwitchWanted(g, await g.status().catch(() => null)) ? enterUsbMode(g, o) : g;
}

/** Whether a running session can switch to the new version in place: a supervisor from this
 *  release on (it reports its version, and hands over to a changed tgd itself). */
export const canSwitch = (s: TgdStatus | null) => !!s?.session.running && !!s.session.info?.tgdVersion;

/** Whether start at power-on was turned off between `before` and `now`, here or by another client: an
 *  install must not turn it on again. */
export function bootTurnedOff(before: TgdStatus | null, now: TgdStatus | null, opts: Pick<InstallOpts, "bootStartWanted">): boolean {
  return opts.bootStartWanted?.() === false || !!before?.armed && !now?.armed;
}

export async function install(g0: LinkGoggles, bundle: Bundle, sel: Selection, opts: InstallOpts): Promise<InstallResult> {
  const { log } = opts;
  const c = new Conn(g0, opts);
  opts.step?.("check");
  // boot start only where the contract knows a boot trigger; the rc itself is
  // installed either way and is inert until armed
  const bootStart = sel.bootStart && opts.firmware.bootStart;
  if (sel.bootStart && !opts.firmware.bootStart)
    log(`this firmware has no known boot trigger (${opts.firmware.bootStartNote ?? "untested"}); installing without boot start`);
  // refuse wrong-platform bundles and incompatible mods before touching the goggles
  requireBundleFor(bundle, opts.firmware.platform);
  resolveSelection(bundle, sel.mods, opts.firmware.version, opts.firmware.platform);
  // this unit's own policy, patched: what makes it permissive at power-on
  const policy = opts.firmware.policy ? (await readUnitPolicy(c.g.device())).patched : undefined;
  const plan = await makePlan(bundle, { ...sel, bootStart }, opts.firmware.version, opts.firmware.platform, policy);
  if (opts.firmware.version === null && plan.mods.some((mod) => mod.manifest.schema === 3))
    throw new Error("cannot install schema 3 mods without a known firmware version");
  for (const w of plan.warnings) log(`warning: ${w}`);
  await opts.preflight?.();
  await assertNoOtherMods(c.g.device());
  const before = await c.status();

  opts.step?.("prepare");
  // A running session switches to the new version after the commit, without the stock UI in
  // between (which tgd would have to let settle for ui_settle_s before starting the mods). The
  // USB switch (below) ends sessions started from the shell, so with it the session stops here.
  const wantUsb = !!opts.usbSwitch && c.g.via === "adb" && !!before?.usb.enabled && !before.usb.active && !before.usb.restart;
  if (opts.usbSwitch && before?.usb.restart) log(USB_RESTART);
  const switching = canSwitch(before) && !wantUsb;
  if (before?.session.running && !switching) {
    log(!before.session.info?.tgdVersion ? "the running tgd is from before in-place updates: stopping the session…"
      : "stopping the running session…");
    await c.stop(log);
    opts.stopped?.();
  }

  opts.step?.("upload");
  log(`uploading ${plan.files.length} files…`);
  const stage = await upload(c.g, plan, opts);

  opts.step?.("commit");
  log("installing: writing /vendor (do not switch the goggles off until this step ends)…");
  const commit = await c.g.link.commit(stage, opts.detail);
  if (!commit.committed) throw new Error(`install failed: ${commit.message}`);
  const { dir, installId, previous } = commit.committed;
  if (commit.code !== Code.OK) {
    const error = `${commit.message}; not starting, settling or reverting it`;
    log(error);
    return { ok: false, plan, status: await c.status().catch(() => null), rolledBack: false, error };
  }
  opts.written?.();
  log(commit.message);
  await c.g.link.journal(`install ${plan.dir} (${plan.mods.map((m) => m.manifest.id).join(",")}) by ${opts.client ?? "host"}`);

  // PC apps need the tinkerglass USB mode, which a boot start enters by itself; a host install
  // over ADB enters it here: the new files are in place and no session runs yet. A first install
  // has no setting before the commit (the mode is on by default): read it now.
  if (before ? wantUsb : opts.usbSwitch && usbSwitchWanted(c.g, await c.status().catch(() => null)))
    c.g = await enterUsbMode(c.g, { ...opts, reconnected: (n) => { c.g = n; opts.reconnected?.(n); } });

  opts.step?.("start");
  const oldUi = sessionView(before).ui ?? undefined;
  let switched = false, startError = "";
  if (switching) {
    log("switching the running session to the new version…");
    try {
      await c.g.link.switchVersion();
      // answered is not done: a tgd from before it handed a version of another SDK to that version's
      // tgd refuses it and keeps its own running, and nothing but the session's directory tells
      switched = await runsDir(c, plan.dir, isHealthy(before), opts);
      if (!switched) log("the running session kept its version; restarting it");
    } catch (e) {
      // the switch restarts core.link, so the link may go with a switch the session took, or with
      // a cable that dropped before the request arrived
      if (c.g.link.lost) switched = await runsDir(c, plan.dir, isHealthy(before), opts);
      if (!switched) log(`the running session did not switch (${(e as Error).message}); restarting it`);
    }
  }
  if (!switched) {
    try {
      if (switching) { await c.stop(log); opts.stopped?.(); }
      log("starting…");
      log(await (await c.live()).link.start(opts.detail));
    } catch (e) {
      // the health check tells whether it runs all the same; if not, there is a version to go back to
      if (!previous) throw e;
      log(`start: ${startError = (e as Error).message}`);
    }
  }

  opts.step?.("health");
  log(`waiting for the health check (${device.limits.health_check_s} s after the UI started)…`);
  const after = await waitHealthy(c.g, {
    log, timeoutMs: opts.healthTimeoutMs, progress: opts.session, running: opts.running,
    notUi: switched ? oldUi : undefined, dir: plan.dir,
    reconnect: opts.reconnect && (() => c.relink("health check")),
  });

  opts.step?.("finish");
  if (isHealthy(after)) {
    // arming resets the attempt ladder: say so when it had paused boot start
    if (plan.bootStart && before?.armed && failedStarts(before) >= before.attempts_max)
      log(`boot start had paused after ${failedStarts(before)} starts that never became healthy; this install arms it again`);
    // start at power-on may have been turned off while the check ran (turning it on waits for it)
    let arm = false, settled: string;
    try {
      arm = plan.bootStart && !bootTurnedOff(before, await c.status(), opts);
      if (plan.bootStart && !arm) log("start at power-on was turned off during the install: leaving it off");
      settled = await (await c.live()).link.settle(dir, installId, arm, opts.detail);
    } catch (e) {
      const error = `${plan.dir} started healthy but was not settled: ${(e as Error).message}`;
      log(error);
      return { ok: false, plan, status: await c.status().catch(() => null), rolledBack: false, error };
    }
    log(settled);
    const st = await c.status();
    const unconfirmed = bootUnconfirmed(st, arm);
    if (unconfirmed) {
      const error = `${plan.dir} started healthy but was not settled: ${unconfirmed}`;
      log(error);
      return { ok: false, plan, status: st, rolledBack: false, error };
    }
    if (previous && !/cleanup failed/.test(settled))
      log(st?.other_versions.includes(previous) ? `kept the previous version ${previous}: a program from it still runs (a later install removes it once idle)`
        : `removed the previous version ${previous}`);
    log(arm ? "boot start armed: the next normal boot starts the platform" : "boot start off");
    log(`${plan.dir} is running and healthy`);
    return { ok: true, plan, status: await c.status(), rolledBack: false };
  }

  const who = suspect(after);
  const error = `the new version did not become healthy${who ? ` (suspect: ${who})` : ""}${startError && `; start: ${startError}`}`;
  log(error);
  let rolledBack = false, rollbackError: string | undefined;
  if (previous) {
    log(`rolling back to ${previous}…`);
    try {
      // a revert stops the session: over the USB link that is this link's session
      if (c.g.via === "usb" && (await c.status().catch(() => null))?.session.running) await c.stop(log);
      const rb = await (await c.live()).link.revert(dir, installId, previous, opts.detail);
      rolledBack = !!rb.rolled?.swapped;
      if (rb.code !== Code.OK) rollbackError = `rollback: ${rb.message}`;
      else log(rb.message);
    } catch (e) {
      // a stop, reconnect or revert that failed: still the result, with the suspect (tgd may still
      // be at /vendor, so the caller's status read says what state it is in)
      rollbackError = `rollback: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (rollbackError) log(rollbackError);
    if (rolledBack) await c.live().then((g) => g.link.start(opts.detail)).then(log, (e) => log(`start after the rollback: ${(e as Error).message}`));
  }
  return {
    ok: false, plan, status: await c.status().catch(() => null), rolledBack,
    error: rollbackError ? `${error}; ${rollbackError}` : error, rollbackError, suspect: who,
  };
}

/** Why the status after the settle does not confirm the boot setting asked for, or null; no
 *  status is no evidence. */
export function bootUnconfirmed(st: TgdStatus | null, arm: boolean): string | null {
  if (st && st.armed === arm) return null;
  return `requested boot setting not confirmed (boot start ${!st ? "unknown: no status" : st.armed ? "armed" : "off"})`;
}

/** Remove tinkerglass (`purge`: with settings and data). `left` counts versions still in use,
 *  kept on /vendor. Over the USB link a running session is stopped first: the uninstall's result
 *  could not come back over a link that goes with it. */
export async function uninstall(g: LinkGoggles, purge: boolean, o: SessionOpts): Promise<{ left: number | null; status: TgdStatus | null }> {
  const { log } = o;
  const c = new Conn(g, o);
  log(`${purge ? "removing tinkerglass, its settings and data" : "removing tinkerglass (settings and data are kept)"}: this writes /vendor, do not switch the goggles off until it ends…`);
  if (g.via === "usb" && (await c.status().catch(() => null))?.session.running) await c.stop(log);
  let r;
  try {
    r = await (await c.live()).link.uninstall(purge, o.detail);
  } catch (e) {
    if (e instanceof LinkError && e.code === Code.NOT_INSTALLED) { log("nothing installed"); return { left: null, status: await c.status().catch(() => null) }; }
    throw e;
  }
  log(`${r.message}; the stock UI is running`);
  const left = r.uninstalled?.left ?? null;
  if (left) log(`${left} old version(s) were still in use and stay on /vendor. They no longer run and are never started again; the next install deletes them.`);
  return { left, status: await c.status().catch(() => null) };
}

/** Start at power-on: "on" at every normal power-on (also re-arms after boot start paused
 * itself), "off" only when started (tg start, the app). */
export type BootMode = "on" | "off";
export const BOOT_MODES: readonly BootMode[] = ["on", "off"];

export async function setBootMode(g: LinkGoggles, mode: BootMode, detail?: OnProgress): Promise<string> {
  return (await g.link.setBoot(mode === "on" ? LinkBootMode.ON : LinkBootMode.OFF, detail)).message;
}

/** (Re)start the session as at boot (tgd in the stock UI's domain); wait for health. A running
 *  session is stopped first: over the USB link that ends the link (`reconnect`). */
export async function startSession(g: LinkGoggles, o: SessionOpts): Promise<SessionResult> {
  const { log } = o;
  const c = new Conn(g, o);
  log("starting the mods…");
  if ((await c.status().catch(() => null))?.session.running) await c.stop(log);
  log(await (await c.live()).link.start(o.detail));
  const s = await waitHealthy(c.g, {
    log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running,
    reconnect: o.reconnect && (() => c.relink("health check")),
  });
  return { ok: isHealthy(s), status: s };
}

/** Apply changed settings: a running session reloads its UI (what the goggles' settings app
 * does: no stock UI in between, so no settle wait for it), switches in place when `current`
 * changed (e.g. after `tg rollback`), or starts a session otherwise. Waits for health like a start. */
export async function reloadSession(g: LinkGoggles, o: SessionOpts, starting = startSession): Promise<SessionResult> {
  const s = await g.status();
  const ui = sessionView(s).ui;
  if (!s?.session.running || !ui) return starting(g, o);
  const { log } = o;
  const c = new Conn(g, o);
  const cur = s.dir?.split("/").pop();
  if (cur && s.session.info?.dir && s.session.info.dir !== cur) {
    if (!canSwitch(s)) return starting(c.g, o);
    log(`switching the running session to ${cur}…`);
    let switched = false;
    try {
      await c.g.link.switchVersion();
      switched = await runsDir(c, cur, isHealthy(s), o);
      if (!switched) log("the running session kept its version; restarting it");
    } catch (e) {
      if (c.g.link.lost) switched = await runsDir(c, cur, isHealthy(s), o);
      if (!switched) log(`the running session did not switch (${(e as Error).message}); restarting it`);
    }
    if (!switched) return starting(c.g, o);
    const after = await waitHealthy(c.g, {
      log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running, notUi: ui, dir: cur,
      reconnect: o.reconnect && (() => c.relink("health check")),
    });
    return { ok: isHealthy(after) && after?.session.info?.dir === cur && sessionView(after).ui !== ui, status: after };
  }
  log("reloading the mods…");
  await g.link.reload();
  const after = await waitHealthy(g, {
    log, timeoutMs: o.healthTimeoutMs, progress: o.session, running: o.running, notUi: ui,
    reconnect: o.reconnect && (() => c.relink("health check")),
  });
  return { ok: isHealthy(after) && sessionView(after).ui !== ui, status: after };
}
