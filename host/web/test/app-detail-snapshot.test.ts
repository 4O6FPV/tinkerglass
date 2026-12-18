import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { USB_CLASS, USB_PROTOCOL, USB_SUBCLASS } from "#core/link.ts";

type Gate = { connects: number; wait?: Promise<void>; adb: Adb[]; closeFails: number;
  /** the next connect fails with this; a close waits on `closeWait` and says it was reached */
  fail?: Error; closeWait?: Promise<void>; closeEntered?: () => void;
  /** a shell command (Stop's tgd call) waits on `shWait` and says it was reached */
  shWait?: Promise<void>; shEntered?: () => void };
/** What the next device listing (the first step of the hand-back) does: wait on `wait`, say it was reached, fail. */
type Listing = { wait?: Promise<void>; entered?: () => void; fail?: Error };
class Adb {
  closes = 0;
  permissive = true;
  firmware = undefined;
  constructor(readonly usb: Usb) {}
  async close() {
    this.closes++;
    const gate: Gate = Reflect.get(globalThis, "__detailGate");
    gate.closeEntered?.();
    if (gate.closeWait) await gate.closeWait;
    if (gate.closeFails > 0) { gate.closeFails--; throw new Error("ADB close failed"); }
  }
  /** what tgd answers to stop and status */
  async sh() {
    const gate: Gate = Reflect.get(globalThis, "__detailGate");
    const { shWait, shEntered } = gate;
    gate.shWait = gate.shEntered = undefined;
    shEntered?.();
    if (shWait) await shWait;
    return { code: 0, out: '{"ok":true,"installed":true}' };
  }
}
class Link {
  onEvent() {}
  can() { return false; }
  async close() {}
  async status() { return { tgd: '{"ok":true,"installed":true}' }; }
}
class Usb {
  vendorId = 1;
  serialNumber = "a";
  configurations = [{ interfaces: [{ alternates: [{ interfaceClass: USB_CLASS, interfaceSubclass: USB_SUBCLASS,
    interfaceProtocol: USB_PROTOCOL.control0 }] }] }];
  down = false;
  private readonly link = new Link();
  get fixtureLink() {
    if (this.down) throw new Error("no control link");
    return this.link;
  }
}

