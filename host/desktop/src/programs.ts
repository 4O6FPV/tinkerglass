// The programs mods run on this computer for their panels (launchHost): started after the user allowed the mod's repository
// once, read as fast as the panel reads, and ended with the window.
import { execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import type { DesktopPrograms } from "../../core/src/desktop.ts";
import type { ModProgram } from "../../core/src/mod/installed.ts";
import { ensureProgram, startProgram } from "../../cli/src/mod-program.ts";

const KILL_MS = 3000;

/** End a program. On Windows nothing asks it to end its own children: they are ended with it. */
function end(child: ChildProcessWithoutNullStreams): void {
  if (process.platform !== "win32") { child.kill(); return; }
  execFile(join(process.env.SystemRoot ?? "C:\\Windows", "System32/taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true },
    (e) => { if (e) child.kill(); });
}

interface Running {
  name: string;
  child: ChildProcessWithoutNullStreams;
  out: Record<"stdout" | "stderr", AsyncIterator<Buffer>>;
  exited: Promise<number | null>;
  ending?: Promise<void>;
}

export class Programs implements DesktopPrograms {
  private readonly all = new Map<number, Running>();
  private ids = 0;
  private endings = 0;

  private readonly allow: (p: ModProgram) => Promise<boolean>;
  private readonly tg: string;
  private readonly ensure: (p: ModProgram) => Promise<string>;

  /** `allow` asks the user, unless they allowed this mod before; `tg`: the CLI's script (startProgram). */
  constructor(allow: (p: ModProgram) => Promise<boolean>, tg: string, ensure: (p: ModProgram) => Promise<string> = ensureProgram) {
    this.allow = allow;
    this.tg = tg;
    this.ensure = ensure;
  }

  private async folder(p: ModProgram): Promise<string> {
    if (!await this.allow(p)) throw new Error(`${p.name} was not allowed to run its program`);
    return this.ensure(p);
  }

  async prepare(p: ModProgram): Promise<void> { await this.folder(p); }

  async launch(p: ModProgram, args: string[]): Promise<number> {
    const { endings } = this;
    const dir = await this.folder(p);
    if (endings !== this.endings) throw new Error("the window was closed");
    const child = await startProgram(p, dir, args, this.tg, { stdio: "pipe", windowsHide: true }) as ChildProcessWithoutNullStreams;
    child.on("error", () => {});
    child.stdin.on("error", () => {});   // told by the write
    // Node throws away what nobody listens for once the program has ended
    for (const s of [child.stdout, child.stderr]) s.on("readable", () => {});
    const id = ++this.ids;
    this.all.set(id, {
      name: p.name, child,
      out: { stdout: child.stdout[Symbol.asyncIterator](), stderr: child.stderr[Symbol.asyncIterator]() },
      exited: new Promise((done) => child.once("exit", (code) => done(code))),
    });
    if (endings !== this.endings) { await this.kill(id); throw new Error("the window was closed"); }
    return id;
  }

  private at(id: number): Running {
    const p = this.all.get(id);
    if (!p) throw new Error("the program has ended");
    return p;
  }

  async read(id: number, stream: "stdout" | "stderr"): Promise<Uint8Array | null> {
    const next = await this.all.get(id)?.out[stream].next().catch(() => null);
    return next && !next.done ? next.value : null;
  }

  async write(id: number, bytes: Uint8Array | null): Promise<void> {
    const { stdin } = this.at(id).child;
    if (!bytes) { stdin.end(); return; }
    await new Promise<void>((ok, fail) => stdin.write(bytes, (e) => e ? fail(e) : ok()));
  }

  exited(id: number): Promise<number | null> { return this.at(id).exited; }

  /** End it, and forget it once it has ended: until then the app waits for it when it quits. */
  async kill(id: number): Promise<void> {
    const p = this.all.get(id);
    if (!p) return;
    p.ending ??= (async () => {
      if (p.child.exitCode === null && p.child.signalCode === null) {
        end(p.child);
        const timer = setTimeout(() => p.child.kill("SIGKILL"), KILL_MS);
        await p.exited;
        clearTimeout(timer);
      }
      this.all.delete(id);
    })();
    await p.ending;
  }

  /** The window's page is gone: so are the ones that are only starting. */
  killAll(): Promise<unknown> { this.endings++; return Promise.all([...this.all.keys()].map((id) => this.kill(id))); }

  /** The mods whose program runs. */
  names(): string[] {
    return [...this.all.values()].filter((p) => p.child.exitCode === null && p.child.signalCode === null).map((p) => p.name);
  }
}
