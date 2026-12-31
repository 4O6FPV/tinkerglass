// The install progress and its time estimate (lib/progress.ts), the firmware warning
// (lib/firmware.ts): measured where possible, unknown when not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { device, firmwareFromBuild, firmwareInfo } from "../../core/src/contract.ts";
import type { SessionProgress } from "../../core/src/session.ts";
import { firmwareWarning } from "../src/lib/firmware.ts";
import { SLOW_S, TYPICAL, bytes, connectEstimate, estimate, formatRemaining, timeline, updateConnectWait, uploadRate } from "../src/lib/progress.ts";

const ALL = ["check", "prepare", "upload", "commit", "start", "health"] as const;
const H = device.limits.health_check_s, SETTLE = device.limits.ui_settle_s;
const sess = (p: Partial<SessionProgress>): SessionProgress => ({ phase: "starting", status: null, uiAgeMs: null, settleLeftMs: null, ...p });

test("before the upload is measured, the time left is unknown (no made-up speed)", () => {
  const t = timeline([...ALL], 0, { totalHint: 400_000 });
  t.step = "check";
  const e = estimate(t, 1000);
  assert.equal(e.remainingS, null);
  assert.equal(e.states.check, "now");
  assert.equal(e.states.health, "todo");
  assert.equal(e.fraction, 0);
});

test("an earlier upload's speed gives an estimate from the start", () => {
  const t = timeline([...ALL], 0, { totalHint: 400_000, priorRate: 200_000 });
  t.step = "check";
  const e = estimate(t, 1000);
  // check (3 - 1 s) + prepare + 2 s upload + commit + start + health + finish
  assert.equal(e.remainingS, 2 + TYPICAL.prepare + 2 + TYPICAL.commit + TYPICAL.start + H + 1 + TYPICAL.finish);
});

test("upload: time from measured bytes per second", () => {
  const t = timeline([...ALL], 0);
  t.step = "upload"; t.stepAt = 4000;
  t.upload = { done: 100_000, total: 1_000_000, firstAt: 4000, firstDone: 0 };
  assert.equal(uploadRate(t, 4200), null, "too early to tell");
  t.upload.done = 500_000;
  assert.equal(uploadRate(t, 5000), 500_000);
  const e = estimate(t, 5000);
  assert.equal(e.states.upload, "now");
  assert.match(e.detail!, /500 KB of 1\.0 MB · 500 KB\/s/);
  assert.equal(e.remainingS, 1 + TYPICAL.commit + TYPICAL.start + H + 1 + TYPICAL.finish);
});

test("start: the stock UI's settle wait counts once a session was stopped, and as tgd logs it", () => {
  const t = timeline([...ALL], 0, { stoppedAt: 10_000 });
  t.step = "commit"; t.stepAt = 12_000;
  const before = estimate(t, 12_000).remainingS!;
  const without = estimate({ ...t, stoppedAt: null }, 12_000).remainingS!;
  assert.equal(before - without, SETTLE - 2, "the rest of ui_settle_s after the stop");
  // the core's "health" step begins when tgd detached; while tgd still stops the stock UI it is shown as "start"
  t.step = "health"; t.stepAt = 14_000;
  t.session = sess({ phase: "stopping", settleLeftMs: 9000 }); t.sessionAt = 14_000;
  const e = estimate(t, 15_000);
  assert.equal(e.current, "start");
  assert.equal(e.states.start, "now");
  assert.match(e.detail!, /: 8 s to settle/);
});

test("health: from the modded UI's age to health_check_s; the early report says running", () => {
  const t = timeline(["start", "health"], 0);
  t.step = "health"; t.stepAt = 1000;
  t.session = sess({ phase: "starting", uiAgeMs: 5000 }); t.sessionAt = 6000;
  const e = estimate(t, 6000);
  assert.equal(e.current, "health");
  assert.equal(e.remainingS, H - 5 + 1 + TYPICAL.finish);
  assert.equal(e.runningEarly, false);
  t.session = sess({ phase: "running", uiAgeMs: 11_000 }); t.sessionAt = 12_000;
  const r = estimate(t, 13_000);
  assert.equal(r.runningEarly, true);
  assert.match(r.detail!, new RegExp(`final check in ${H - 12 + 1} s`));
  assert.ok(r.fraction > e.fraction);
});

test("formatting", () => {
  assert.equal(formatRemaining(null), null);
  assert.equal(formatRemaining(0.2), "1 s");
  assert.equal(formatRemaining(42.4), "42 s");
  assert.equal(formatRemaining(80), "1 min 20 s");
  assert.equal(formatRemaining(120), "2 min");
  assert.equal(bytes(420), "1 KB");
  assert.equal(bytes(840_000), "840 KB");
  assert.equal(bytes(3_200_000), "3.2 MB");
});

