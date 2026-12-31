// The `tg` command for the user's shell. The app's binary is also a Node (ELECTRON_RUN_AS_NODE) and carries the CLI; this
// writes a small script that runs it: ~/.local/bin/tg on Linux and macOS, %LOCALAPPDATA%\tinkerglass\bin\tg.cmd and an
// entry in the user's PATH on Windows. The script names the app's place, so an update of the app updates `tg` as well.
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, win32 } from "node:path";
import type { CliState } from "../../core/src/desktop.ts";

export interface CliEnv {
  platform: "darwin" | "linux" | "win32";
  home: string;
  /** Windows: %LOCALAPPDATA% */
  localAppData?: string;
  /** the app's executable */
  exe: string;
  /** the CLI's bundle, dist/tg.js of the app */
  tgJs: string;
  /** Linux: the AppImage this runs from; its files are only mounted while it runs */
  appImage?: string;
  /** the login shell, e.g. /bin/zsh (Linux, macOS) */
  shell?: string;
  /** run a program, resolving with its stdout; rejects on failure (replaced by tests) */
  run?: (file: string, args: string[], env?: Record<string, string>) => Promise<string>;
}

const runDefault = (file: string, args: string[], env?: Record<string, string>) =>
  new Promise<string>((ok, fail) => {
    execFile(file, args, { env: { ...process.env, ...env }, timeout: 10_000, windowsHide: true, encoding: "utf8" }, (e, out) => (e ? fail(e) : ok(out)));
  });

const MARK = "tg of the tinkerglass desktop app";
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

function place(env: CliEnv): string {
  return env.platform === "win32"
    ? win32.join(env.localAppData ?? win32.join(env.home, "AppData", "Local"), "tinkerglass", "bin", "tg.cmd")
    : join(env.home, ".local", "bin", "tg");
}

/** The script's text. */
export function commandFile(env: CliEnv): string {
  if (env.platform === "win32") {
    // cmd reads the file in the console's code page: keep the user's name, which may be outside ASCII, in the variable
    const path = (p: string) => env.localAppData && p.toLowerCase().startsWith(`${env.localAppData.toLowerCase()}\\`)
      ? `%LOCALAPPDATA%${p.slice(env.localAppData.length).replaceAll("%", "%%")}` : p.replaceAll("%", "%%");
    return `@rem ${MARK}\r\n@setlocal\r\n@set ELECTRON_RUN_AS_NODE=1\r\n@"${path(env.exe)}" "${path(env.tgJs)}" %*\r\n`;
  }
  const head = `#!/bin/sh\n# ${MARK}\nexport ELECTRON_RUN_AS_NODE=1\n`;
  if (!env.appImage) return `${head}exec ${quote(env.exe)} ${quote(env.tgJs)} "$@"\n`;
  // AppRun puts a --no-sandbox before the arguments where user namespaces are off, which Node refuses, unless there is one already
  const boot = `const p=require("path").join(require("path").dirname(process.execPath),"resources/app/dist/tg.js");process.argv.splice(1,1,p);import(p)`;
  return `${head}exec ${quote(env.appImage)} -e ${quote(boot)} -- --no-sandbox "$@"\n`;
}

async function inspect(env: CliEnv): Promise<{ installed: boolean; stale: boolean; conflict: boolean }> {
  try {
    const text = await readFile(place(env), "utf8");
    if (!text.includes(MARK)) return { installed: false, stale: false, conflict: true };
    return { installed: true, stale: text !== commandFile(env), conflict: false };
  } catch (e) {
    // a dangling link is ENOENT too: writing through it would put the script elsewhere, so install removes it first
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { installed: false, stale: false, conflict: false };
    throw e;
  }
}

const PS_USER_PATH = `
$d = $env:TG_DIR
$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$p = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$l = @($p -split ';' | Where-Object { $_ })
$has = [bool]($l | Where-Object { $_.TrimEnd('\\') -ieq $d.TrimEnd('\\') })
switch ($env:TG_OP) {
  'query' { if ($has) { '1' } else { '0' } }
  'add' { if (-not $has) { $k.SetValue('Path', (($l + $d) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString) } }
  'remove' { if ($has) { $k.SetValue('Path', (($l | Where-Object { $_.TrimEnd('\\') -ine $d.TrimEnd('\\') }) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString) } }
}
$k.Close()
if ($env:TG_OP -ne 'query') { [Environment]::SetEnvironmentVariable('TINKERGLASS_PATH_CHANGED', '1', 'User'); [Environment]::SetEnvironmentVariable('TINKERGLASS_PATH_CHANGED', $null, 'User') }
`;

const windowsPath = (env: CliEnv, op: "query" | "add" | "remove") =>
  (env.run ?? runDefault)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS_USER_PATH], { TG_DIR: win32.dirname(place(env)), TG_OP: op });

/** The PATH of a new terminal: the login shell's, read between markers because shells print other things too. */
async function onPath(env: CliEnv): Promise<boolean | null> {
  try {
    if (env.platform === "win32") return (await windowsPath(env, "query")).trim() === "1";
    const shell = env.shell || "/bin/sh", name = basename(shell);
    const print = name === "fish" ? `printf '<<TGPATH%s>>' (string join : $PATH)` : `printf '<<TGPATH%s>>' "$PATH"`;
    const m = /<<TGPATH(.*?)>>/s.exec(await (env.run ?? runDefault)(shell, [name === "sh" ? "-lc" : "-ilc", print]));
    return m ? m[1].split(":").some((e) => e && resolve(e.replace(/^~(?=\/|$)/, env.home)) === dirname(place(env))) : null;
  } catch {
    return null;
  }
}

export async function cliState(env: CliEnv): Promise<CliState> {
  const pathLine = env.platform === "win32" ? ""
    : basename(env.shell ?? "") === "fish" ? "fish_add_path ~/.local/bin" : `export PATH="$HOME/.local/bin:$PATH"`;
  return { path: place(env), ...(await inspect(env)), onPath: await onPath(env), pathLine };
}

export async function installCli(env: CliEnv): Promise<CliState> {
  const path = place(env);
  if ((await inspect(env)).conflict) throw new Error(`${path} is not from this app: remove it first`);
  await mkdir(env.platform === "win32" ? win32.dirname(path) : dirname(path), { recursive: true });
  await rm(path, { force: true });
  await writeFile(path, commandFile(env));
  if (env.platform === "win32") await windowsPath(env, "add");
  else await chmod(path, 0o755);
  return cliState(env);
}

export async function removeCli(env: CliEnv): Promise<CliState> {
  if ((await inspect(env)).conflict) throw new Error(`${place(env)} is not from this app: not removed`);
  await rm(place(env), { force: true });
  if (env.platform === "win32") await windowsPath(env, "remove");
  return cliState(env);
}
