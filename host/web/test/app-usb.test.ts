import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type { Bundle } from "#core/bundle.ts";
import { backendOf } from "#core/backend.ts";
import { CommitUnconfirmed, FIRST_LINK_BUSY, InterfaceBusy, LinkError, USB_CLASS, USB_LINK_PROTOCOL, USB_SUBCLASS, type LinkEvent } from "#core/link.ts";
import { StaysEnforcing } from "#core/selinux.ts";
import type { WebAdbDevice } from "../src/lib/webadb.ts";

// The page's two transports, faked: the control link on a USBDevice (`connectLink`), ADB
// (`WebAdbDevice.connect`) and the server the page runs over ADB (`connectAdb`). Every open
// transport is counted: the page must never hold the link and ADB at once.
const fx = globalThis as unknown as {
  adbConnect: (exact: boolean, usb?: unknown) => Promise<unknown>;
  adbGranted: () => unknown;
};

test("the web app uses one transport at a time, and only the goggles it is connected to", async (t) => {
  const appUrl = new URL("../src/lib/app.svelte.ts", import.meta.url);
  const draftUrl = new URL("../src/lib/mod-draft.svelte.ts", import.meta.url);
  const linkUrl = new URL("../../core/src/link.ts", import.meta.url);
  const moduleUrl = (source: string) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === appUrl.href) {
        if (specifier === "$app/paths") return moduleUrl("export const asset = (p) => p;");
        if (specifier === "./site.ts") return moduleUrl('export const SOURCE = "official", BUNDLES = {}, PREVIEW_PR = undefined;');
        if (specifier === "./update.svelte.ts") return moduleUrl('export const BUSY_LOCK = "test";');
        if (specifier === "./connection.svelte.ts") return moduleUrl("export const connection = {};");
        if (specifier === "./webadb.ts") return moduleUrl(`export const sameGoggles = ([d]) => d;
          export const WebAdbDevice = { connect: (...a) => globalThis.adbConnect(...a) };
          export const grantedAdbDevice = async (expected) => {
            const d = globalThis.adbGranted();
            return !d || !expected || d === expected || (!!d.serialNumber && d.vendorId === expected.vendorId && d.serialNumber === expected.serialNumber) ? d : undefined;
          };
          export const sameUsbDevice = (a, b) => a === b || (!!a.serialNumber && a.vendorId === b.vendorId && a.serialNumber === b.serialNumber);`);
        if (specifier === "#core/adblink.ts") return moduleUrl("export const serverOf = () => ({}); export const connectAdb = async (dev) => dev.serve();");
        if (specifier === "#core/link.ts") return moduleUrl(`export * from ${JSON.stringify(linkUrl.href)};
          export const connectLink = async (usb, _role, _client, opts) => usb.connect(opts);`);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      // Node 24.11's default load gives a CommonJS file (semver and ajv, through the manifest) no source, which the
      // chain then refuses; a .js file whose package names no type is CommonJS
      if (url.startsWith("file:") && /\.c?js$/.test(url) && (context.format ?? "commonjs") === "commonjs")
        return { format: "commonjs", source: readFileSync(new URL(url)), shortCircuit: true };
      if (url !== appUrl.href && url !== draftUrl.href) return next(url, context);
      const plain = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
      }).outputText;
      return { source: compileModule(plain, { generate: "client" }).js.code, format: "module", shortCircuit: true };
    },
  });
  t.after(() => hook.deregister());

  let open = 0, most = 0;
  const opened = () => { most = Math.max(most, ++open); };
  /** what the goggles report: the mods run in the tinkerglass USB mode */
  const goggles = { running: true, vendorRo: undefined as boolean | undefined };
  const tgdStatus = () => ({ installed: true, mods: [], otherVersions: [], session: { running: goggles.running }, usb: { enabled: true, active: true },
    ...(goggles.vendorRo === undefined ? {} : { vendorRo: goggles.vendorRo }) });

  let emit: ((event: LinkEvent) => void) | undefined;
  class Link {
    closed = false;
    constructor(readonly password: string, readonly transport: boolean) { if (transport) opened(); }
    onEvent(fn: (event: LinkEvent) => void) { if (this.transport) emit = fn; }
    async subscribe() {}
    async close() { if (this.transport && !this.closed) open--; this.closed = true; }
    async status() { return { tgdStatus: tgdStatus() }; }
    async getConfig() { return { mods: [{ mod: "core.network", values: [{ key: "ap_psk", value: this.password }] }] }; }
  }
  class Usb {
    vendorId = 1;
    connects = 0;
    configurations = [{ interfaces: [{ alternates: [{ interfaceClass: USB_CLASS, interfaceSubclass: USB_SUBCLASS,
      interfaceProtocol: USB_LINK_PROTOCOL }] }] }];
    /** model a link whose server is gone (a stopped session): no Hello answer */
    fail = false;
    /** the first link interface is held elsewhere (the second one is free) */
    firstHeld = false;
    constructor(readonly serialNumber: string) {}
    async connect(opts?: { order?: string }) {
      this.connects++;
      if (this.fail) throw new Error("link: no answer");
      if (this.firstHeld && opts?.order === "first-only") throw new InterfaceBusy(FIRST_LINK_BUSY);
      assert.ok(!this.firstHeld, "the page took the second link interface");
      return new Link(`usb-${this.serialNumber}`, true);
    }
  }
  class AdbFixture {
    closes = 0;
    claimed = true;
    constructor(readonly usb: Usb, counted = true) { if (counted) opened(); else this.claimed = false; }
    async close() { this.closes++; if (this.claimed) open--; this.claimed = false; }
    async serve() { return new Link(`adb-${this.usb.serialNumber}`, false); }
    async sh() { return { code: 0, out: "" }; }
  }
  const a = new Usb("a"), b = new Usb("b");
  const adbs: AdbFixture[] = [];
  fx.adbConnect = async (_exact, usb) => { const d = new AdbFixture((usb as Usb | undefined) ?? b); adbs.push(d); return d; };
  fx.adbGranted = () => b;
  const asAdb = (fixture: AdbFixture) => fixture as unknown as WebAdbDevice;
  /** the page's WebUSB connect/disconnect listeners, registered when the app is created */
  const usbEvents: Record<string, (e: { device: unknown }) => void> = {};
  Object.defineProperty(navigator, "usb", { configurable: true, value: { async getDevices() { return [b]; },
    addEventListener(type: string, fn: (e: { device: unknown }) => void) { usbEvents[type] = fn; } } });
  t.after(() => Reflect.deleteProperty(navigator, "usb"));
  const { app } = await import("../src/lib/app.svelte.ts");
  app.bundle = {} as Bundle;
  Object.assign(app, { bundlePlatform: "zv902" });
  const password = async () => (await app.g?.getConfig("core.network"))?.ap_psk;
  const grant = (...devices: unknown[]) =>
    Object.defineProperty(navigator, "usb", { configurable: true, value: { async getDevices() { return devices; }, addEventListener() {} } });
  const loseLink = () => {
    app.disconnected = true;
    assert.ok(emit);
    emit({ $case: "closing", closing: { reason: "fixture" } });
  };
  const idle = async () => { while (app.busy) await new Promise((r) => setTimeout(r, 1)); };

  // closing the desktop app asks only while an install is written, not for a connection
  for (const [busy, writing] of [["Connecting", null], ["Restarting", null], ["Installing", "Installing"], [null, null]] as const) {
    app.busy = busy;
    assert.equal(app.writing, writing);
  }

  // the desktop app names adb only for the ADB interface, or when it is known to have the goggles
  const { UsbClaimError, UsbHeld } = await import("#core/usb.ts");
  let holders = { adb: true, programs: [] as string[] };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { tgDesktop: { usbHolders: async () => holders } } });
  const heldAfter = async (e: Error) => {
    await (app as unknown as { guard(label: string, fn: () => Promise<void>): Promise<void> }).guard("Connecting", async () => { throw e; });
    return app.held?.adb;
  };
  assert.equal(await heldAfter(new UsbHeld("in use")), true);
  assert.equal(await heldAfter(new UsbClaimError("no access")), false);
  holders = { adb: true, programs: ["adb"] };
  assert.equal(await heldAfter(new UsbClaimError("in use")), true);
  Reflect.deleteProperty(globalThis, "window");
  Object.assign(app, { error: null, claimError: null, held: null });

  // on ADB of goggles A; B comes up in the tinkerglass mode: its link replaces A's ADB
  const adbA = new AdbFixture(a);
  app.dev = asAdb(adbA);
  app.usb = a as unknown as USBDevice;
  await app.reconnect();
  assert.equal(app.usb, b);
  assert.equal(app.dev, null);
  assert.equal(adbA.closes, 1);
  assert.equal(app.g?.via, "usb");
  assert.equal(await password(), "usb-b");

  // the link ends: nothing to fall back to, and nothing of A
  loseLink();
  assert.equal(app.g, null);
  assert.equal(app.dev, null);
  assert.equal(open, 0);

  // a step that needs ADB closes the link first; the link takes over again afterwards
  app.disconnected = false;
  await app.reconnect();
  assert.notEqual(app.link, null);
  await app.adb(async (dev) => {
    assert.equal(app.link, null, "the link is closed while ADB is open");
    assert.equal(dev, asAdb(adbs.at(-1)!));
    await app.refresh();
    assert.equal(await password(), "adb-b", "settings over ADB come from the page's server");
  });
  assert.equal(app.dev, null);
  assert.equal(adbs.at(-1)!.closes, 1);
  assert.equal(app.g?.via, "usb");

  // with the mods stopped the page stays on ADB, and reads through its server
  await app.adb(async () => { goggles.running = false; await app.refresh(); });
  assert.equal(app.link, null);
  assert.equal(app.g?.via, "adb");
  assert.equal(await password(), "adb-b");
  goggles.running = true;
  await app.refresh();

  // developer mode stays on the control link (all dev tools go through the protocol too)
  await app.adb(async () => {});
  assert.equal(app.g?.via, "usb");
  app.setDevMode(true);
  await idle();
  assert.notEqual(app.link, null);
  assert.equal(app.dev, null);
  assert.equal(app.g?.via, "usb");
  app.setDevMode(false);
  await idle();
  assert.equal(app.dev, null);
  assert.equal(app.g?.via, "usb");
  assert.equal(most, 1, "never the link and ADB at once");
  await app.disconnect();
  assert.equal(open, 0);

  await t.test("a discarded ADB reconnect releases its newly opened transport", { timeout: 2000 }, async () => {
    class ReopeningAdb extends AdbFixture {
      entered = Promise.withResolvers<void>();
      resume = Promise.withResolvers<void>();
      async serve(): Promise<never> { throw new Error("ADB status read failed"); }
      async reconnect() {
        this.entered.resolve();
        await this.resume.promise;
        this.claimed = true;
      }
    }
    for (const usb of [a, b]) {
      const adb = new ReopeningAdb(usb, false);
      adb.claimed = true;
      app.dev = asAdb(adb);
      app.usb = usb as unknown as USBDevice;
      app.disconnected = false;
      const refreshed = app.refresh();
      await adb.entered.promise;
      await app.reconnect();
      assert.equal(app.usb, b);
      assert.equal(app.dev, null, "the link replaced ADB");
      adb.resume.resolve();
      await refreshed.catch(() => {});
      assert.equal(adb.claimed, false, `ADB for ${usb.serialNumber} after B's link takes over`);
      assert.equal(adb.closes, 2);
      await app.disconnect();
    }
  });
  await t.test("a step on ADB waits for a link that is being opened, then closes it", { timeout: 2000 }, async () => {
    class SlowUsb extends Usb {
      entered = Promise.withResolvers<void>();
      resume = Promise.withResolvers<void>();
      async connect() {
        this.entered.resolve();
        await this.resume.promise;
        return super.connect();
      }
    }
    const slow = new SlowUsb("slow");
    grant(slow);
    app.disconnected = false;
    app.usb = slow as unknown as USBDevice;
    open = 0; most = 0;
    void (app as unknown as { findLink(): Promise<void> }).findLink();
    await slow.entered.promise;
    const step = app.adb(async () => { assert.equal(app.link, null, "the link opened meanwhile is closed"); });
    slow.resume.resolve();
    await step;
    assert.equal(most, 1, "never the link and ADB at once");
    await app.disconnect();
    grant(b);
  });
  await t.test("a lost link connects again in the default order; a working ADB is kept until Reconnect", async () => {
    const tick = () => (app as unknown as { healthTick(): Promise<void> }).healthTick();
    app.disconnected = false;
    await app.reconnect();
    assert.equal(app.g?.via, "usb");
    goggles.running = false;
    b.fail = true;               // the server is gone with the session
    assert.ok(emit);
    emit({ $case: "closing", closing: { reason: "fixture" } });
    for (let i = 0; i < 400 && app.g?.via !== "adb"; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(app.g?.via, "adb", "the link failed first, then ADB answered");
    assert.equal(app.link, null);
    assert.equal(app.status?.session.running, false);
    goggles.running = true;
    b.fail = false;              // the link is back...
    await tick();
    assert.equal(app.g?.via, "adb", "...but a working ADB is not switched");
    await app.reconnect();       // ...until Reconnect: the default order takes the link
    assert.equal(app.g?.via, "usb");
    await app.disconnect();
  });

  await t.test("goggles that stay enforcing are refused at once, with the reason, and not retried", async () => {
    let serves = 0;
    fx.adbConnect = async (_exact, usb) => {
      const d = new AdbFixture((usb as Usb | undefined) ?? b);
      d.serve = async () => { serves++; throw new StaysEnforcing(undefined); };
      adbs.push(d);
      return d;
    };
    app.disconnected = false;
    const adb = await fx.adbConnect(false, b) as AdbFixture;
    serves = 0;
    app.dev = asAdb(adb);
    app.usb = b as unknown as USBDevice;
    await app.refresh().catch(() => {});
    assert.match(app.error ?? "", /SELinux stays enforcing/);
    assert.equal(app.dev, null, "the page let go of the goggles");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(serves, 1, "one server start, no retry");
    app.error = null;
  });

  await t.test("link interfaces held by other programs: the page stays on ADB and does not retry", async () => {
    class BusyUsb extends Usb {
      connects = 0;
      async connect(): Promise<never> {
        this.connects++;
        throw new InterfaceBusy("Both link interfaces of the goggles are in use");
      }
    }
    const busy = new BusyUsb("busy");
    fx.adbConnect = async (_exact, usb) => { const d = new AdbFixture((usb as Usb | undefined) ?? b); adbs.push(d); return d; };
    fx.adbGranted = () => busy;  // these goggles' own ADB
    grant(busy);
    app.disconnected = false;
    app.dev = asAdb(new AdbFixture(busy));
    app.usb = busy as unknown as USBDevice;
    await (app as unknown as { releaseAdb(d: USBDevice): Promise<void> }).releaseAdb(busy as unknown as USBDevice);
    assert.match(app.linkBusy ?? "", /Both link interfaces of the goggles are in use/);
    assert.equal(busy.connects, 1);
    assert.equal(app.dev, asAdb(adbs.at(-1)!), "back on ADB");
    const tick = () => (app as unknown as { healthTick(): Promise<void> }).healthTick();
    await tick();
    await tick();
    assert.equal(busy.connects, 1, "health polls do not retry a busy interface");
    await app.reconnect();
    assert.equal(busy.connects, 2, "Reconnect tries the link once");
    assert.equal(app.dev, asAdb(adbs.at(-1)!), "still on ADB");
    await app.disconnect();
    fx.adbGranted = () => b;
    grant(b);
  });

  await t.test("the unconfirmed-write warning goes only with a status just read that shows /vendor read-only", async () => {
    grant(b);
    app.writeUnknown = true;
    await app.checkWrite();
    assert.equal(app.writeUnknown, true, "no connection: nothing was read");
    assert.match(app.writeCheckError ?? "", /not connected/);
    await app.refresh();
    assert.equal(app.writeUnknown, true, "a refresh without a connection lifts nothing either");
    app.disconnected = false;
    await app.reconnect();
    await app.checkWrite();
    assert.equal(app.writeUnknown, true, "no vendor_ro in the status is not read-only");
    assert.match(app.writeCheckError ?? "", /not reported read-only/);
    goggles.vendorRo = false;
    await app.refresh();
    assert.equal(app.writeUnknown, true);
    goggles.vendorRo = true;
    await app.checkWrite();
    assert.equal(app.writeUnknown, false);
    assert.equal(app.writeCheckError, null);
    goggles.vendorRo = undefined;
    await app.disconnect();
  });

  await t.test("the first link interface held elsewhere: the page takes not the second one but stays on ADB", async () => {
    try {
      grant(b);
      b.firstHeld = true;
      app.disconnected = false;
      await app.reconnect();
      assert.equal(app.linkBusy, FIRST_LINK_BUSY);
      assert.equal(app.g?.via, "adb");
      await app.disconnect();
    } finally { b.firstHeld = false; }
  });

  await t.test("the link held elsewhere and ADB failing too: the headline says the link's reason first", async () => {
    const adbConnect = fx.adbConnect;
    fx.adbConnect = async () => { throw new Error("The goggles' ADB did not answer; unplug the goggles, plug them in again, then Connect"); };
    try {
      grant(b);
      b.firstHeld = true;
      await app.connect();
      assert.ok(app.error?.startsWith(FIRST_LINK_BUSY), app.error ?? "no error");
      assert.match(app.error ?? "", /ADB did not answer either: The goggles' ADB did not answer/);
    } finally {
      b.firstHeld = false;
      fx.adbConnect = adbConnect;
      app.error = null;
      await app.disconnect();
    }
  });

  await t.test("a link that went with a session this page stopped goes straight to ADB", async () => {
    grant(b);
    app.disconnected = false;
    await app.reconnect();
    assert.equal(app.g?.via, "usb");
    b.connects = 0;
    (app as unknown as { ended: boolean }).ended = true;
    assert.ok(emit);
    emit({ $case: "closing", closing: { reason: "fixture" } });
    for (let i = 0; i < 400 && app.g?.via !== "adb"; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(app.g?.via, "adb");
    assert.equal(b.connects, 0, "no Hello on an interface whose server went with the session");
    await app.disconnect();
  });

  await t.test("a link closed by a USB state change is retried, not reported as another program", async () => {
    class StateUsb extends Usb {
      connects = 0;
      async connect(): Promise<never> {
        this.connects++;
        throw new LinkError("The goggles. link interface stayed busy with a USB state change: …");
      }
    }
    const state = new StateUsb("state");
    grant(state);
    app.disconnected = false;
    app.dev = asAdb(new AdbFixture(b));
    app.usb = state as unknown as USBDevice;
    await (app as unknown as { releaseAdb(d: USBDevice): Promise<void> }).releaseAdb(state as unknown as USBDevice);
    assert.equal(app.linkBusy, null, "no 'held by another program' note for this page's own USB state change");
    assert.equal(app.dev, null, "let go of ADB to retry the link");
    await app.disconnect();
    grant(b);
  });

  await t.test("Reconnect connects anew when the goggles restarted and came back without ADB", { timeout: 2000 }, async () => {
    let onBus: unknown[] = [b], chooser = 0;
    Object.defineProperty(navigator, "usb", { configurable: true, value: { async getDevices() { return onBus; }, addEventListener() {},
      async requestDevice() { chooser++; throw new Error("no goggles chosen"); } } });
    fx.adbGranted = () => (onBus.includes(b) ? b : undefined);
    const old = new AdbFixture(new Usb("b"));
    const lose = () => { app.dev = asAdb(old); app.usb = old.usb as unknown as USBDevice; app.disconnected = false; app.screen = "overview"; app.lost = true; };
    lose();
    onBus = [{ vendorId: 1, serialNumber: "b", configurations: [] }];     // DJI's own USB mode
    await app.reconnect();
    assert.equal(chooser, 1, "as Connect does: choose the goggles, then switch ADB on");
    assert.deepEqual([app.lost, app.dev, app.usb, app.screen, app.busy], [false, null, null, "start", null]);
    assert.match(app.error ?? "", /no goggles chosen/);
    assert.equal(old.closes, 1);
    lose();
    onBus = [b];
    await app.reconnect();
    assert.deepEqual([app.lost, chooser], [false, 1], "goggles that answer need no choice");
    await app.disconnect();
  });

  await t.test("lost goggles come back as they were; other goggles are a new Connect that forgets the old ones", { timeout: 2000 }, async () => {
    const setFw = (fw: unknown) => (app as unknown as { setFw(fw: unknown): void }).setFw(fw);
    const n3 = { platform: "zv300", version: "01.00.0900", status: "supported" };
    const lose = (usb: Usb) => {
      app.disconnected = false;
      app.usb = usb as unknown as USBDevice;
      setFw(n3);
      app.screen = "install";
      app.lost = true;
    };
    // the same goggles (a new USBDevice after re-enumeration, same serial): the link again, the model kept
    lose(b);
    const again = new Usb("b");
    grant(again);
    usbEvents.connect({ device: again });
    await idle();
    for (let i = 0; i < 400 && app.lost; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual([app.lost, app.usb, app.fw, app.screen], [false, again, n3, "install"]);
    await app.disconnect();

    // other goggles while these are lost: nothing of A is used for B
    lose(a);
    grant(b);
    usbEvents.connect({ device: b });
    await new Promise((r) => setTimeout(r, 1));
    await idle();
    assert.equal(app.usb, b);
    assert.equal(app.g?.via, "usb");
    assert.notEqual(app.fw?.platform, "zv300", "A's model and firmware are forgotten");
    assert.equal(app.lost, false);

    // Reconnect with only other goggles on the bus does the same
    lose(a);
    await app.reconnect();
    assert.equal(app.usb, b);
    assert.notEqual(app.fw?.platform, "zv300");
    await app.disconnect();
  });

  await t.test("lost goggles are still waited for when others come up that need a click to connect", { timeout: 2000 }, async () => {
    const adbGranted = fx.adbGranted;
    const stock = { vendorId: 1, serialNumber: "c", configurations: [] };   // DJI's own USB mode, no ADB
    try {
      fx.adbGranted = () => undefined;
      app.disconnected = false;
      app.usb = b as unknown as USBDevice;
      app.screen = "install";
      app.lost = true;
      grant(stock);
      usbEvents.connect({ device: stock });
      await new Promise((r) => setTimeout(r, 5));
      await idle();
      assert.deepEqual([app.lost, app.usb, app.screen, app.error], [true, b, "install", null]);
      grant(stock, b);
      usbEvents.connect({ device: b });
      for (let i = 0; i < 100 && app.lost; i++) await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual([app.lost, app.g?.via, app.screen], [false, "usb", "install"]);
    } finally {
      fx.adbGranted = adbGranted;
      await app.disconnect();
      grant(b);
    }
  });

  await t.test("a Disconnect while lost goggles are picked up wins, and a Connect right after it works", { timeout: 5000 }, async () => {
    const adbConnect = fx.adbConnect;
    const restore = () => (app as unknown as { restore(skipLink?: boolean): Promise<boolean> }).restore;
    const lose = (usb: Usb) => { app.disconnected = false; app.usb = usb as unknown as USBDevice; app.lost = true; };
    const released = () => assert.deepEqual([app.link, app.dev, app.g, app.usb, app.status, app.screen, open], [null, null, null, null, null, "start", 0]);
    class SlowUsb extends Usb {
      entered = Promise.withResolvers<void>();
      resume = Promise.withResolvers<void>();
      async connect() { this.entered.resolve(); await this.resume.promise; return super.connect(); }
    }
    open = 0; most = 0;
    try {
      const slow = new SlowUsb("b");
      grant(slow);
      lose(slow);
      const overLink = restore().call(app);
      await slow.entered.promise;
      await app.disconnect();
      slow.resume.resolve();
      assert.equal(await overLink, false);
      released();

      grant(b);
      const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      fx.adbConnect = async (_exact, usb) => { entered.resolve(); await resume.promise; return new AdbFixture(usb as Usb); };
      lose(b);
      const overAdb = restore().call(app, true);
      await entered.promise;
      await app.disconnect();
      const connecting = app.connect();
      resume.resolve();
      assert.equal(await overAdb, false);
      await connecting;
      assert.deepEqual([app.g?.via, app.dev, open, most], ["usb", null, 1, 1], "only the new Connect holds the goggles");
      await app.disconnect();

      // the marketplace page opens ADB by itself while there is no link
      const asked = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
      fx.adbConnect = async (_exact, usb) => { asked.resolve(); await answer.promise; return new AdbFixture(usb as Usb); };
      app.disconnected = false;
      app.usb = b as unknown as USBDevice;
      const forMarketplace = app.ensureGoggles();
      await asked.promise;
      await app.disconnect();
      answer.resolve();
      await forMarketplace;
      released();
    } finally {
      fx.adbConnect = adbConnect;
      await app.disconnect();
      grant(b);
    }
  });

  await t.test("the unknown-device question ends when its device goes, also before it is asked", { timeout: 2000 }, async () => {
    const page = app as unknown as { askUnknownDevice(id: unknown, d: unknown): Promise<boolean>; usbGone(d: unknown): void };
    const id = { raw: "wm170", assumedPlatform: "zv902" }, gone = new Usb("gone");
    grant(b);
    assert.equal(await page.askUnknownDevice(id, b), false, "with /app closed nothing would show the question");
    assert.equal(app.deviceQuestion, null);
    app.appOpen = true;
    assert.equal(await page.askUnknownDevice(id, gone), false, "a device already unplugged is not asked about");
    assert.equal(app.deviceQuestion, null);
    const asked = page.askUnknownDevice(id, b);
    while (!app.deviceQuestion) await new Promise((r) => setTimeout(r, 1));
    page.usbGone(a);
    assert.ok(app.deviceQuestion, "another device going changes nothing");
    page.usbGone(b);
    assert.equal(await asked, false);
    assert.equal(app.deviceQuestion, null);
    app.appOpen = false;
  });

  await t.test("pending mod changes are dropped with the goggles and by an install that succeeds, not by one that is declined or fails", { timeout: 5000 }, async () => {
    const { draft } = await import("../src/lib/mod-draft.svelte.ts");
    // a flat install (Goggles N3) has the same directory whatever is in it
    const flat = (version: string) => ({ dir: "/data/tinkerglass", version: "1.0.0", mods: [{ id: "alpha", version }] });
    const choose = (on: Parameters<typeof draft.startFrom>[0] = flat("1.0.0")) => { draft.drop(); draft.startFrom(on); draft.remove = ["alpha"]; draft.seen.updates.add("beta"); draft.count = 1; };
    const dropped = () => draft.remove.length === 0 && draft.seen.updates.size === 0 && draft.count === null && draft.on === undefined;
    choose();
    draft.startFrom(flat("1.0.0"));
    assert.equal(dropped(), false, "the same mods are installed");
    draft.startFrom(flat("1.1.0"));
    assert.deepEqual([draft.remove.length, draft.seen.updates.size], [0, 0]);
    const status = { ...flat("1.1.0"), mods: [{ id: "core.menu", version: "1.0.0" }, ...flat("1.1.0").mods] };
    assert.deepEqual([draft.fits(status), draft.fits(flat("1.0.0")), draft.fits(null)], [true, false, false], "the status names the core modules too");

    choose();
    await app.disconnect();
    assert.equal(dropped(), true, "other goggles may come next");

    const page = app as unknown as Record<"changing" | "previewSnapshot" | "loadBundle", unknown>;
    Object.assign(page, { changing: (_link: boolean, fn: (g: unknown) => unknown) => fn({ via: "usb" }), previewSnapshot: async () => null,
      loadBundle: async () => ({ meta: { version: "1.0.0", runtime: { files: [] }, mods: [] } }) });
    const backend = backendOf(null), { install } = backend;
    try {
      choose();
      const declined = app.install([]);
      while (!app.fwQuestion) await new Promise((r) => setTimeout(r, 1));
      app.answerFirmware(false);
      await declined;
      assert.deepEqual([dropped(), [...draft.remove]], [false, ["alpha"]], "nothing was installed");
      const ran = app.install([]);
      while (!app.fwQuestion) await new Promise((r) => setTimeout(r, 1));
      app.answerFirmware(true);
      await ran;
      assert.ok(app.error, "the fixture cannot be installed on");
      assert.deepEqual([dropped(), [...draft.remove]], [false, ["alpha"]], "nothing was written: they can be applied again");
      assert.deepEqual([app.failed, app.canLeaveOut("alpha")], [{ mods: [], suspect: null }, false]);

      const alpha = { manifest: { id: "alpha", name: "Alpha" }, files: [] }, dir = "v1-aaaaaaaa";
      const status = (mods: string[], more = {}) => ({ installed: true, dir, mods: mods.map((id) => ({ id, version: "1.0.0", kind: "mod" })), session: { running: false, info: null, health: null }, ...more }) as unknown as typeof app.status;
      page.loadBundle = async () => ({ meta: { version: "1.0.0", runtime: { files: [] }, mods: [alpha] } });
      const ends = async (result: object | Error, before = status([])) => {
        choose(before);
        app.status = before;
        backend.install = async () => { if (result instanceof Error) throw result; return result as never; };
        await app.install(["alpha"]);
      };
      // rolled back: whether Alpha was only to be added or was there before
      for (const mods of [[], ["alpha"]]) {
        await ends({ ok: false, error: "crashed", suspect: "alpha", rolledBack: true, status: status(mods) }, status(mods));
        assert.deepEqual([dropped(), [...draft.remove]], [false, ["alpha"]], "the old set is back");
        assert.deepEqual([app.failed?.suspect, app.canLeaveOut("alpha"), draft.count], [{ id: "alpha", name: "Alpha" }, true, 1]);
      }
      // it could not go back: the changes no longer fit, but Alpha is installed
      await ends({ ok: false, error: "crashed", suspect: "alpha", rolledBack: false, status: status(["alpha"], { dir: "v1-bbbbbbbb" }) });
      assert.deepEqual([draft.fits(app.status), app.canLeaveOut("alpha")], [false, true]);
      for (const suspect of [null, "loader", "core.menu"]) {
        await ends({ ok: false, error: "crashed", suspect, rolledBack: true, status: status([]) });
        assert.deepEqual([app.failed?.suspect, dropped(), [...draft.remove]], [null, false, ["alpha"]], `${suspect}`);
      }
      await ends(new CommitUnconfirmed("no answer"));
      assert.deepEqual([app.writeUnknown, app.failed, dropped(), app.canLeaveOut("alpha")], [true, null, true, false]);
      app.writeUnknown = false;
      await ends({ ok: true, rolledBack: false, status: status(["alpha"], { dir: "v1-bbbbbbbb" }) });
      assert.deepEqual([app.error, app.failed, dropped()], [null, null, true]);
      // later, in use
      app.status = status(["alpha"], { last_crash: "SIGSEGV; suspect=alpha; init" });
      assert.deepEqual([app.suspect, app.canLeaveOut(app.suspect)], ["alpha", true]);
    } finally {
      backend.install = install;
      for (const name of ["changing", "previewSnapshot", "loadBundle"]) Reflect.deleteProperty(page, name);
      await app.disconnect();
    }
  });
});