test("a details page's installed read hands ADB back to the control link", async (t) => {
  const appUrl = new URL("../src/lib/app.svelte.ts", import.meta.url);
  const linkUrl = new URL("../../core/src/link.ts", import.meta.url);
  const moduleUrl = (source: string) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
  const gate: Gate = { connects: 0, adb: [], closeFails: 0 };
  Reflect.set(globalThis, "__detailGate", gate);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === appUrl.href) {
        if (specifier === "$app/paths") return moduleUrl("export const asset = (p) => p;");
        if (specifier === "./site.ts") return moduleUrl('export const SOURCE = "official", BUNDLE_PATH = "", BUNDLE_SHA256 = null, PREVIEW_PR = undefined;');
        if (specifier === "./update.svelte.ts") return moduleUrl('export const BUSY_LOCK = "test";');
        if (specifier === "./connection.svelte.ts") return moduleUrl("export const connection = {};");
        if (specifier === "./webadb.ts") return moduleUrl(`const gate = () => globalThis.__detailGate;
          export class WebAdbDevice { static async connect(pick, usb) {
            const g = gate(); g.connects++; if (g.wait) await g.wait;
            if (g.fail) { const e = g.fail; g.fail = undefined; throw e; }
            const adb = globalThis.__newAdb(usb); g.adb.push(adb); return adb; } }
          export const grantedAdbDevice = async () => undefined, sameUsbDevice = (a, b) => a === b;`);
        if (specifier === "#core/link.ts") return moduleUrl(`export * from ${JSON.stringify(linkUrl.href)};
          export const connectControl = (usb) => usb.fixtureLink;`);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith("file:") && /\.c?js$/.test(url) && (context.format ?? "commonjs") === "commonjs")
        return { format: "commonjs", source: readFileSync(new URL(url)), shortCircuit: true };
      if (url !== appUrl.href) return next(url, context);
      const plain = ts.transpileModule(readFileSync(appUrl, "utf8"), {
        compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
      }).outputText;
      return { source: compileModule(plain, { generate: "client" }).js.code, format: "module", shortCircuit: true };
    },
  });
  t.after(() => hook.deregister());
  const usb = new Usb();
  Reflect.set(globalThis, "__newAdb", (device: Usb) => new Adb(device));
  const listing: Listing = {};
  Object.defineProperty(navigator, "usb", { configurable: true, value: { async getDevices() {
    const { wait, entered, fail } = listing;
    listing.wait = listing.entered = listing.fail = undefined;
    entered?.();
    if (wait) await wait;
    if (fail) throw fail;
    return [usb];
  }, addEventListener() {} } });
  t.after(() => { Reflect.deleteProperty(navigator, "usb"); Reflect.deleteProperty(globalThis, "__detailGate"); Reflect.deleteProperty(globalThis, "__newAdb"); });
  // dynamic: the resolve/load hooks above must be registered before the module is first loaded
  const { app } = await import("../src/lib/app.svelte.ts");
  const noLink = () => {
    app.link = null; app.g = null; app.dev = null; app.disconnected = false; app.lost = false;
    app.usb = usb as unknown as USBDevice;
    gate.connects = 0; gate.adb.length = 0; gate.wait = undefined; gate.closeFails = 0;
    gate.fail = gate.closeWait = gate.closeEntered = gate.shWait = gate.shEntered = undefined;
    app.devMode = false;
    Reflect.set(app, "acquiring", null);
    for (const key of ["marketplaceAdb", "detailAdb", "handBackToLink", "handbackPending"]) Reflect.set(app, key, false);
    Reflect.set(app, "detailReaders", 0);
    Reflect.set(app, "handback", null);
    app.status = null; app.busy = null;
    listing.wait = listing.entered = listing.fail = undefined;
    usb.down = false;
  };
  const recovered = () => {
    assert.equal(app.dev, null, "ADB is let go");
    assert.ok(app.link, "the control link is open again");
    assert.notEqual(app.g?.via, "adb");
  };
  const reading = (impl: () => Promise<null>) => Reflect.set(app, "installedSnapshot", impl);
  t.after(() => Reflect.deleteProperty(app, "installedSnapshot"));

  await t.test("a read that succeeds", async () => {
    noLink();
    let during: unknown;
    reading(async () => { during = app.dev; return null; });
    assert.equal(await app.detailSnapshot(), null);
    assert.ok(during, "the read ran over the ADB that was taken");
    assert.equal(gate.adb[0].closes, 1);
    recovered();
  });

  await t.test("a read that fails", async () => {
    noLink();
    reading(async () => { throw new Error("ADB read failed"); });
    await assert.rejects(app.detailSnapshot(), /ADB read failed/);
    assert.equal(gate.adb[0].closes, 1);
    recovered();
  });

  await t.test("a page left while ADB is being taken", async () => {
    noLink();
    const release = Promise.withResolvers<void>();
    gate.wait = release.promise;
    reading(async () => { throw new Error("must not read after the page was left"); });
    const controller = new AbortController();
    const pending = app.detailSnapshot(controller.signal);
    const settled = assert.rejects(pending, { name: "AbortError" });
    controller.abort();
    release.resolve();
    await settled;
    assert.equal(gate.adb[0].closes, 1, "the ADB that arrived late is released");
    recovered();
  });

  await t.test("a page that was already left never takes ADB", async () => {
    noLink();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(app.detailSnapshot(controller.signal), { name: "AbortError" });
    assert.equal(gate.connects, 0);
    assert.equal(app.dev, null);
  });

  await t.test("ADB goes back only after the last of two pages stopped reading", async () => {
    noLink();
    const first = Promise.withResolvers<null>();
    const entered = Promise.withResolvers<void>();
    let calls = 0;
    reading(async () => {
      if (++calls > 1) return null;
      entered.resolve();
      return first.promise;
    });
    const slow = app.detailSnapshot();
    await entered.promise;
    assert.equal(await app.detailSnapshot(), null);
    assert.ok(app.dev, "still held for the first page");
    first.resolve(null);
    await slow;
    assert.equal(gate.connects, 1);
    assert.equal(gate.adb[0].closes, 1);
    recovered();
  });

  const overlapping = async (linkBack: boolean) => {
    noLink();
    usb.down = !linkBack;
    const cleanup = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    listing.wait = cleanup.promise;
    listing.entered = reached.resolve;
    let readB = 0, seen: { dev: Adb | null; via?: string; closes?: number } | undefined, first = true;
    reading(async () => {
      if (first) { first = false; return null; }
      readB++;
      seen = { dev: app.dev as unknown as Adb | null, via: app.g?.via, closes: (app.dev as unknown as Adb | null)?.closes };
      return null;
    });
    const a = app.detailSnapshot();
    await reached.promise;
    assert.equal(gate.adb[0].closes, 0, "the hand-back has not closed anything yet");
    const b = app.detailSnapshot();
    // B has to wait: it neither connects nor reads while the hand-back is pending
    assert.equal(await Promise.race([b.then(() => "done"), Promise.resolve("waiting")]), "waiting");
    assert.equal(gate.connects, 1);
    assert.equal(readB, 0);
    cleanup.resolve();
    assert.equal(await a, null);
    assert.equal(await b, null);
    assert.equal(gate.adb[0].closes, 1, "A's hand-back closed A's connection, once");
    assert.equal(readB, 1);
    return seen!;
  };

  await t.test("a reader that starts while ADB is being handed back waits, then reads over the control link that came back", async () => {
    const seen = await overlapping(true);
    assert.equal(gate.connects, 1, "no second ADB: the link is up again");
    assert.equal(seen.dev, null);
    assert.notEqual(seen.via, "adb");
    recovered();
  });

  await t.test("a reader that starts while ADB is being handed back waits, then reads on an ADB connection of its own", async () => {
    const seen = await overlapping(false);
    assert.equal(gate.connects, 2, "B took a connection of its own");
    assert.equal(seen.dev, gate.adb[1]);
    assert.equal(seen.closes, 0, "B read on a connection that was open");
    assert.equal(gate.adb[1].closes, 1, "and it went back once, after B's read");
    assert.equal(app.dev, null);
    app.disconnected = true;
    usb.down = false;
  });

  await t.test("a page left while it waits for the hand-back reads nothing and takes no ADB", async () => {
    noLink();
    const cleanup = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    listing.wait = cleanup.promise;
    listing.entered = reached.resolve;
    reading(async () => null);
    const a = app.detailSnapshot();
    await reached.promise;
    const controller = new AbortController();
    const b = assert.rejects(app.detailSnapshot(controller.signal), { name: "AbortError" });
    controller.abort();
    cleanup.resolve();
    await b;
    await a;
    assert.equal(gate.connects, 1);
    assert.equal(gate.adb[0].closes, 1);
    recovered();
  });

  await t.test("a hand-back that fails is logged, keeps the ADB ours, and a later attempt hands it back", async () => {
    noLink();
    listing.fail = new Error("USB listing failed");
    let reads = 0;
    reading(async () => { reads++; return null; });
    assert.equal(await app.detailSnapshot(), null, "the read itself succeeded");
    assert.ok(app.lines.some((line) => /handing ADB back failed: USB listing failed/.test(line)));
    assert.ok(app.dev, "the ADB is still held");
    assert.equal(gate.adb[0].closes, 0);
    // a later read finds the ADB (not taken by it) and still hands it back at its end
    assert.equal(await app.detailSnapshot(), null);
    assert.equal(reads, 2);
    assert.equal(gate.connects, 1);
    assert.equal(gate.adb[0].closes, 1, "the retry released it");
    recovered();
  });

  await t.test("after a failed hand-back, leaving the marketplace page releases the ADB", async () => {
    noLink();
    listing.fail = new Error("USB listing failed");
    reading(async () => null);
    await app.detailSnapshot();
    assert.ok(app.dev);
    await app.releaseMarketplace();
    assert.equal(gate.adb[0].closes, 1);
    recovered();
  });

  t.after(() => Reflect.deleteProperty(app, "withAdb"));

  await t.test("Stop that arrives during the listing wait waits for the hand-back, then uses a valid device", async () => {
    noLink();
    const wait = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    listing.wait = wait.promise;
    listing.entered = reached.resolve;
    reading(async () => null);
    const used: { closes?: number; dev?: unknown }[] = [];
    Reflect.set(app, "withAdb", async () => { used.push({ closes: (app.dev as unknown as Adb | null)?.closes, dev: app.dev }); });
    const read = app.detailSnapshot();
    await reached.promise;
    const stop = app.stop();
    assert.equal(await Promise.race([stop.then(() => "done"), Promise.resolve("waiting")]), "waiting");
    assert.equal(app.busy, null, "Stop has not started: the device is not shared with the hand-back");
    assert.equal(used.length, 0);
    wait.resolve();
    await read;
    await stop;
    assert.equal(gate.adb[0].closes, 1, "the hand-back finished first");
    assert.equal(used.length, 1);
    assert.equal(used[0].closes ?? 0, 0, "Stop ran over a device that was not closed");
    assert.ok(app.link, "the control link was back for Stop");
    assert.equal(app.busy, null);
  });

  await t.test("whatever takes the device during the listing wait, the hand-back rechecks and closes nothing", async () => {
    noLink();
    const wait = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    listing.wait = wait.promise;
    listing.entered = reached.resolve;
    reading(async () => null);
    const read = app.detailSnapshot();
    await reached.promise;
    app.busy = "taken without the guard";
    wait.resolve();
    await read;
    assert.equal(gate.adb[0].closes, 0, "the device another operation took was not closed");
    assert.ok(app.dev, "and stays ours");
    app.busy = null;
    await app.releaseMarketplace();
    assert.equal(gate.adb[0].closes, 1, "released once nothing uses it");
    recovered();
  });

  await t.test("a hand-back that finds Stop already running leaves the device alone until Stop is done", async () => {
    noLink();
    const working = Promise.withResolvers<void>();
    const inside = Promise.withResolvers<void>();
    reading(async () => null);
    // the marketplace page's ADB, then Stop starts using it
    await app.ensureGoggles();
    assert.ok(app.dev);
    const dev = gate.adb[0];
    let during: number | undefined;
    Reflect.set(app, "withAdb", async () => { inside.resolve(); await working.promise; during = dev.closes; });
    const stop = app.stop();
    await inside.promise;
    assert.equal(app.busy, "Stopping");
    await app.releaseMarketplace();
    assert.equal(dev.closes, 0, "the hand-back did not close a device Stop is using");
    assert.ok(app.dev, "and the ADB is still ours");
    working.resolve();
    await stop;
    assert.equal(during, 0, "Stop's device stayed open");
    // Stop's end repeats the hand-back that had to wait
    await app.releaseMarketplace();
    assert.equal(dev.closes, 1);
    recovered();
  });

  await t.test("an operation that ends while a details read still uses the shared ADB leaves it open until that read ends", async () => {
    noLink();
    Reflect.deleteProperty(app, "withAdb");   // the real withAdb: earlier tests replaced it on the instance
    const inRead = Promise.withResolvers<void>();
    const finishRead = Promise.withResolvers<null>();
    reading(async () => { inRead.resolve(); return finishRead.promise; });
    const controller = new AbortController();
    const read = app.detailSnapshot(controller.signal);
    const readEnded = read.then(() => "ended", (error: Error) => error.name);
    await inRead.promise;
    assert.ok(app.dev, "the read holds the ADB");
    await app.stop();   // the real operation, over the device the read shares
    assert.equal(app.busy, null);
    assert.equal(gate.adb[0].closes, 0, "the operation did not close the connection the read is using");
    assert.ok(app.dev, "the ADB is still held");
    assert.equal(app.link, null, "and the control link was not opened over it");
    // the page is left: the read ends, it is the last user, and it hands the ADB back
    finishRead.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    assert.equal(await readEnded, "AbortError");
    assert.equal(gate.adb[0].closes, 1, "the last reader handed it back");
    assert.equal(gate.connects, 1);
    recovered();
  });

  await t.test("an operation that connects its own ADB while a read waits hands it back at the end of the last user", async () => {
    noLink();
    Reflect.deleteProperty(app, "withAdb");
    reading(async () => null);
    await app.stop();
    assert.equal(gate.adb[0].closes, 1, "an operation's own ADB goes back when nothing else uses it");
    recovered();
  });

  await t.test("a close that fails keeps the ADB ours, opens no link, and a later attempt closes and releases it", async () => {
    noLink();
    gate.closeFails = 1;
    reading(async () => null);
    assert.equal(await app.detailSnapshot(), null, "the snapshot result survives the failed hand-back");
    assert.ok(app.lines.some((line) => /handing ADB back failed: ADB close failed/.test(line)));
    assert.equal(gate.adb[0].closes, 1);
    assert.ok(app.dev, "the connection was not closed, so it is still ours");
    assert.equal(app.link, null, "the control link was not opened as if ADB had been released");
    assert.equal(app.g?.via, "adb");
    assert.equal(Reflect.get(app, "marketplaceAdb"), true);
    assert.equal(Reflect.get(app, "detailAdb"), true);
    await app.releaseMarketplace();
    assert.equal(gate.adb[0].closes, 2, "the retry closed it");
    recovered();
    assert.equal(Reflect.get(app, "marketplaceAdb"), false);
    assert.equal(Reflect.get(app, "detailAdb"), false);
  });

  /** the control link is up and Developer mode holds an ADB connection (a detail read or a step may share it) */
  const devModeOn = () => {
    noLink();
    const adb = new Adb(usb);
    app.devMode = true;
    Reflect.set(app, "dev", adb);
    Reflect.set(app, "link", usb.fixtureLink);
    Reflect.set(app, "g", { via: "link" });
    return adb;
  };
  const guard = (label: string, fn: () => Promise<void>): Promise<void> => Reflect.get(app, "guard").call(app, label, fn);
  const waiting = async (promise: Promise<unknown>) => await Promise.race([promise.then(() => "done"), Promise.resolve("waiting")]) === "waiting";

  await t.test("Developer mode switched off during a running operation closes nothing until it ends, then hands back", async () => {
    const adb = devModeOn();
    const inside = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const op = guard("Op", async () => { inside.resolve(); await finish.promise; });
    await inside.promise;
    app.setDevMode(false);
    await Reflect.get(app, "handback");
    assert.equal(adb.closes, 0, "the running operation still uses the device");
    assert.equal(app.dev as unknown, adb);
    finish.resolve();
    await op;
    await app.releaseMarketplace();
    assert.equal(adb.closes, 1, "the operation, ending last, repeated the hand-back");
    recovered();
  });

  await t.test("Developer mode switched off during a details read closes nothing until the last reader ends", async () => {
    const adb = devModeOn();
    const inRead = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<null>();
    reading(async () => { inRead.resolve(); return finish.promise; });
    const read = app.detailSnapshot();
    await inRead.promise;
    app.setDevMode(false);
    await Reflect.get(app, "handback");
    assert.equal(adb.closes, 0);
    finish.resolve(null);
    await read;
    assert.equal(adb.closes, 1, "the reader, ending last, handed it back");
    recovered();
  });

  await t.test("operations and readers that start while Developer mode's ADB is being handed back wait for it", async () => {
    const adb = devModeOn();
    const closing = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    gate.closeWait = closing.promise;
    gate.closeEntered = reached.resolve;
    reading(async () => null);
    app.setDevMode(false);
    await reached.promise;
    const ran: unknown[] = [];
    const op = guard("Op", async () => { ran.push(app.dev); });
    const read = app.detailSnapshot();
    assert.ok(await waiting(op) && await waiting(read), "neither started");
    assert.equal(app.busy, null);
    assert.equal(ran.length, 0);
    closing.resolve();
    await op;
    await read;
    assert.deepEqual(ran, [null], "the operation ran once ADB was handed back");
    assert.equal(adb.closes, 1);
    assert.equal(gate.connects, 0, "the reader used the control link that came back");
  });

  await t.test("a failed close of Developer mode's ADB keeps it ours and a later attempt retries", async () => {
    const adb = devModeOn();
    gate.closeFails = 1;
    app.setDevMode(false);
    await Reflect.get(app, "handback");
    assert.equal(adb.closes, 1);
    assert.equal(app.dev as unknown, adb, "still ours");
    assert.equal(app.link, usb.fixtureLink, "the control link was not reopened over a connection that stays");
    assert.ok(app.lines.some((line) => /handing ADB back failed: ADB close failed/.test(line)));
    await app.releaseMarketplace();
    assert.equal(adb.closes, 2);
    recovered();
  });

  await t.test("Developer mode switched on shares an ADB connection that is being taken", async () => {
    noLink();
    Reflect.set(app, "link", usb.fixtureLink);
    Reflect.set(app, "g", { via: "link" });
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    const step = guard("Step", () => Reflect.get(app, "withAdb").call(app, async () => {}));
    assert.equal(gate.connects, 1);
    app.setDevMode(true);
    await Promise.resolve();
    assert.equal(gate.connects, 1, "one claim of the USB device");
    connecting.resolve();
    await step;
    await Reflect.get(app, "handback");
    assert.equal(gate.adb.length, 1);
    assert.equal(app.dev as unknown, gate.adb[0], "Developer mode keeps the connection");
    assert.equal(gate.adb[0].closes, 0);
  });

  await t.test("readers that arrive while ADB is being taken share one connection, and the last hands it back", async () => {
    noLink();
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    const seen: unknown[] = [];
    reading(async () => { seen.push(app.dev); return null; });
    const first = app.detailSnapshot();
    const second = app.detailSnapshot();
    assert.equal(gate.connects, 1, "the second reader joined the connection under way");
    connecting.resolve();
    await Promise.all([first, second]);
    assert.equal(gate.connects, 1);
    assert.equal(gate.adb.length, 1);
    assert.deepEqual(seen, [gate.adb[0], gate.adb[0]]);
    assert.equal(gate.adb[0].closes, 1);
    recovered();
  });

  await t.test("one of two overlapping readers is cancelled: the other keeps the connection until it ends", async () => {
    noLink();
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    const finish = Promise.withResolvers<null>();
    const reached = Promise.withResolvers<void>();
    const closesDuringRead: number[] = [];
    reading(async () => { reached.resolve(); const done = await finish.promise; closesDuringRead.push(gate.adb[0].closes); return done; });
    const gone = new AbortController();
    const cancelled = app.detailSnapshot(gone.signal).then(() => "read", (e: Error) => e.name);
    const kept = app.detailSnapshot();
    assert.equal(gate.connects, 1);
    gone.abort();
    connecting.resolve();
    assert.equal(await cancelled, "AbortError");
    await reached.promise;
    assert.equal(gate.adb[0].closes, 0, "the surviving reader still uses it");
    finish.resolve(null);
    assert.equal(await kept, null);
    assert.deepEqual(closesDuringRead, [0]);
    assert.equal(gate.adb[0].closes, 1);
    assert.equal(gate.connects, 1);
    recovered();
  });

  await t.test("both overlapping readers cancelled: the one connection is handed back after the last", async () => {
    noLink();
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    reading(async () => { throw new Error("must not read after the page was left"); });
    const one = new AbortController(), two = new AbortController();
    const first = app.detailSnapshot(one.signal).then(() => "read", (e: Error) => e.name);
    const second = app.detailSnapshot(two.signal).then(() => "read", (e: Error) => e.name);
    one.abort(); two.abort();
    connecting.resolve();
    assert.deepEqual(await Promise.all([first, second]), ["AbortError", "AbortError"]);
    assert.equal(gate.connects, 1);
    assert.equal(gate.adb[0].closes, 1);
    recovered();
  });

  await t.test("a failed connection under way fails its readers and is not remembered", async () => {
    noLink();
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    gate.fail = new Error("claim failed");
    reading(async () => null);
    const first = app.detailSnapshot();
    const second = app.detailSnapshot();
    const failures = Promise.allSettled([first, second]);
    connecting.resolve();
    const [a, b] = await failures;
    assert.ok(a.status === "rejected" && b.status === "rejected");
    assert.equal(gate.connects, 1);
    gate.wait = undefined;
    assert.equal(await app.detailSnapshot(), null, "the next reader connects again");
    assert.equal(gate.connects, 2);
    recovered();
  });

  await t.test("overlapping reports share one connection: the first to finish closes nothing, the last hands it back", async () => {
    noLink();
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    const firstDone = Promise.withResolvers<string>(), secondDone = Promise.withResolvers<string>();
    const inFirst = Promise.withResolvers<void>(), inSecond = Promise.withResolvers<void>();
    const first = app.adb(async (dev) => { inFirst.resolve(); return `first ${await firstDone.promise} ${(dev as unknown as Adb).closes}`; });
    const second = app.adb(async (dev) => { inSecond.resolve(); return `second ${await secondDone.promise} ${(dev as unknown as Adb).closes}`; });
    connecting.resolve();
    await Promise.all([inFirst.promise, inSecond.promise]);
    assert.equal(gate.connects, 1, "both reports share the one connection");
    firstDone.resolve("a");
    assert.equal(await first, "first a 0", "the result is passed through");
    await Reflect.get(app, "handback");
    assert.equal(gate.adb[0].closes, 0, "the second report still uses the device");
    assert.ok(app.dev);
    secondDone.resolve("b");
    assert.equal(await second, "second b 0");
    assert.equal(gate.adb[0].closes, 1, "the last report handed it back");
    recovered();
    assert.equal(Reflect.get(app, "adbUsers"), 0);
  });

  await t.test("a report whose ADB cannot be taken leaks no user, and its error is the caller's", async () => {
    noLink();
    gate.fail = new Error("claim failed");
    await assert.rejects(app.adb(async () => "never"), /claim failed/);
    assert.equal(Reflect.get(app, "adbUsers"), 0);
    assert.equal(await app.adb(async () => "ok"), "ok", "the next report connects again");
    assert.equal(gate.connects, 2);
    recovered();
  });

  await t.test("a report whose function throws hands back and rethrows", async () => {
    noLink();
    await assert.rejects(app.adb(async () => { throw new Error("report failed"); }), /report failed/);
    assert.equal(gate.adb[0].closes, 1);
    assert.equal(Reflect.get(app, "adbUsers"), 0);
    recovered();
  });

  await t.test("Developer mode switched off during a report closes nothing until the report ends", async () => {
    const adb = devModeOn();
    const inside = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    const report = app.adb(async (dev) => { inside.resolve(); return `${await finish.promise} ${(dev as unknown as Adb).closes}`; });
    await inside.promise;
    assert.equal(app.busy, null, "a report is not a guarded operation");
    app.setDevMode(false);
    await Reflect.get(app, "handback");
    assert.equal(adb.closes, 0);
    finish.resolve("done");
    assert.equal(await report, "done 0");
    assert.equal(adb.closes, 1, "the report, ending last, repeated the hand-back although withAdb itself left the device alone");
    recovered();
  });

  await t.test("a report that starts during a hand-back waits for it", async () => {
    const adb = devModeOn();
    const closing = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    gate.closeWait = closing.promise;
    gate.closeEntered = reached.resolve;
    app.setDevMode(false);
    await reached.promise;
    let ran = false;
    const report = app.adb(async () => { ran = true; });
    assert.ok(await waiting(report));
    assert.equal(ran, false);
    closing.resolve();
    await report;
    assert.equal(adb.closes, 1);
    assert.equal(gate.connects, 1, "it connected afresh once the old one was closed");
    assert.equal(gate.adb[0].closes, 1);
  });

  await t.test("the link drops while Developer mode takes ADB and a reader joins: one connection, read over it, kept by Developer mode", async () => {
    noLink();
    Reflect.set(app, "link", usb.fixtureLink);
    Reflect.set(app, "g", { via: "link" });
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    app.setDevMode(true);   // keepAdb starts the acquisition
    await Promise.resolve();
    // the control link goes away meanwhile (what linkGone leaves with no ADB yet), then a reader joins the acquisition
    Reflect.set(app, "link", null);
    Reflect.set(app, "g", null);
    const seen: unknown[] = [];
    reading(async () => { seen.push(app.dev); return null; });
    const read = app.detailSnapshot();
    assert.equal(gate.connects, 1, "the reader joined the acquisition");
    connecting.resolve();
    assert.equal(await read, null);
    assert.equal(gate.connects, 1, "no second acquisition");
    assert.deepEqual(seen, [gate.adb[0]], "read over the shared connection");
    assert.equal(app.g?.via, "adb", "the goggles are reached through it");
    assert.equal(app.dev as unknown, gate.adb[0]);
    assert.equal(gate.adb[0].closes, 0, "Developer mode keeps it");
  });

  await t.test("Developer mode switched off again before its connection arrives and a reader joined: the connection is handed back once", async () => {
    noLink();
    Reflect.set(app, "link", usb.fixtureLink);
    Reflect.set(app, "g", { via: "link" });
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    const first = Reflect.get(app, "keepAdb");
    app.devMode = true;
    const keeping = first.call(app) as Promise<void>;
    await Promise.resolve();
    app.devMode = false;   // switched off again before the connection arrives
    Reflect.set(app, "link", null);
    Reflect.set(app, "g", null);
    reading(async () => null);
    const read = app.detailSnapshot();
    connecting.resolve();
    await Promise.all([keeping, read]);
    await Reflect.get(app, "handback");
    assert.equal(gate.connects, 1);
    assert.equal(gate.adb[0].closes, 1, "nobody wants it any more: handed back once, not leaked");
    recovered();
  });

  await t.test("the link comes up while ADB is being taken for a reader: the shared connection is kept tracked, then handed back", async () => {
    noLink();
    const connecting = Promise.withResolvers<void>();
    gate.wait = connecting.promise;
    const during: number[] = [];
    reading(async () => { during.push(gate.adb[0].closes); return null; });
    const first = app.detailSnapshot();
    const second = app.detailSnapshot();
    Reflect.set(app, "link", usb.fixtureLink);
    Reflect.set(app, "g", { via: "link" });
    connecting.resolve();
    await Promise.all([first, second]);
    assert.equal(gate.connects, 1);
    assert.deepEqual(during, [0, 0], "neither read saw its device closed");
    assert.equal(gate.adb[0].closes, 1, "kept tracked, then handed back by the last reader");
    assert.equal(app.dev, null);
  });

  await t.test("a report that finishes while Stop still runs over the shared ADB closes nothing; Stop's end hands back", async () => {
    noLink();
    Reflect.deleteProperty(app, "withAdb");
    const inReport = Promise.withResolvers<void>(), endReport = Promise.withResolvers<string>();
    const report = app.adb(async () => { inReport.resolve(); return endReport.promise; });
    await inReport.promise;
    const stopping = Promise.withResolvers<void>(), endStop = Promise.withResolvers<void>();
    gate.shWait = endStop.promise;
    gate.shEntered = stopping.resolve;
    const stop = app.stop();
    await stopping.promise;
    assert.equal(app.busy, "Stopping");
    assert.equal(gate.connects, 1, "Stop shares the report's connection");
    endReport.resolve("report");
    assert.equal(await report, "report");
    await Reflect.get(app, "handback");
    assert.equal(gate.adb[0].closes, 0, "the report's cleanup left the device to Stop");
    assert.ok(app.dev);
    endStop.resolve();
    await stop;
    assert.equal(gate.adb[0].closes, 1, "Stop, ending last, handed it back");
    assert.equal(app.busy, null);
    recovered();
  });

  await t.test("Stop that finishes while a report still runs closes nothing; the report's end hands back", async () => {
    noLink();
    Reflect.deleteProperty(app, "withAdb");
    const inReport = Promise.withResolvers<void>(), endReport = Promise.withResolvers<string>();
    const report = app.adb(async () => { inReport.resolve(); return endReport.promise; });
    await inReport.promise;
    await app.stop();
    assert.equal(app.busy, null);
    assert.equal(gate.adb[0].closes, 0, "the report still uses the device");
    assert.ok(app.dev);
    endReport.resolve("report");
    assert.equal(await report, "report");
    assert.equal(gate.adb[0].closes, 1, "the report, ending last, handed it back");
    recovered();
  });

  await t.test("with a way to the goggles up, ADB is not taken", async () => {
    noLink();
    const link = new Link();
    app.link = link as never;
    app.g = { via: "link" } as never;
    reading(async () => null);
    await app.detailSnapshot();
    assert.equal(gate.connects, 0);
    assert.equal(app.link, link as never);
  });
});
