// The program a mod has for the PC (`host` in mod.json, docs/mods.md): downloaded from the mod's release, checked against
// the SHA-256 in the installed mod's manifest, kept, and run. `tg run` and the desktop app (panels' launchHost) share it.
import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { boundedBody, type GitHubRelease } from "../../core/src/github-mod.ts";
import { hostFile, type HostFile } from "../../core/src/mod/manifest.ts";
import type { ModProgram } from "../../core/src/mod/installed.ts";
import { githubModSource, type ModSource } from "../../core/src/mod/source.ts";

const MAX_BYTES = 256 * 1024 * 1024;

export function programDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env.TG_PROGRAMS) return resolve(env.TG_PROGRAMS);
  if (process.platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData/Local"), "tinkerglass", "programs");
  if (process.platform === "darwin") return join(home, "Library/Application Support/tinkerglass/programs");
  return join(env.XDG_DATA_HOME || join(home, ".local/share"), "tinkerglass", "programs");
}

const modDir = (id: string, dir: string) => {
  if (!/^[a-z][a-z0-9_]{1,31}$/.test(id)) throw new Error(`invalid mod ID: ${id}`);
  return join(dir, id);
};
/** A manifest was checked when it was read, but a program can also come from the app's page or from mod.json here. */
function checkFile({ file, run, sha256 }: HostFile): void {
  if (typeof file !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.tar\.gz$/.test(file) || (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)) ||
      !Array.isArray(run) || !run.length || run.some((s) => typeof s !== "string" || s.includes("\0"))) throw new Error("invalid program file");
}
/** `run` with the paths of its files in `dir`. All of them are there: neither `..` nor a link leads out of it. */
function runIn(dir: string, { file, run }: HostFile): string[] {
  const root = realpathSync(dir), inside = (path: string) => path === root || path.startsWith(root + sep);
  return run.map((arg) => {
    if (!arg.startsWith("./")) return arg;
    const path = join(dir, arg);
    if (!existsSync(path) || !inside(realpathSync(path))) throw new Error(`${file} has no ${arg}`);
    return path;
  });
}
/** The system's tar. Windows has one, too; one of Git's in the PATH takes C: for a host name. */
export const tar = (args: string[], cwd: string) =>
  promisify(execFile)(process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32/tar.exe") : "tar", args, { cwd });
/** The folder of a released program: it names the repository too, because that is what the user allowed to run programs. */
const folderOf = (p: ModProgram, file: HostFile) => createHash("sha256").update(`${p.release?.source ?? ""}\n${file.sha256}`).digest("hex");

/** What was run last for a mod, for `tg run` without the goggles. */
export function lastProgram(id: string, dir = programDir()): ModProgram | undefined {
  try { return JSON.parse(readFileSync(join(modDir(id, dir), "mod.json"), "utf8")) as ModProgram; } catch { return undefined; }
}

/** The program in the latest release of one of the project's own mods, for `tg run` without the goggles: their repositories
 *  are named after the mod's ID. `read` gets and checks the release (mod-reader.ts). */
export async function releasedProgram(id: string, read: (source: ModSource) => Promise<Pick<GitHubRelease, "source" | "tag" | "mod">>): Promise<ModProgram> {
  modDir(id, "");   // a valid ID
  const { source, tag, mod } = await read(githubModSource(`https://github.com/tinkerglass-org/tinkerglass-mod-${id.replaceAll("_", "-")}`));
  const { manifest } = mod.meta;
  if (manifest.id !== id || !manifest.host) throw new Error(`${source.url} ${tag} has no program for the PC`);
  return { id, name: manifest.name, version: manifest.version, host: manifest.host, release: { source: source.url, tag } };
}

/** Unpack a program where it runs from: all of it or nothing. */
async function store(file: HostFile, bytes: Uint8Array, target: string): Promise<void> {
  const stage = `${target}.${randomUUID()}`;
  mkdirSync(stage, { recursive: true });
  try {
    writeFileSync(join(stage, file.file), bytes);
    await tar(["-xzf", file.file], stage);
    rmSync(join(stage, file.file));
    const [command] = runIn(stage, file);
    if (file.run[0].startsWith("./")) chmodSync(command, 0o755);
    rmSync(target, { recursive: true, force: true });
    renameSync(stage, target);
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
}

/** `tg dev host`: the program of a local build, for a mod whose manifest has no SHA-256. */
export const storeLocalProgram = (id: string, file: HostFile, bytes: Uint8Array, dir = programDir()) =>
  store(file, bytes, join(modDir(id, dir), "local"));

/** The folder with the mod's program for this computer, downloaded unless it is there already. */
export async function ensureProgram(p: ModProgram, opts: { dir?: string; log?: (s: string) => void; fetcher?: typeof fetch; platform?: string; arch?: string } = {}): Promise<string> {
  const platform = opts.platform ?? process.platform, arch = opts.arch ?? process.arch;
  const file = hostFile(p.host, platform, arch), dir = modDir(p.id, opts.dir ?? programDir());
  if (!file) throw new Error(`${p.name} has no program for ${platform}-${arch}, only for ${Object.keys(p.host).join(", ")}`);
  checkFile(file);
  if (!file.sha256) {
    if (p.release) throw new Error(`the release of ${p.name} ${p.version} has no SHA-256 for its program; it was not started`);
    const local = join(dir, "local");
    if (!existsSync(local)) throw new Error(`${p.name} is a local build without its program: run tg dev host --dir=<its checkout>`);
    return local;
  }
  const folder = folderOf(p, file), target = join(dir, folder);
  if (!existsSync(target)) {
    if (!p.release) throw new Error(`${p.name} was installed from a file; its program ${file.file} comes only with a release`);
    const { url } = githubModSource(p.release.source);
    opts.log?.(`downloading ${file.file} of ${p.name} ${p.version}…`);
    const r = await (opts.fetcher ?? fetch)(`${url}/releases/download/${encodeURIComponent(p.release.tag)}/${file.file}`);
    if (!r.ok) throw new Error(`could not download ${file.file}: GitHub answered ${r.status}`);
    const bytes = await boundedBody(r, MAX_BYTES);
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256)
      throw new Error(`${file.file} is not the file ${p.name} ${p.version} was released with (SHA-256 differs); it was not started`);
    await store(file, bytes, target);
    // earlier versions, except the one that ran last: it may still run and load more of its files
    const last = lastProgram(p.id, opts.dir), lastFile = last && hostFile(last.host, platform, arch);
    const keep = [folder, last && lastFile && folderOf(last, lastFile)];
    for (const old of readdirSync(dir)) if (/^[0-9a-f]{64}$/.test(old) && !keep.includes(old))
      try { rmSync(join(dir, old), { recursive: true, force: true }); } catch { /* in use */ }
  }
  return target;
}

/** Node's `--import` that gives a program the usb and koffi packages of tg (its script), unless it brings its own. */
const tgPackages = (tg: string) => `data:text/javascript,${encodeURIComponent(`import { createRequire, registerHooks } from "node:module";
  import { pathToFileURL } from "node:url";
  const tg = createRequire(${JSON.stringify(pathToFileURL(tg).href)});
  registerHooks({ resolve(name, context, next) {
    try { return next(name, context); } catch (e) {
      if (name !== "usb" && name !== "koffi") throw e;
      return { url: pathToFileURL(tg.resolve(name)).href, shortCircuit: true };
    }
  } });`)}`;

/** The command of the program in `dir`. `node` is the Node that tg (its script) runs in: nobody has to install one. */
export function programCommand(dir: string, file: HostFile, args: string[], tg: string): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  // an AppImage's own libraries are not for other programs
  if (env.APPDIR && env.LD_LIBRARY_PATH)
    env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH.split(delimiter).filter((d) => d && !d.startsWith(env.APPDIR!)).join(delimiter);
  const [command, ...rest] = [...runIn(dir, file), ...args];
  if (command !== "node") return { command, args: rest, env };
  return { command: process.execPath, args: ["--disable-warning=ExperimentalWarning", "--import", tgPackages(tg), ...rest], env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env };
}

