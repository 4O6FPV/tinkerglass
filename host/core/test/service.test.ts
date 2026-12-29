// The dji_services channel fallback from blackbox to sys_perf for unknown N3 firmware.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServiceChannel } from "../src/backend.ts";
import { BlackboxRejected } from "../src/blackbox.ts";
import { openServiceWithFallback } from "../src/service.ts";

function fakeChannel(runImpl: (cmd: string) => Promise<void>) {
  const runs: string[] = [];
  let closes = 0;
  const channel: ServiceChannel = {
    async run(cmd) { runs.push(cmd); await runImpl(cmd); },
    async close() { closes++; },
  };
  return { channel, runs, get closes() { return closes; } };
}

test("a rejected blackbox command retries once through sys_perf and closes blackbox", async () => {
  const blackbox = fakeChannel(async () => { throw new BlackboxRejected(); });
  const sysPerf = fakeChannel(async () => {});
  const logs: string[] = [];
  const channel = await openServiceWithFallback({
    blackbox: async () => blackbox.channel,
    sysPerf: async () => sysPerf.channel,
    log: (s) => logs.push(s),
  });
  await channel.run("id");
  await channel.run("ls");
  assert.deepEqual([blackbox.runs, sysPerf.runs, blackbox.closes], [["id"], ["id", "ls"], 1]);
  await channel.close();
  assert.equal(sysPerf.closes, 1);
  assert.ok(logs.some((line) => /0xd6.*sys_perf/.test(line)));
});

test("a working blackbox channel never opens sys_perf, and other errors propagate", async () => {
  const ok = fakeChannel(async () => {});
  let opened = 0;
  const channel = await openServiceWithFallback({
    blackbox: async () => ok.channel,
    sysPerf: async () => { opened++; return fakeChannel(async () => {}).channel; },
  });
  await channel.run("id");
  assert.equal(opened, 0);
  await channel.close();
  assert.equal(ok.closes, 1);

  const failed = fakeChannel(async () => { throw new Error("busy"); });
  await assert.rejects(openServiceWithFallback({
    blackbox: async () => failed.channel,
    sysPerf: async () => { opened++; return fakeChannel(async () => {}).channel; },
  }).then((c) => c.run("id")), /busy/);
  assert.equal(opened, 0);
});

test("a rejection without a sys_perf config propagates and leaves blackbox to close", async () => {
  const blackbox = fakeChannel(async () => { throw new BlackboxRejected(); });
  const channel = await openServiceWithFallback({ blackbox: async () => blackbox.channel });
  await assert.rejects(channel.run("id"), BlackboxRejected);
  await channel.close();
  assert.equal(blackbox.closes, 1);
});

test("an unlisted channel probes with : at open, and a working blackbox keeps sys_perf closed", async () => {
  const blackbox = fakeChannel(async () => {});
  let opened = 0;
  const channel = await openServiceWithFallback({
    probe: true,
    blackbox: async () => blackbox.channel,
    sysPerf: async () => { opened++; return fakeChannel(async () => {}).channel; },
  });
  assert.deepEqual(blackbox.runs, [":"]);
  assert.equal(opened, 0);
  await channel.run("id");
  assert.deepEqual(blackbox.runs, [":", "id"]);
  await channel.close();
  assert.equal(blackbox.closes, 1);
});

test("probing picks sys_perf at open and rejects before returning if sys_perf cannot open", async () => {
  const blackbox = fakeChannel(async () => { throw new BlackboxRejected(); });
  const sysPerf = fakeChannel(async () => {});
  const channel = await openServiceWithFallback({
    probe: true,
    blackbox: async () => blackbox.channel,
    sysPerf: async () => sysPerf.channel,
  });
  assert.deepEqual([blackbox.runs, sysPerf.runs, blackbox.closes], [[":"], [":"], 1]);
  await channel.close();
  assert.equal(sysPerf.closes, 1);

  const failing = fakeChannel(async () => { throw new BlackboxRejected(); });
  await assert.rejects(openServiceWithFallback({
    probe: true,
    blackbox: async () => failing.channel,
    sysPerf: async () => { throw new Error("sys_perf open failed"); },
  }), /sys_perf open failed/);
  assert.equal(failing.closes, 1, "the rejected blackbox link is closed before the open fails");
});

test("a failed sys_perf open stays failed and never reuses the closed blackbox link", async () => {
  const blackbox = fakeChannel(async () => { throw new BlackboxRejected(); });
  const channel = await openServiceWithFallback({
    blackbox: async () => blackbox.channel,
    sysPerf: async () => { throw new Error("sys_perf open failed"); },
  });
  await assert.rejects(channel.run("id"), /sys_perf open failed/);
  await assert.rejects(channel.run("rollback"), /sys_perf open failed/);
  assert.deepEqual(blackbox.runs, ["id"], "the closed blackbox channel is not called again");
  await channel.close();
  assert.equal(blackbox.closes, 1);
});
