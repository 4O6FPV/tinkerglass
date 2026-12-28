// The program a mod has for the PC (`host` in mod.json, docs/mods.md): downloaded from the mod's release, checked against
// the SHA-256 in the installed mod's manifest, kept, and run. `tg run` and the desktop app (panels' launchHost) share it.
import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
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
/** A manifest's names were checked when it was read, but a program can also come from the app's page or from mod.json here:
 *  none may lead out of the mod's folder. */
function checkFile({ file, run, sha256 }: HostFile): void {
  const name = (s: unknown) => typeof s === "string" && /^[A-Za-z0-9._-]+$/.test(s) && !/^\.{1,2}$/.test(s);
  if (!name(file) || (run !== undefined && !String(run).split("/").every(name)) || (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)))
    throw new Error("invalid program file");
}
const pathIn = (dir: string, file: HostFile) => join(dir, file.run ?? file.file);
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

/** Put a program's file where it runs from, unpacked: all of it or nothing. */
async function store(file: HostFile, bytes: Uint8Array, target: string): Promise<void> {
  const stage = `${target}.${randomUUID()}`;
  mkdirSync(stage, { recursive: true });
  try {
    writeFileSync(join(stage, file.file), bytes);
    if (file.run) {
      // Windows has a tar of its own; one of Git's in the PATH takes C: for a host name
      const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32/tar.exe") : "tar";
      await promisify(execFile)(tar, ["-xzf", file.file], { cwd: stage });
      rmSync(join(stage, file.file));
    }
    if (!existsSync(pathIn(stage, file))) throw new Error(`${file.file} has no ${file.run}`);
    // a link in the archive leads nowhere else
    const real = realpathSync(pathIn(stage, file));
    if (!real.startsWith(realpathSync(stage) + sep) || !statSync(real).isFile()) throw new Error(`${file.file} has no file ${file.run ?? file.file}`);
    chmodSync(real, 0o755);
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

/** The path of the mod's program for this computer, downloaded unless it is there already. */
export async function ensureProgram(p: ModProgram, opts: { dir?: string; log?: (s: string) => void; fetcher?: typeof fetch; platform?: string; arch?: string } = {}): Promise<string> {
  const platform = opts.platform ?? process.platform, arch = opts.arch ?? process.arch;
  const file = hostFile(p.host, platform, arch), dir = modDir(p.id, opts.dir ?? programDir());
  if (!file) throw new Error(`${p.name} has no program for ${platform}-${arch}, only for ${Object.keys(p.host).join(", ")}`);
  checkFile(file);
  const remember = () => writeFileSync(join(dir, "mod.json"), JSON.stringify(p, null, 2) + "\n");
  if (!file.sha256) {
    if (p.release) throw new Error(`the release of ${p.name} ${p.version} has no SHA-256 for its program; it was not started`);
    const path = pathIn(join(dir, "local"), file);
    if (!existsSync(path)) throw new Error(`${p.name} is a local build without its program: run tg dev host --dir=<its checkout>`);
    remember();
    return path;
  }
  const folder = folderOf(p, file), target = join(dir, folder), path = pathIn(target, file);
  if (!existsSync(path)) {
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
  remember();
  return path;
}

/** How to start it: an .mjs runs in the CLI's own Node (`tg`: its script), which also gives it the usb and koffi packages. */
export function programCommand(path: string, args: string[], tg: string): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
  // an AppImage's own libraries are not for other programs
  if (env.APPDIR && env.LD_LIBRARY_PATH)
    env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH.split(delimiter).filter((d) => d && !d.startsWith(env.APPDIR!)).join(delimiter);
  if (!path.endsWith(".mjs")) return { command: path, args, env };
  return { command: process.execPath, args: ["--disable-warning=ExperimentalWarning", tg, "run-mjs", path, ...args], env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env };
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

/** `tg run-mjs <file> [args…]` (programCommand): become that program. */
export async function runMjs([path, ...args]: string[]): Promise<void> {
  registerHooks({
    resolve: (name, context, next) => next(name, name === "usb" || name === "koffi" ? { ...context, parentURL: import.meta.url } : context),
  });
  process.argv = [process.execPath, path, ...args];
  await import(pathToFileURL(path).href);
}
