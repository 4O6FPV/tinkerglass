import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cliState, commandFile, installCli, removeCli, type CliEnv } from "../src/cli-command.ts";
import { Programs } from "../src/programs.ts";
import { loadSettings, saveSettings } from "../src/settings.ts";
import { siteFile } from "../src/site.ts";

const posix = { skip: process.platform === "win32" };

async function setup(t: TestContext, path = "/usr/bin"): Promise<{ env: CliEnv; home: string; command: string }> {
  const home = await mkdtemp(join(tmpdir(), "tg-desktop-"));
  t.after(() => rm(home, { recursive: true }));
  return {
    home, command: join(home, ".local/bin/tg"),
    env: { platform: "linux", home, exe: join(home, "it's an app/tinkerglass"), tgJs: join(home, "it's an app/tg.js"), shell: "/bin/zsh", run: async () => `junk<<TGPATH${path.replace("~", home)}>>junk` },
  };
}

test("tg is installed, runs the app with the arguments, is repaired when the app moved, and removed", posix, async (t) => {
  const { env, home, command } = await setup(t, "/usr/bin:~/.local/bin");
  assert.deepEqual(await cliState(env), { path: command, installed: false, stale: false, conflict: false, onPath: true, pathLine: 'export PATH="$HOME/.local/bin:$PATH"' });
  assert.equal((await installCli(env)).installed, true);

  await mkdir(join(home, "it's an app"));
  await writeFile(env.exe, `#!/bin/sh\nprintf '%s|' "$ELECTRON_RUN_AS_NODE" "$@"\n`);
  await chmod(env.exe, 0o755);
  assert.equal(execFileSync(command, ["logs", "a b"], { encoding: "utf8" }), `1|${env.tgJs}|logs|a b|`);

  const moved = { ...env, exe: "/opt/tinkerglass/tinkerglass" };
  assert.equal((await cliState(moved)).stale, true);
  assert.equal((await installCli(moved)).stale, false);
  assert.equal((await removeCli(moved)).installed, false);
  await assert.rejects(lstat(command), { code: "ENOENT" });
});

test("another tg is never replaced or removed, a dangling link is not written through", posix, async (t) => {
  const { env, home, command } = await setup(t);
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await writeFile(command, "#!/bin/sh\necho mine\n");
  assert.equal((await cliState(env)).conflict, true);
  await assert.rejects(installCli(env), /not from this app/);
  await assert.rejects(removeCli(env), /not from this app/);
  assert.match(await readFile(command, "utf8"), /mine/);

  await rm(command);
  await symlink(join(home, "gone"), command);
  await installCli(env);
  assert.equal((await lstat(command)).isSymbolicLink(), false);
});

test("a folder off the PATH is reported, a shell that cannot be asked is unknown", posix, async (t) => {
  const { env } = await setup(t);
  assert.equal((await cliState(env)).onPath, false);
  assert.equal((await cliState({ ...env, run: async () => { throw new Error("no shell"); } })).onPath, null);
});

test("the Windows command keeps the user's name in the variable; the AppImage's names the image, not its mount", () => {
  const win = commandFile({ platform: "win32", home: "C:\\Users\\Jörg", localAppData: "C:\\Users\\Jörg\\AppData\\Local", exe: "C:\\Users\\Jörg\\AppData\\Local\\Programs\\tinkerglass\\tinkerglass.exe", tgJs: "D:\\100%\\tg.js" });
  assert.match(win, /@"%LOCALAPPDATA%\\Programs\\tinkerglass\\tinkerglass\.exe" "D:\\100%%\\tg\.js" %\*/);
  assert.doesNotMatch(win, /ö/);
  const image = commandFile({ platform: "linux", home: "/h", exe: "/tmp/.mount_x/tinkerglass", tgJs: "/tmp/.mount_x/tg.js", appImage: "/h/tinkerglass.AppImage" });
  assert.match(image, /exec '\/h\/tinkerglass\.AppImage' -e /);
  assert.doesNotMatch(image, /mount_x/);
});

test("no tray icon unless it was switched on, and the window opens at start unless that was switched off; a broken file gives the defaults", async (t) => {
  const { home } = await setup(t);
  const file = join(home, "a/settings.json");
  assert.deepEqual(loadSettings(file), { tray: false, openOnStart: true, programs: [] });
  saveSettings(file, { tray: true, openOnStart: false, programs: ["https://github.com/o/r"] });
  assert.deepEqual(loadSettings(file).programs, ["https://github.com/o/r"]);
  assert.equal(loadSettings(file).openOnStart, false);
  assert.equal(loadSettings(file).tray, true);
  await writeFile(file, '{ "openOnStart": false }');   // from before there was the tray setting
  assert.equal(loadSettings(file).tray, false);
  await writeFile(file, "{");
  assert.deepEqual(loadSettings(file), { tray: false, openOnStart: true, programs: [] });
});

