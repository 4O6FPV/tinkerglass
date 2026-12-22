import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { tmpDir } from "../../leftovers.ts";
import { collectRecovery, type RecoverySummary } from "../src/recovery.ts";
import { FakeGoggles } from "./fake.ts";

function snapshotTree(dir: string, base = dir): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = relative(base, full);
    const st = statSync(full);
    if (st.isDirectory()) Object.assign(out, snapshotTree(full, base));
    else out[rel] = `${st.size}:${st.mtimeMs}`;
  }
  return out;
}

class RecoveryFake extends FakeGoggles {
  override async sh(cmd: string) {
    if (cmd.includes("@@GETPROP")) {
      const fakeGetprop = [
        "[ro.product.device]: [e3t_zv902]",
        "[ro.dji.build.version]: [10.00.67.17]",
        "[ro.serialno]: [TEST_SERIAL_123]",
        "[ro.boot.serialno]: [TEST_BOOT_SERIAL]",
        "[ro.boot.wifimac]: [AA:BB:CC:DD:EE:FF]",
        "[init.svc.dji_glasses]: [running]",
      ].join("\n");
      const escaped = `'${fakeGetprop.replace(/'/g, `'\\''`)}'`;
      return super.sh(
        cmd
          .replace("getprop ro.product.device 2>/dev/null || true", "echo e3t_zv902")
          .replace("getprop ro.dji.build.version 2>/dev/null || true", "echo 10.00.67.17")
          .replace("getprop 2>/dev/null || true", `printf '%s\\n' ${escaped}`),
      );
    }
    const r = spawnSync("sh", ["-c", this.map(cmd)], {
      env: this.shellEnv(),
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 16 << 20,
    });
    return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? -1 };
  }
}

test("collectRecovery builds a broad read-only ZIP with tail truncation and selective exclusions", async () => {
  const base = tmpDir("recovery-");
  try {
    const root = mkdtempSync(join(base, "g-"));
    mkdirSync(join(root, "vendor/tinkerglass/v0.5.0-abcd1234/manifests"), { recursive: true });
    mkdirSync(join(root, "vendor/lib64"), { recursive: true });
    mkdirSync(join(root, "vendor/etc/init"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/log"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/state"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/config"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/run/pcdisplay"), { recursive: true });
    mkdirSync(join(root, "data/helmi/log"), { recursive: true });
    mkdirSync(join(root, "data/tombstones"), { recursive: true });
    mkdirSync(join(root, "blackbox/info"), { recursive: true });
    mkdirSync(join(root, "blackbox/system/crash_log"), { recursive: true });
    mkdirSync(join(root, "blackbox/system/pstore"), { recursive: true });
    mkdirSync(join(root, "blackbox/camera/log"), { recursive: true });
    mkdirSync(join(root, "blackbox/flight0167/sdrs"), { recursive: true });
    mkdirSync(join(root, "blackbox/flight_record"), { recursive: true });
    mkdirSync(join(root, "cache/upgrade_test"), { recursive: true });

    writeFileSync(join(root, "vendor/default.prop"), "ro.vndk.version=28\n");
    writeFileSync(join(root, "vendor/build.prop"), "ro.vendor.build.id=test\n");
    writeFileSync(join(root, "vendor/lib64/gps.default.so"), "stock");
    writeFileSync(join(root, "vendor/etc/init/persist_adb.rc"), "service persist_adb\n");
    writeFileSync(join(root, "vendor/tinkerglass/boot.rc"), "service tinkerglass_boot\n");
    writeFileSync(join(root, "vendor/tinkerglass/v0.5.0-abcd1234/index"), "version 0.5.0\n");
    writeFileSync(join(root, "vendor/tinkerglass/v0.5.0-abcd1234/manifests/demo.json"), '{"id":"demo"}\n');
    symlinkSync("v0.5.0-abcd1234", join(root, "vendor/tinkerglass/current"));

    writeFileSync(join(root, "data/tinkerglass/log/tinkerglass.log"), "2026-12-21 I tgd[1] ok\n");
    writeFileSync(join(root, "data/tinkerglass/state/armed"), "");
    writeFileSync(join(root, "data/tinkerglass/state/attempts"), "0\n");
    writeFileSync(join(root, "data/tinkerglass/state/last_boot"), "ok\n");
    writeFileSync(join(root, "data/tinkerglass/config/network.conf"), "psk=super-secret-password\n");
    writeFileSync(join(root, "data/tinkerglass/run/pcdisplay/bridge.log"), "bridge started\n");
    writeFileSync(join(root, "data/helmi/log/helmid.log"), "helmid started\n");
    writeFileSync(join(root, "data/tombstones/tombstone_00"), "tombstone data\n");

    writeFileSync(join(root, "blackbox/info/boot_list.json"), '{"boot_list":[]}\n');
    writeFileSync(join(root, "blackbox/system/lk_log_0.log"), "lk boot ok\n");
    writeFileSync(join(root, "blackbox/system/kmsg.log"), "kernel ok\n");
    writeFileSync(join(root, "blackbox/system/pstore/console-ramoops-0"), "ramoops data\n");
    writeFileSync(join(root, "blackbox/system/crash_log/crash1.txt"), "crash detail\n");
    writeFileSync(join(root, "blackbox/camera/log/cam.log.1"), "cam ok\n");
    writeFileSync(join(root, "blackbox/flight_latest"), "167");
    writeFileSync(join(root, "blackbox/flight0167/sdrs/SDRUART-0167-01.log"), "sdruart ok\n");
    writeFileSync(join(root, "blackbox/flight0167/sdrs/S2Whole-0167-01.log"), "must not be pulled");
    writeFileSync(join(root, "blackbox/flight_record/DJIFlightRecord_test.txt"), "must not be pulled");

    // > 4 MiB system.log to verify tail truncation
    const bigLine = "X".repeat(1023) + "\n";
    writeFileSync(join(root, "blackbox/system/system.log"), bigLine.repeat(4300) + "TAIL_MARKER\n");

    writeFileSync(
      join(root, "cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD"),
      "/system/bin/setprop ctl.loadrc /vendor/tinkerglass/boot.rc; /system/bin/setprop dji.x 1; : upgrade_test",
    );

    const before = snapshotTree(root);
    const fake = new RecoveryFake(root);
    const res = await collectRecovery(fake, { client: "test 0.5.0", platform: "linux", host: ["started"] });

    // Strictly read-only
    assert.deepEqual(snapshotTree(root), before, "recovery must not create or modify any file on the goggles");
    assert.match(res.filename, /^tinkerglass-recovery-\d{8}-\d{6}\.zip$/);

    const entries = unzipSync(res.zip);
    assert.ok(entries["summary.json"]);
    assert.ok(entries["system/props.txt"]);
    assert.ok(entries["system/vendor-default.prop"]);
    assert.ok(entries["system/vendor-build.prop"]);
    assert.ok(entries["listings/vendor.txt"]);
    assert.ok(entries["listings/data-tinkerglass.txt"]);
    assert.ok(entries["listings/data.txt"]);
    assert.ok(entries["listings/blackbox.txt"]);
    assert.ok(entries["listings/cache.txt"]);
    assert.ok(entries["tinkerglass/log/tinkerglass.log"]);
    assert.ok(entries["tinkerglass/config/network.conf"], "config/*.conf is included in broad recovery");
    assert.ok(entries["tinkerglass/run/pcdisplay/bridge.log"]);
    assert.ok(entries["tinkerglass/current/manifests/demo.json"]);
    assert.ok(entries["other-mods/vendor-etc-init/persist_adb.rc"]);
    assert.ok(entries["other-mods/helmi/log/helmid.log"]);
    assert.ok(entries["android/tombstones/tombstone_00"]);
    assert.ok(entries["blackbox/info/boot_list.json"]);
    assert.ok(entries["blackbox/system/lk_log_0.log"]);
    assert.ok(entries["blackbox/system/kmsg.log"]);
    assert.ok(entries["blackbox/system/pstore/console-ramoops-0"]);
    assert.ok(entries["blackbox/system/crash_log/crash1.txt"]);
    assert.ok(entries["blackbox/system/system.log"]);
    assert.ok(entries["blackbox/camera/cam.log.1"]);
    assert.ok(entries["blackbox/flight-latest/sdrs/SDRUART-0167-01.log"]);

    // Full unfiltered getprop preserved
    const propsText = strFromU8(entries["system/props.txt"]);
    assert.match(propsText, /ro\.product\.device/);
    assert.match(propsText, /TEST_SERIAL_123/);

    // Heavy/private flight telemetry remains excluded
    assert.ok(!Object.keys(entries).some((k) => k.includes("S2Whole")), "must not pull S2Whole logs");
    assert.ok(!Object.keys(entries).some((k) => k.includes("DJIFlightRecord")), "must not pull flight_record");

    // Truncation
    const sysLog = strFromU8(entries["blackbox/system/system.log"]);
    assert.match(sysLog, /^\[truncated: last \d+ of \d+ bytes\]\n/);
    assert.match(sysLog, /TAIL_MARKER\n$/);
    const sysEntry = res.summary.collected.find((c) => c.archivePath === "blackbox/system/system.log");
    assert.equal(sysEntry?.truncated, true);

    // Summary contents
    const summary = JSON.parse(strFromU8(entries["summary.json"])) as RecoverySummary;
    assert.equal(summary.recovery, 1);
    assert.equal(summary.device.platform, "zv902");
    assert.equal(summary.device.firmware, "01.00.1600");
    assert.equal(summary.tinkerglass.installed, true);
    assert.equal(summary.tinkerglass.layout, "versioned");
    assert.equal(summary.tinkerglass.version, "0.5.0");
    assert.equal(summary.tinkerglass.armed, true);
    assert.equal(summary.tinkerglass.bootTrigger, "tinkerglass");
    assert.ok(summary.otherMods.blocking.some((f) => f.mod === "helmi-mod" && f.path === "/data/helmi"));

    assert.equal(readFileSync(join(root, "data/tinkerglass/config/network.conf"), "utf8"), "psk=super-secret-password\n");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("collectRecovery enforces maxTotalBytes and records skipped entries", async () => {
  const base = tmpDir("recovery-budget-");
  try {
    const root = mkdtempSync(join(base, "g-"));
    mkdirSync(join(root, "blackbox/system"), { recursive: true });
    writeFileSync(join(root, "blackbox/system/lk_log_0.log"), "A".repeat(2048));
    writeFileSync(join(root, "blackbox/system/kmsg.log"), "B".repeat(2048));

    const fake = new RecoveryFake(root);
    const res = await collectRecovery(fake, { client: "test 0.5.0", maxTotalBytes: 512 });

    assert.ok(
      res.summary.skipped.some((s) => s.reason === "archive size budget reached"),
      "expected budget skip entries in summary.skipped",
    );
    const entries = unzipSync(res.zip);
    assert.equal(entries["blackbox/system/lk_log_0.log"], undefined);
    assert.equal(entries["blackbox/system/kmsg.log"], undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