test("firmware warning: whenever connected goggles run anything but the tested firmware", () => {
  assert.equal(firmwareWarning(firmwareInfo("01.00.1600"), true), null);
  assert.match(firmwareWarning(firmwareInfo("01.00.1500"), true)!.title, /Untested firmware 01\.00\.1500/);
  const w1700 = firmwareWarning(firmwareInfo("01.00.1700"), true)!;
  assert.match(w1700.title, /Untested firmware 01\.00\.1700/);
  assert.match(w1700.body, /Do not update to 01\.00\.1700 yet/);
  assert.doesNotMatch(w1700.body, /DJI Fly/);
  assert.match(firmwareWarning(firmwareInfo(null), true)!.title, /Unknown firmware/);
  assert.equal(firmwareWarning(firmwareInfo("01.00.1500"), false), null, "not connected: no warning");
  assert.equal(firmwareWarning(null, true), null, "not read yet");
  const n3Old = firmwareWarning(firmwareInfo("01.00.1300", "zv300"), true)!;
  assert.match(n3Old.title, /Untested firmware 01\.00\.1300/);
  assert.match(n3Old.body, /supports firmware 01\.00\.0900 and 01\.00\.1500/);
  assert.equal(n3Old.kind, "untested");
  const n3Previous = firmwareWarning(firmwareInfo("01.00.0900", "zv300"), true)!;
  assert.equal(n3Previous.kind, "old");
  assert.match(n3Previous.title, /New tinkerglass updates will focus on firmware 01\.00\.1500/);
  assert.match(n3Previous.body, /01\.00\.0900 still works .* will focus on firmware 01\.00\.1500/);
  assert.equal(firmwareWarning(firmwareInfo("01.00.0900", "zv300"), false), null, "not connected: no note");
  assert.equal(firmwareWarning(firmwareInfo("01.00.1500", "zv300"), true), null, "the latest is supported");
  const n3Unknown = firmwareWarning(firmwareInfo("01.00.9999", "zv300"), true)!;
  assert.match(n3Unknown.body, /supports firmware 01\.00\.0900/);
  assert.match(n3Unknown.body, /and 01\.00\.1500/);
});

test("a restart (no steps from the core) moves on with the session's phase", () => {
  const t = timeline(["start", "health"], 0, { step: "start", stoppedAt: 0 });
  assert.equal(estimate(t, 1000).current, "start");
  t.session = sess({ phase: "starting", uiAgeMs: 1000 }); t.sessionAt = 17_000;
  const e = estimate(t, 17_000);
  assert.equal(e.current, "health");
  assert.equal(e.states.start, "done");
});

test("firmware from the build: the control link's 'version|display id' resolves like the bare property", () => {
  assert.equal(firmwareFromBuild("10.00.67.17"), "01.00.1600");
  assert.equal(firmwareFromBuild("10.00.67.17|anything"), "01.00.1600");
  assert.equal(firmwareFromBuild("10.00.67.99|anything"), null);
  assert.equal(firmwareFromBuild(""), null, "the entries without a known build match nothing");
});

test("untested and unknown firmware: the 1600 ADB and SELinux values, no boot start", () => {
  for (const [v, status] of [["01.00.0900", "untested"], ["01.00.1500", "untested"], ["01.00.9999", "unknown"]]) {
    const fw = firmwareInfo(v);
    assert.equal(fw.status, status);
    assert.equal(fw.adbCmdId, 100);
    assert.deepEqual(fw.selinuxState, ["0x17b6648", "0x17e6888"]);
    assert.equal(fw.selinuxEnforceOffset, 1);
    assert.equal(fw.bootStart, false);
  }
});

test("a step well past its usual time says so, naming the step; the dangerous write shows tgd's line", () => {
  const t = timeline([...ALL], 0, { totalHint: 400_000, priorRate: 200_000 });
  t.step = "commit";
  t.stepAt = 0;
  assert.equal(estimate(t, (SLOW_S.commit - 1) * 1000).slow, null);
  assert.equal(estimate(t, (SLOW_S.commit + 1) * 1000).slow, "Install is taking longer than expected");
  assert.equal(estimate(t, 1000).writing, false);
  t.writing = true;
  t.detail = "writing v0.4.0 to /vendor";
  const e = estimate(t, 1000);
  assert.equal(e.writing, true);
  assert.equal(e.detail, "writing v0.4.0 to /vendor");
});

test("connect wait: tracks upload progress, counts down up to expected max, then reports elapsed time", () => {
  const up0 = updateConnectWait(null, { phase: "upload", done: 0, total: 20, expectedMaxS: 60 }, 1000);
  const up1 = updateConnectWait(up0, { phase: "upload", done: 10, total: 20, expectedMaxS: 60 }, 2000);
  assert.equal(up1.startedAt, 1000, "same phase keeps start time");
  const upEst = connectEstimate(up1, 2000);
  assert.equal(upEst.fraction, 0.5);
  assert.equal(upEst.slow, false);
  assert.equal(upEst.detail, "Uploading unlock files (10/20) · usually up to 1 min");

  const wait = updateConnectWait(up1, { phase: "wait", expectedMaxS: 60 }, 3000);
  assert.equal(wait.startedAt, 3000, "new phase resets start time");

  const at0 = connectEstimate(wait, 3000);
  assert.equal(at0.slow, false);
  assert.equal(at0.fraction, 0);
  assert.equal(at0.detail, "Waiting for the goggles to switch to ADB · up to 1 min left");

  const at18 = connectEstimate(wait, 21_000);
  assert.equal(at18.slow, false);
  assert.equal(at18.fraction, 0.3);
  assert.equal(at18.detail, "Waiting for the goggles to switch to ADB · up to 42 s left");

  const at59_5 = connectEstimate(wait, 62_500);
  assert.equal(at59_5.slow, false);
  assert.equal(at59_5.fraction, 0.95);
  assert.equal(at59_5.detail, "Waiting for the goggles to switch to ADB · up to 1 s left");

  const at60 = connectEstimate(wait, 63_000);
  assert.equal(at60.slow, true);
  assert.equal(at60.fraction, 0.95);
  assert.equal(at60.detail, "Taking longer than usual (1 min elapsed) — still waiting");

  const at75_3 = connectEstimate(wait, 78_300);
  assert.equal(at75_3.slow, true);
  assert.equal(at75_3.fraction, 0.95);
  assert.equal(at75_3.detail, "Taking longer than usual (1 min 15 s elapsed) — still waiting");
});
