// tgd-shaped status adapter for the flat /vendor backend (Goggles N3).
import assert from "node:assert/strict";
import { test } from "node:test";
import { device, firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { bootTriggerPayload, flatTgdStatus, parseFlatIndex } from "../src/flatsession.ts";
import { AdbGoggles } from "../src/goggles.ts";

const INDEX = `tinkerglass-flat 1
version 0.5.0-dev-abc
id deadbeef
layout vendor_flat
data /data/tinkerglass/current
boot_so /vendor/tg_bootstrap.so
boot_script /vendor/tg_boot.sh
boot_rc /vendor/tg_boot.rc
file data /data/tinkerglass/current/menu 0644 aaa 10
file vendor /vendor/tg_loader.so 0644 bbb 100
file vendor /vendor/tg_analog.so 0644 ccc 200
preload /vendor/tg_loader.so lib/loader.so
preload /vendor/tg_analog.so mods/analog/analog.so
mod core.menu 1.0.0
mod analog 0.6.0
`;

function triggerText(fw: ReturnType<typeof firmwareInfo>, payload = bootTriggerPayload(fw.flat!)): [string, string] {
  return [`upgrade_tag:${device.init.cache_tag_key}\nvalue:0x${payload.length.toString(16)}\n`, payload];
}

function fakeDevice(trigger = true, running = false, disabled = false) {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const files = new Map<string, Uint8Array>();
  files.set("/data/tinkerglass/current/flat.index", new TextEncoder().encode(INDEX));
  if (trigger) {
    const [tag, block] = triggerText(fw);
    files.set("/cache/upgrade_test/upgrade_info", new TextEncoder().encode(tag));
    files.set("/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD", new TextEncoder().encode(block));
  }
  if (running) files.set("/data/local/tmp/tg/ui.pid", new TextEncoder().encode("77\n"));
  if (running) files.set("/data/local/tmp/tg/launch.lock", new Uint8Array());
  if (running) files.set("/data/tinkerglass/run/health", new TextEncoder().encode("pid=77 loaded=2 expected=2 frames=9 t=3\n"));
  const pids = new Set<number>(running ? [77] : []);
  const dev: Device = {
    label: "fake-n3",
    async sh(cmd: string): Promise<ShellResult> {
      const cat = /^cat '([^']+)' 2>(?:\/dev\/null|&1)$/.exec(cmd);
      if (cat) {
        const d = files.get(cat[1]);
        if (d) return { out: new TextDecoder().decode(d), code: 0 };
        return { out: cmd.endsWith("2>&1") ? "cat: No such file or directory\n" : "", code: 1 };
      }
      if (cmd === "cat '/data/tinkerglass/run/crash' 2>/dev/null") return { out: "", code: 1 };
      const ex = /^test -e '([^']+)'$/.exec(cmd);
      if (ex) { const p = ex[1] === "/data/local/tmp/tg/DISABLED" ? disabled : files.has(ex[1]); return { out: "", code: p ? 0 : 1 }; }
      const pd = /^test -d \/proc\/(\d+)$/.exec(cmd);
      if (pd) return { out: "", code: pids.has(Number(pd[1])) ? 0 : 1 };
      return { out: "", code: 0 };
    },
    async push() {},
    async pull(path: string) { const d = files.get(path); if (!d) throw new Error(`no ${path}`); return new Uint8Array(d); },
  };
  return { dev, files };
}

test("parseFlatIndex reads version, id, mods and preloads", () => {
  const info = parseFlatIndex(INDEX);
  assert.ok(info);
  assert.equal(info!.version, "0.5.0-dev-abc");
  assert.equal(info!.id, "deadbeef");
  assert.deepEqual(info!.mods, [{ id: "core.menu", version: "1.0.0", kind: "core" }, { id: "analog", version: "0.6.0", kind: "mod" }]);
  assert.deepEqual(info!.vendor, ["/vendor/tg_loader.so", "/vendor/tg_analog.so"]);
  assert.deepEqual(info!.preload, ["/vendor/tg_loader.so", "/vendor/tg_analog.so"]);
  assert.equal(parseFlatIndex("not an index"), null);
});

test("flatTgdStatus builds tgd-shaped status from flat.index, health and the boot trigger", async () => {
  const f = firmwareInfo("01.00.0900", "zv300");
  const { dev, files } = fakeDevice(true, true, false);
  dev.firmware = f;
  const off = await flatTgdStatus(dev, f);
  assert.deepEqual([off!.armed, off!.boot_trigger, off!.attempts], [false, true, 0], "a planted trigger alone does not turn start at power-on on");
  const state = (name: string, text: string) => files.set(`/data/local/tmp/tg/${name}`, new TextEncoder().encode(text));
  state("BOOT", ""); state("attempts", "1\n"); state("last_boot", "2026-12-18T18:00:00Z failed after 4 s\n");
  const s = await flatTgdStatus(dev, f);
  assert.deepEqual([s!.attempts, s!.attempts_max, s!.last_boot], [1, device.limits.boot_attempts_max, "2026-12-18T18:00:00Z failed after 4 s"]);
  state("attempts", "garbage");
  assert.equal((await flatTgdStatus(dev, f))!.attempts, device.limits.boot_attempts_max, "unreadable: paused");
  assert.ok(s);
  assert.equal(s!.installed, true);
  assert.equal(s!.version, "0.5.0-dev-abc");
  assert.equal(s!.armed, true);
  assert.equal(s!.disabled, false);
  assert.equal(s!.boot_start_installed, true);
  assert.equal(s!.session.running, true);
  assert.equal(s!.session.health, "ok");
  assert.match(s!.session.info!, /pid=77 loaded=2\/2 frames=9/);
  assert.deepEqual(s!.mods!.map((m) => [m.id, m.kind]), [["core.menu", "core"], ["analog", "mod"]]);
  // via AdbGoggles.status
  const s2 = await new AdbGoggles(dev).status();
  assert.equal(s2?.installed, true);
});

test("flatTgdStatus reports disabled/uninstalled and ignores non-flat firmware", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  {
    const { dev, files } = fakeDevice(false, false, true);
    const s = await flatTgdStatus(dev, fw);
    assert.ok(s);
    assert.equal(s!.armed, false);
    assert.equal(s!.disabled, true);
    assert.equal(s!.session.running, false);
    assert.equal(s!.boot_trigger, false, "no trigger files");
    // a damaged/old trigger is not planted
    files.set("/cache/upgrade_test/upgrade_info", new TextEncoder().encode("upgrade_tag:client_saved_cmd_size\nvalue:0x1\n"));
    files.set("/cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD", new TextEncoder().encode("old"));
    assert.equal((await flatTgdStatus(dev, fw))!.boot_trigger, false);
    // an unreadable /cache reports unknown, not absent
    dev.sh = async (cmd) => cmd.startsWith("cat '/cache/") ? { out: "cat: Permission denied\n", code: 1 } : { out: "", code: cmd.includes("mount") ? 0 : 1 };
    assert.equal((await flatTgdStatus(dev, fw))!.boot_trigger, null);
  }
  {
    const { dev, files } = fakeDevice();
    files.delete("/data/tinkerglass/current/flat.index");
    assert.equal(await flatTgdStatus(dev, fw), null);
  }
  {
    const { dev } = fakeDevice();
    const g3 = firmwareInfo("01.00.1600", "zv902");
    dev.firmware = g3;
    assert.equal(await flatTgdStatus(dev, g3), null);
  }
});