test("the site's pages and files are found, nothing outside it and no service worker", async (t) => {
  const { home } = await setup(t);
  const root = join(home, "site");
  await mkdir(join(root, "app"), { recursive: true });
  for (const f of ["index.html", "app/index.html", "mods.html", "service-worker.js", "../secret"]) await writeFile(join(root, f), "x");
  assert.equal(siteFile(root, "/"), join(root, "index.html"));
  assert.equal(siteFile(root, "/app/"), join(root, "app/index.html"));
  assert.equal(siteFile(root, "/mods"), join(root, "mods.html"));
  assert.equal(siteFile(root, "/mod/github.com/a/b/"), join(root, "fallback.html"));
  for (const p of ["/service-worker.js", "/../secret", "/%2e%2e/secret", "/%", "/none"]) assert.equal(siteFile(root, p), null, p);
});

test("a mod's program runs with its streams once it is allowed, and ends with the window", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "tg-programs-")), dir = join(home, "local");
  t.after(() => rm(home, { recursive: true }));
  await mkdir(dir);
  await writeFile(join(dir, "p.mjs"), `process.stderr.write(process.argv[2]);
    process.stdin.on("data", (b) => process.stdout.write(b)).on("end", () => process.exit(4)); setInterval(() => {}, 1000);`);
  const p = { id: "demo", name: "Demo", version: "1.0.0", host: { any: { file: "p.tar.gz", run: ["node", "./p.mjs"] } } };
  let allowed = false;
  const programs = new Programs(async () => allowed, join(import.meta.dirname, "../../../bin/tg.js"), async () => dir);
  await assert.rejects(programs.launch(p, []), /not allowed/);
  allowed = true;

  const id = await programs.launch(p, ["hi there"]);
  assert.deepEqual(programs.names(), ["Demo"]);
  assert.equal(Buffer.from((await programs.read(id, "stderr"))!).toString(), "hi there");
  await programs.write(id, new Uint8Array(1000).fill(7));
  assert.equal((await programs.read(id, "stdout"))!.length, 1000);
  await programs.write(id, null);
  assert.equal(await programs.exited(id), 4);
  assert.equal(await programs.read(id, "stdout"), null);
  assert.deepEqual(programs.names(), []);

  const second = await programs.launch(p, []), exited = programs.exited(second);
  await programs.killAll();
  await exited;
  assert.deepEqual(programs.names(), []);
  assert.equal(await programs.read(second, "stdout"), null);
  // what it wrote last is there after it ended
  const last = await programs.launch(p, ["last words"]);
  await programs.write(last, null);
  assert.equal(await programs.exited(last), 4);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(Buffer.from((await programs.read(last, "stderr"))!).toString(), "last words");
  const starting = programs.launch(p, []);
  await programs.killAll();
  await assert.rejects(starting, /window was closed/);
});

test("a program that is still downloading when the window closes never starts; one that will not end is waited for", posix, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "tg-programs-")), dir = join(home, "local"), mark = join(home, "started");
  t.after(() => rm(home, { recursive: true }));
  await mkdir(dir);
  await writeFile(join(dir, "p.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2], ""); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stdout.write("up");`);
  const p = { id: "demo", name: "Demo", version: "1.0.0", host: { any: { file: "p.tar.gz", run: ["node", "./p.mjs"] } } };
  let downloaded = (_: string) => {};
  const programs = new Programs(async () => true, join(import.meta.dirname, "../../../bin/tg.js"), () => new Promise((done) => { downloaded = done; }));
  const early = programs.launch(p, [mark]);
  await new Promise((r) => setImmediate(r));
  await programs.killAll();
  downloaded(dir);
  await assert.rejects(early, /window was closed/);
  await assert.rejects(lstat(mark), { code: "ENOENT" });

  const late = programs.launch(p, [mark]);
  await new Promise((r) => setImmediate(r));
  downloaded(dir);
  const id = await late, exited = programs.exited(id);
  await programs.read(id, "stdout");
  void programs.killAll();   // the window closes
  assert.deepEqual(programs.names(), ["Demo"], "the app still sees it when it quits");
  await programs.killAll();
  assert.equal(await exited, null);
  assert.deepEqual(programs.names(), []);
});
