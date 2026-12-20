import { createHash } from "node:crypto";
// A fake goggle for host tests: shell commands run locally with device paths
// mapped into a temp root, tgd is the host build. Good enough to run the real
// install flow (stage, commit, start, health, finalize, rollback).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { firmwareInfo } from "../src/contract.ts";
import type { Device, ShellResult } from "../src/device.ts";
import { fakeEnv } from "../../../device/runtime/tgd/test/hostbuild.ts";

export class FakeGoggles implements Device {
  readonly label = "fake";
  readonly commands: string[] = [];
  /** the kernel's SELinux mode; a stock boot is enforcing, the devmem switch makes it permissive */
  selinux: "Enforcing" | "Permissive" = "Enforcing";
  /** false: a kernel without a known selinux_state address (the devmem switch changes nothing) */
  switchable = true;
  /** the mode at each `runcon` (the switch into the boot domain is denied under enforcing) */
  readonly runconModes: string[] = [];
  /** Android properties returned by `getprop <key>` (defaults to Goggles 3 fw 01.00.1600). */
  props: Record<string, string> = {
    "ro.product.device": "e3t_zv902",
    "ro.product.name": "e3t_zv902",
    "ro.dji.build.version": "10.00.67.17",
  };
  constructor(readonly root: string) {}

  protected env(): NodeJS.ProcessEnv { return fakeEnv(this.root); }

  /** /vendor/x, /data/x, /system/x → <root>/vendor/x … (not /proc, /sys, /dev). */
  map(cmd: string): string {
    return cmd.replace(/(^|[\s'"=(;])\/(vendor|data|system)(?=[/\s'";)]|$)/g, `$1${this.root}/$2`);
  }

  async sh(cmd: string): Promise<ShellResult> {
    this.commands.push(cmd);
    // runcon into the boot domain: refused under enforcing; the host has no such domain, so the
    // command runs without it
    const rc = /(^|\s)runcon \S+ /.exec(cmd);
    if (rc) {
      this.runconModes.push(this.selinux);
      if (this.selinux === "Enforcing") return { out: "runcon: Permission denied\n", code: 1 };
      cmd = cmd.replace(rc[0], rc[1]);
    }
    if (/^getenforce/.test(cmd)) return { out: `${this.selinux}\n`, code: 0 };
    if (/busybox devmem/.test(cmd)) {
      if (this.switchable) this.selinux = "Permissive";
      return { out: "", code: 0 };
    }
    const gp = /^getprop\s+(\S+)$/.exec(cmd.trim());
    if (gp) return { out: `${this.props[gp[1]] ?? ""}\n`, code: 0 };
    if (/^setprop /.test(cmd)) return { out: "", code: 0 };
    // the running tgd is the host build: report what the goggles would, the installed tgd
    if (/^sha256sum \/proc\/\d+\/exe/.test(cmd)) {
      const f = `${this.root}/vendor/tinkerglass/current/bin/tgd`;
      return existsSync(f) ? { out: `${createHash("sha256").update(readFileSync(f)).digest("hex")}  /proc/x/exe\n`, code: 0 } : { out: "", code: 1 };
    }
    // /vendor remounts (natartos removal) are simulated; tgd has its own (TG_HOST)
    if (/^mount -o remount,r[ow] \/vendor$/.test(cmd)) return { out: "", code: 0 };
    if (cmd === "grep ' /vendor ' /proc/mounts") return { out: "/dev/block/x /vendor ext4 ro,seclabel 0 0\n", code: 0 };
    const r = spawnSync("sh", ["-c", this.map(cmd)], { env: this.env(), encoding: "utf8", timeout: 30000 });
    return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? -1 };
  }

  async push(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    const p = this.root + path;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
    chmodSync(p, mode);
  }

  async pull(path: string): Promise<Uint8Array> {
    return new Uint8Array(readFileSync(this.root + path));
  }
}

/** A Goggles N3: enforcing, the ADB shell may not run the programs in /vendor, and `service` is the
 *  dji_services channel, which may, and runs every command twice. */
export class FakeFlatGoggles extends FakeGoggles {
  readonly firmware = firmwareInfo("01.00.0900", "zv300");
  readonly permissive = false;
  readonly served: string[] = [];
  private rw = false;

  constructor(root: string) {
    super(root);
    mkdirSync(`${root}/data/dji`, { recursive: true });
    mkdirSync(`${root}/bin`, { recursive: true });
    writeFileSync(`${root}/bin/getprop`, '#!/bin/sh\ncat "$TG_ROOT/props/$1"\n', { mode: 0o755 });
    writeFileSync(`${root}/stock_age`, "60000\n");
  }

  protected override env() { return { ...super.env(), PATH: `${this.root}/bin:${process.env.PATH}` }; }

  override async sh(cmd: string): Promise<ShellResult> {
    const mount = /^mount(?: -o remount,(r[ow]) \/vendor)?$/.exec(cmd);
    if (mount) {
      if (mount[1]) this.rw = mount[1] === "rw";
      return { out: `/dev/block/x /vendor ext4 ${this.rw ? "rw" : "ro"},seclabel 0 0\n`, code: 0 };
    }
    if (/(^|[;&|] *)\/vendor\//.test(cmd)) return { out: "sh: can't execute: Permission denied\n", code: 126 };
    return super.sh(cmd);
  }

  readonly service = async () => ({
    run: async (cmd: string) => {
      this.served.push(cmd);
      for (let i = 0; i < 2; i++) spawnSync("sh", ["-c", this.map(cmd)], { env: this.env(), stdio: "ignore", timeout: 30000 });
    },
    close: async () => {},
  });
}
