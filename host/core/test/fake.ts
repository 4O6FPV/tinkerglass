// Fake goggles for host tests: shell commands run locally with device paths mapped into a temp
// root, and the host's server (core.link --socket, the host build) runs from where the host pushed
// it, so the real install flow runs as over ADB: the server runs the host tgd for every change.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import type { Device, ShellResult } from "../src/device.ts";
import { readyLine, socketPipe } from "../../cli/src/adb.ts";
import { fakeEnv } from "../../../device/runtime/tgd/test/hostbuild.ts";

export class FakeGoggles implements Device {
  readonly label = "fake";
  readonly commands: string[] = [];
  /** the servers this host started (one per connection) */
  readonly servers: ChildProcess[] = [];
  /** extra environment for the server and the tgd it runs (TG_TEST_* faults) */
  env: NodeJS.ProcessEnv = {};
  /** Android properties returned by `getprop <key>` (defaults to Goggles 3 fw 01.00.1600). */
  props: Record<string, string> = {
    "ro.product.device": "e3t_zv902",
    "ro.product.name": "e3t_zv902",
    "ro.dji.build.version": "10.00.67.17",
  };
  /** Device probes must never see the host's process list. */
  procs: string[] = [];
  constructor(readonly root: string) {
    mkdirSync(`${root}/bin`, { recursive: true });
    writeFileSync(`${root}/bin/ps`, '#!/bin/sh\nprintf "%s\\n" "$TG_TEST_PS"\n', { mode: 0o755 });
  }

  protected shellEnv(): NodeJS.ProcessEnv {
    return { ...fakeEnv(this.root), PATH: `${this.root}/bin:${process.env.PATH}`, TG_TEST_PS: this.procs.join("\n") };
  }

  /** /vendor/x, /data/x, /system/x → <root>/vendor/x … (not /proc, /sys, /dev). */
  map(cmd: string): string {
    return cmd.replace(/(^|[\s'"=(;])\/(vendor|data|system)(?=[/\s'";)]|$)/g, `$1${this.root}/$2`);
  }

  async sh(cmd: string): Promise<ShellResult> {
    this.commands.push(cmd);
    const gp = /^getprop\s+(\S+)$/.exec(cmd.trim());
    if (gp) return { out: `${this.props[gp[1]] ?? ""}\n`, code: 0 };
    const r = spawnSync("sh", ["-c", this.map(cmd)], { env: this.shellEnv(), encoding: "utf8", timeout: 30000 });
    return { out: (r.stdout ?? "") + (r.stderr ?? ""), code: r.status ?? -1 };
  }

  async push(path: string, data: Uint8Array): Promise<void> {
    const p = this.root + path;
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }

  async pull(path: string): Promise<Uint8Array> {
    return new Uint8Array(readFileSync(this.root + path));
  }

  /** As over ADB: the pushed server in a shell kept open, its abstract socket. */
  async connectServer(cmd: string, ready: string, socket: string, timeoutMs: number): Promise<Pipe> {
    this.commands.push(cmd);
    const p = spawn("sh", ["-c", `exec ${this.map(cmd)}`], { env: { ...this.shellEnv(), ...this.env }, stdio: ["pipe", "pipe", "pipe"] });
    this.servers.push(p);
    try {
      await readyLine(p, ready, timeoutMs, "the goggles' server");
    } catch (e) { p.kill(); throw e; }
    const sock = connect({ path: `\0${socket}` });
    await new Promise<void>((ok, fail) => { sock.once("connect", ok); sock.once("error", fail); });
    return socketPipe(sock, p, "the goggles' server");
  }
}