/** Start the program in `dir` (ensureProgram), in the caller's working directory, and remember it as the one that ran last;
 *  `opts.env` is added to its environment. */
export async function startProgram(p: ModProgram, dir: string, args: string[], tg: string, opts: SpawnOptions): Promise<ChildProcess> {
  const c = programCommand(dir, hostFile(p.host, process.platform, process.arch)!, args, tg);
  const child = spawn(c.command, c.args, { ...opts, env: { ...c.env, ...opts.env } });
  await new Promise<void>((ok, fail) => {
    child.once("spawn", ok);
    child.once("error", (e: NodeJS.ErrnoException) => fail(e.code === "ENOENT" && !isAbsolute(c.command)
      ? new Error(`${p.name} needs ${c.command}, which is not installed on this computer or not in its PATH`) : e));
  });
  try { writeFileSync(join(dir, "../mod.json"), JSON.stringify(p, null, 2) + "\n"); } catch { /* only a start without the goggles needs it */ }
  return child;
}

/** The exit code of a program that has the terminal. It decides when it ends: Ctrl-C reaches it anyway, and a request to end
 *  tg is passed on. */
export async function programEnd(child: ChildProcess): Promise<number> {
  const wait = () => {}, end = () => { child.kill(); };
  process.on("SIGINT", wait);
  process.on("SIGTERM", end);
  try {
    return await new Promise<number>((done, fail) => { child.once("error", fail); child.once("exit", (code) => done(code ?? 1)); });
  } finally {
    process.off("SIGINT", wait);
    process.off("SIGTERM", end);
  }
}
