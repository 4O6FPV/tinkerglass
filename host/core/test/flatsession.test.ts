// Flat session control + blackbox service runner tests (fake device/link, no hardware).
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { blackboxServiceFrame, frame } from "../src/duml.ts";
import { flatSessionStatus, setFlatBootDisabled, startFlatSession, stopFlatSession } from "../src/flatsession.ts";
import { blackboxReplyPayload, makeBlackboxServiceRunner, parseDumlFrames } from "../src/n3service.ts";

function fakeDevice() {
  const files = new Map<string, string>();
  let procPids = new Set<number>();
  const commands: string[] = [];
  const dev: Device & { files: Map<string, string>; pids: Set<number>; commands: string[] } = {
    label: "fake-n3", files, pids: procPids, commands,
    async sh(cmd: string): Promise<ShellResult> {
      commands.push(cmd);
      const cat = /^cat '([^']+)' 2>\/dev\/null$/.exec(cmd);
      if (cat) return { out: files.get(cat[1]) ?? "", code: files.has(cat[1]) ? 0 : 1 };
      const alive = /^test -d \/proc\/(\d+)$/.exec(cmd);
      if (alive) return { out: "", code: procPids.has(Number(alive[1])) ? 0 : 1 };
      const touch = /^mkdir -p '([^']+)' && touch '([^']+)'$/.exec(cmd);
      if (touch) { files.set(touch[2], ""); return { out: "", code: 0 }; }
      const rm = /^rm -f '([^']+)'$/.exec(cmd);
      if (rm) { files.delete(rm[1]); return { out: "", code: 0 }; }
      if (/^touch '([^']+)'$/.test(cmd)) { files.set("/data/local/tmp/tg/stop", ""); if (procPids.has(42)) procPids.delete(42); return { out: "", code: 0 }; }
      return { out: "", code: 0 };
    },
    async push() {},
    async pull() { return new Uint8Array(); },
  };
  const runService = async (cmd: string) => {
    commands.push(`SVC ${cmd}`);
    if (cmd.includes("tg_boot.sh")) {
      procPids.add(42);
      files.set("/data/local/tmp/tg/ui.pid", "42\n");
    }
  };
  return { dev, runService };
}

test("startFlatSession launches through dji_services, polls pid and stops via stop file", async () => {
  const fw = firmwareInfo("01.00.0900", "zv300");
  const { dev, runService } = fakeDevice();
  assert.deepEqual(await flatSessionStatus(dev), { running: false, pid: null });
  const st = await startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 200 });
  assert.deepEqual(st, { running: true, pid: 42 });
  assert.ok(dev.commands.some((c) => c.includes("SVC /system/bin/sh /vendor/tg_boot.sh")));
  // already running: does not launch twice
  const before = dev.commands.filter((c) => c.startsWith("SVC ")).length;
  await startFlatSession(dev, fw, runService, { pollMs: 1, timeoutMs: 200 });
  assert.equal(dev.commands.filter((c) => c.startsWith("SVC ")).length, before);
  // stop through the stop file
  assert.equal(await stopFlatSession(dev, { pollMs: 1, timeoutMs: 200 }), true);
  assert.deepEqual(await flatSessionStatus(dev), { running: false, pid: null });
  assert.ok(dev.commands.some((c) => c.startsWith("touch '/data/local/tmp/tg/stop'")));
  assert.equal(await stopFlatSession(dev, { pollMs: 1, timeoutMs: 50 }), false);
  await setFlatBootDisabled(dev, true);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), true);
  await setFlatBootDisabled(dev, false);
  assert.equal(dev.files.has("/data/local/tmp/tg/DISABLED"), false);
});

test("parseDumlFrames and blackboxReplyPayload match the service reply", () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").n3Adb!;
  const req = blackboxServiceFrame("echo hi", 0x1234, n3);
  const reqFrames = parseDumlFrames(req);
  assert.equal(reqFrames.length, 1);
  assert.equal(reqFrames[0].seq, 0x1234);
  assert.equal(reqFrames[0].cmdSet, n3.cmd_set);
  assert.equal(reqFrames[0].cmdId, n3.cmd_id);
  // reply: sender=n3.target, receiver=n3.sender, same seq/set/id, payload [0x00]
  const reply = frame([n3.target, n3.sender, 0x34, 0x12, 0x40, n3.cmd_set, n3.cmd_id, 0x00]);
  const noise = new Uint8Array([1, 2, 3]);
  const blob = new Uint8Array(noise.length + reply.length);
  blob.set(noise); blob.set(reply, noise.length);
  const payload = blackboxReplyPayload(blob, 0x1234, n3);
  assert.deepEqual(Array.from(payload!), [0x00]);
  assert.equal(blackboxReplyPayload(reply, 0x1235, n3), null);
});

test("makeBlackboxServiceRunner matches seq, retries busy and rejects no-handler", async () => {
  const n3 = firmwareInfo("01.00.0900", "zv300").n3Adb!;
  const sent: number[] = [];
  let replyStatus = 0xd7;
  const link = {
    async exchange(f: Uint8Array): Promise<Uint8Array | null> {
      const p = parseDumlFrames(f)[0];
      sent.push(p.seq);
      if (replyStatus === 0xff) return null;
      if (replyStatus === 0xfe) return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0x40, n3.cmd_set, n3.cmd_id, 0xd7]);
      if (replyStatus < 0) return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0x40, n3.cmd_set, n3.cmd_id, 0xe8]);
      return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0x40, n3.cmd_set, n3.cmd_id, replyStatus]);
    },
  };
  const sleeps: number[] = [];
  const run = makeBlackboxServiceRunner(n3, link, { retries: 2, busyDelayMs: 7, sleep: async (ms) => { sleeps.push(ms); } });
  // busy -> busy -> ok
  replyStatus = 0xd7;
  let calls = 0;
  const link2 = { async exchange(f: Uint8Array) { const p = parseDumlFrames(f)[0]; calls++; const st = calls < 3 ? 0xd7 : 0x00; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0x40, n3.cmd_set, n3.cmd_id, st]); } };
  await makeBlackboxServiceRunner(n3, link2, { retries: 3, busyDelayMs: 7, sleep: async (ms) => { sleeps.push(ms); } })("cp a b");
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [7, 7]);
  // e8 accepted (command ran)
  await makeBlackboxServiceRunner(n3, { async exchange(f) { const p = parseDumlFrames(f)[0]; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0x40, n3.cmd_set, n3.cmd_id, 0xe8]); } }, { sleep: async () => {} })("cp a b");
  // e0 throws immediately
  await assert.rejects(() => makeBlackboxServiceRunner(n3, { async exchange(f) { const p = parseDumlFrames(f)[0]; return frame([n3.target, n3.sender, p.seq & 0xff, p.seq >> 8, 0x40, n3.cmd_set, n3.cmd_id, 0xe0]); } }, { sleep: async () => {} })("cp a b"), /no handler/);
  // busy always: retries then throws
  replyStatus = 0xd7;
  await assert.rejects(() => run("cp a b"), /status 0xd7/);
  assert.equal(sent.length, 3);
  // timeout -> null: retries then throws
  replyStatus = 0xff;
  await assert.rejects(() => run("cp a b"), /no reply/);
});
