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

test("collectRecovery builds a complete read-only ZIP with redactions and tail truncation", async () => {
  const base = tmpDir("recovery-");
  try {
    const root = mkdtempSync(join(base, "g-"));
    mkdirSync(join(root, "vendor/tinkerglass/v0.5.0-abcd1234"), { recursive: true });
    mkdirSync(join(root, "vendor/lib64"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/log"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/state"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/config"), { recursive: true });
    mkdirSync(join(root, "data/tinkerglass/run/pcdisplay"), { recursive: true });
    mkdirSync(join(root, "data/helmi"), { recursive: true });
    mkdirSync(join(root, "blackbox/system/crash_log"), { recursive: true });
    mkdirSync(join(root, "blackbox/flight0100"), { recursive: true });
    mkdirSync(join(root, "cache/upgrade_test"), { recursive: true });

    writeFileSync(join(root, "vendor/default.prop"), "ro.vndk.version=28\n");
    writeFileSync(join(root, "vendor/lib64/gps.default.so"), "stock");
    writeFileSync(join(root, "vendor/tinkerglass/boot.rc"), "service tinkerglass_boot\n");
    writeFileSync(join(root, "vendor/tinkerglass/v0.5.0-abcd1234/index"), "version 0.5.0\n");
    symlinkSync("v0.5.0-abcd1234", join(root, "vendor/tinkerglass/current"));

    writeFileSync(join(root, "data/tinkerglass/log/tinkerglass.log"), "2026-12-21 I tgd[1] ok\n");
    writeFileSync(join(root, "data/tinkerglass/state/armed"), "");
    writeFileSync(join(root, "data/tinkerglass/state/attempts"), "0\n");
    writeFileSync(join(root, "data/tinkerglass/state/last_boot"), "ok\n");
    writeFileSync(join(root, "data/tinkerglass/config/network.conf"), "psk=super-secret-password\n");
    writeFileSync(join(root, "data/tinkerglass/run/pcdisplay/bridge.log"), "bridge started\n");

    writeFileSync(join(root, "blackbox/system/lk_log_0.log"), "lk boot ok\n");
    writeFileSync(join(root, "blackbox/system/kmsg.log"), "kernel ok\n");
    writeFileSync(join(root, "blackbox/system/crash_log/crash1.txt"), "crash detail\n");
    writeFileSync(join(root, "blackbox/flight0100/huge.bin"), "must not be pulled");
    // > 2 MiB system.log to verify tail truncation
    const bigLine = "X".repeat(1023) + "\n";
    writeFileSync(join(root, "blackbox/system/system.log"), bigLine.repeat(2200) + "TAIL_MARKER\n");

    writeFileSync(
      join(root, "cache/upgrade_test/UP_INFO_BLK_UP_TEST_SAVED_CMD"),
      "/system/bin/setprop ctl.loadrc /vendor/tinkerglass/boot.rc; /system/bin/setprop dji.x 1; : upgrade_test",
    );

    const before = snapshotTree(root);

    class RecoveryFake extends FakeGoggles {
      override async sh(cmd: string) {
        if (cmd.includes("@@GETPROP")) {
          const fakeGetprop = [
            "[ro.product.device]: [e3t_zv902]",
            "[ro.dji.build.version]: [10.00.67.17]",
            "[ro.serialno]: [SECRET_SERIAL_123]",
            "[ro.boot.serialno]: [SECRET_BOOT_SERIAL]",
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

    const fake = new RecoveryFake(root);
    const res = await collectRecovery(fake, { client: "test 0.5.0", platform: "linux", host: ["started"] });

    // Strictly read-only
    assert.deepEqual(snapshotTree(root), before, "recovery must not create or modify any file on the goggles");
    assert.match(res.filename, /^tinkerglass-recovery-\d{8}-\d{6}\.zip$/);

    const entries = unzipSync(res.zip);
    assert.ok(entries["summary.json"]);
    assert.ok(entries["system/props.txt"]);
    assert.ok(entries["listings/vendor.txt"]);
    assert.ok(entries["listings/data.txt"]);
    assert.ok(entries["listings/blackbox.txt"]);
    assert.ok(entries["listings/cache.txt"]);
    assert.ok(entries["tinkerglass/log/tinkerglass.log"]);
    assert.ok(entries["tinkerglass/run/pcdisplay/bridge.log"]);
    assert.ok(entries["blackbox/lk_log_0.log"]);
    assert.ok(entries["blackbox/kmsg.log"]);
    assert.ok(entries["blackbox/system.log"]);
    assert.ok(entries["blackbox/crash_log/crash1.txt"]);

    // Privacy & exclusions
    assert.ok(!Object.keys(entries).some((k) => k.includes("network.conf")), "must not pull config/*.conf");
    assert.ok(!Object.keys(entries).some((k) => k.includes("flight0100")), "must not pull flight* dirs");
    const propsText = strFromU8(entries["system/props.txt"]);
    assert.match(propsText, /ro\.product\.device/);
    assert.doesNotMatch(propsText, /SECRET_SERIAL|wifimac|AA:BB:CC/);

    // Truncation
    const sysLog = strFromU8(entries["blackbox/system.log"]);
    assert.match(sysLog, /^\[truncated: last \d+ of \d+ bytes\]\n/);
    assert.match(sysLog, /TAIL_MARKER\n$/);
    const sysEntry = res.summary.collected.find((c) => c.archivePath === "blackbox/system.log");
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

    // Verify original network.conf was never even read into archive
    assert.equal(readFileSync(join(root, "data/tinkerglass/config/network.conf"), "utf8"), "psk=super-secret-password\n");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
