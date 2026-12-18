import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import { USB_CLASS, USB_PROTOCOL, USB_SUBCLASS } from "#core/link.ts";

type Gate = { connects: number; wait?: Promise<void>; adb: Adb[] };
class Adb {
  closes = 0;
  permissive = true;
  firmware = undefined;
  constructor(readonly usb: Usb) {}
  async close() { this.closes++; }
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
  fixtureLink = new Link();
}

test("a details page's installed read hands ADB back to the control link", async (t) => {
  const appUrl = new URL("../src/lib/app.svelte.ts", import.meta.url);
  const linkUrl = new URL("../../core/src/link.ts", import.meta.url);
  const moduleUrl = (source: string) => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
  const gate: Gate = { connects: 0, adb: [] };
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
  Object.defineProperty(navigator, "usb", { configurable: true, value: { async getDevices() { return [usb]; }, addEventListener() {} } });
  t.after(() => { Reflect.deleteProperty(navigator, "usb"); Reflect.deleteProperty(globalThis, "__detailGate"); Reflect.deleteProperty(globalThis, "__newAdb"); });
  // dynamic: the resolve/load hooks above must be registered before the module is first loaded
  const { app } = await import("../src/lib/app.svelte.ts");
  const noLink = () => {
    app.link = null; app.g = null; app.dev = null; app.disconnected = false; app.lost = false;
    app.usb = usb as unknown as USBDevice;
    gate.connects = 0; gate.adb.length = 0; gate.wait = undefined;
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
