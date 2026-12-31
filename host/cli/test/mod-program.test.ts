import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { buildHost, pinHost } from "../src/host-build.ts";
import { ensureProgram, lastProgram, programCommand, releasedProgram, startProgram, storeLocalProgram } from "../src/mod-program.ts";
import type { ModProgram } from "../../core/src/mod/installed.ts";
import { hostFile, validateManifest, type Manifest } from "../../core/src/mod/manifest.ts";

const REPO = resolve(import.meta.dirname, "../../..");
const temp = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "tg-program-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const manifest = (host: unknown) => ({ schema: 3, sdk: "^1.7.0", id: "demo", name: "Demo", version: "1.0.0", summary: "s", build: { bins: { tool: { src: ["main.c"] } } }, platforms: { zv902: "1.0.1600" }, host });
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const serve = (files: Record<string, Uint8Array>, asked: string[] = []) => (async (url: string) => {
  asked.push(url);
  const body = files[url.split("/").at(-1)!];
  return body ? new Response(body as BodyInit) : new Response("", { status: 404 });
}) as unknown as typeof fetch;
const program = (host: Manifest["host"]): ModProgram =>
  ({ id: "demo", name: "Demo", version: "1.0.0", host: host!, release: { source: "https://github.com/o/r", tag: "v1.0.0" } });

/** A .tar.gz with these files; null is a link to ../outside. */
const archive = (t: TestContext, files: Record<string, string | null>) => {
  const src = temp(t), out = join(temp(t), "a.tar.gz");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(src, name, ".."), { recursive: true });
    if (text === null) symlinkSync("../outside", join(src, name)); else writeFileSync(join(src, name), text);
  }
  assert.equal(spawnSync("tar", ["-czf", "a.tar.gz", "-C", src, "."], { cwd: join(out, "..") }).status, 0);
  return readFileSync(out);
};

test("host in mod.json: an archive and a command for each system, or for all the others", () => {
  const windows = { file: "win.tar.gz", run: ["./my demo.exe", "--rpc"] }, any = { file: "demo.tar.gz", run: ["node", "./main.mjs"] };
  const ok = validateManifest(manifest({ "win32-x64": windows, any }));
  assert.deepEqual(hostFile(ok.host, "win32", "x64"), windows);
  assert.deepEqual(hostFile(ok.host, "darwin", "arm64"), any);
  assert.equal(hostFile(validateManifest(manifest({ "win32-x64": windows })).host, "darwin", "arm64"), undefined);
  for (const [host, why] of [
    [{ any: { file: "demo.mjs", run: ["node", "./demo.mjs"] } }, /pattern/], [{ any: { file: "tinkerglass-mod.zip", run: ["./a"] } }, /pattern/],
    [{ any: { file: "../a.tar.gz", run: ["./a"] } }, /pattern/], [{ any: { file: "a.tar.gz" } }, /run/], [{ any: { file: "a.tar.gz", run: "a" } }, /array/],
    [{ any: { file: "a.tar.gz", run: [] } }, /host/], [{ any: { file: "a.tar.gz", run: ["./../b"] } }, /host/], [{ any: { file: "a.tar.gz", run: ["node", "./a/../../b"] } }, /host/],
    [{ any: { file: "a.tar.gz", run: ["bin/a"] } }, /as in \.\/bin\/a,/], [{ any: { file: "a.tar.gz", run: ["/bin/sh"] } }, /name of a command/],
    [{ "beos-x64": { file: "a.tar.gz", run: ["./a"] } }, /host/], [{}, /host/],
  ] as const) assert.throws(() => validateManifest(manifest(host)), why, JSON.stringify(host));
});

test("without the goggles: the latest release of the project's repository named after the mod", async () => {
  const meta = validateManifest({ ...manifest({ any: { file: "demo.tar.gz", run: ["node", "./main.mjs"] } }), id: "my_demo" }), asked: string[] = [];
  const read = (found: Manifest) => async (source: { owner: string; repo: string; url: string }) => {
    asked.push(source.url);
    return { source, tag: "v1.0.0", mod: { meta: { manifest: found } } } as unknown as Awaited<ReturnType<Parameters<typeof releasedProgram>[1]>>;
  };
  const p = await releasedProgram("my_demo", read(meta)), url = "https://github.com/tinkerglass-org/tinkerglass-mod-my-demo";
  assert.deepEqual(asked, [url]);
  assert.deepEqual(p, { id: "my_demo", name: "Demo", version: "1.0.0", host: meta.host, release: { source: url, tag: "v1.0.0" } });
  await assert.rejects(releasedProgram("other", read(meta)), /no program for the PC/);
  await assert.rejects(releasedProgram("my_demo", read({ ...meta, host: undefined })), /no program for the PC/);
  await assert.rejects(releasedProgram("../x", read(meta)), /invalid mod ID/);
  assert.equal(asked.length, 3);
});

test("a program is downloaded once from the mod's release, checked and kept; an update replaces it", async (t) => {
  const dir = temp(t), run = ["./demo"], one = archive(t, { demo: "one" }), two = archive(t, { demo: "two" }), asked: string[] = [];
  const p = program({ "linux-x64": { file: "demo.tar.gz", run, sha256: sha(one) } }), on = { dir, platform: "linux", arch: "x64" };
  const folder = await ensureProgram(p, { ...on, fetcher: serve({ "demo.tar.gz": one }, asked) });
  assert.deepEqual(asked, ["https://github.com/o/r/releases/download/v1.0.0/demo.tar.gz"]);
  assert.deepEqual(readdirSync(folder), ["demo"]);
  if (process.platform !== "win32") assert.ok(statSync(join(folder, "demo")).mode & 0o100);
  assert.equal(await ensureProgram(p, { ...on, fetcher: serve({}) }), folder);
  assert.equal(lastProgram("demo", dir), undefined, "a download is no run");

  const next = program({ "linux-x64": { file: "demo.tar.gz", run, sha256: sha(two) } });
  await assert.rejects(ensureProgram(next, { ...on, fetcher: serve({ "demo.tar.gz": one }) }), /SHA-256 differs/);
  assert.ok(existsSync(folder), "a refused download changes nothing");
  const ran = (x: ModProgram) => writeFileSync(join(dir, "demo/mod.json"), JSON.stringify(x));
  ran(p);
  await ensureProgram(next, { ...on, fetcher: serve({ "demo.tar.gz": two }) });
  assert.ok(existsSync(folder), "the version that ran last may still run");
  assert.deepEqual(lastProgram("demo", dir), p);
  ran(next);
  const three = archive(t, { demo: "three" });
  await ensureProgram(program({ "linux-x64": { file: "demo.tar.gz", run, sha256: sha(three) } }), { ...on, fetcher: serve({ "demo.tar.gz": three }) });
  assert.ok(!existsSync(folder));
  assert.equal(readdirSync(join(dir, "demo")).length, 3);

  // the user allows a repository: another one's name does not run what this one released
  const other = { ...next, release: { source: "https://github.com/o/other", tag: "v1.0.0" } };
  await assert.rejects(ensureProgram(other, { ...on, fetcher: serve({}) }), /could not download/);

  await assert.rejects(ensureProgram(p, { ...on, arch: "arm64" }), /no program for linux-arm64/);
  await assert.rejects(ensureProgram({ ...p, release: undefined }, on), /only with a release/);
  await assert.rejects(ensureProgram({ ...p, release: { source: "https://evil.example/o/r", tag: "v1" } }, on), /github\.com/);
  await assert.rejects(ensureProgram({ ...p, id: "../x" }, on), /invalid mod ID/);
});

test("a local build runs as it is; no name leads out of the mod's folder, no release runs unchecked", async (t) => {
  const dir = temp(t), on = { dir, platform: "linux", arch: "x64" }, file = { file: "demo.tar.gz", run: ["./demo"] };
  const { release: _, ...local } = program({ "linux-x64": file });
  await assert.rejects(ensureProgram(local, on), /tg dev host/);
  await storeLocalProgram("demo", file, archive(t, { demo: "x" }), dir);
  assert.equal(await ensureProgram(local, on), join(dir, "demo/local"));

  await assert.rejects(ensureProgram(program({ "linux-x64": file }), on), /no SHA-256/);
  for (const bad of [{ ...file, file: "../../outside.tar.gz" }, { ...file, file: "demo" }, { ...file, sha256: "../.." }, { file: file.file }, { ...file, run: "./demo" }, { ...file, run: [] }, { ...file, run: ["./demo\0"] }])
    await assert.rejects(ensureProgram({ ...local, host: { "linux-x64": bad as typeof file } }, on), /invalid program file/, JSON.stringify(bad));
});

test("an archive must hold every file of its command; none leads out of it", async (t) => {
  const dir = temp(t), on = { dir, platform: "linux", arch: "x64" };
  const get = (bytes: Uint8Array, run: string[]) =>
    ensureProgram(program({ "linux-x64": { file: "a.tar.gz", run, sha256: sha(bytes) } }), { ...on, fetcher: serve({ "a.tar.gz": bytes }) });
  const good = archive(t, { "bin/demo": "x", "lib/x.so": "y" });
  await assert.rejects(get(good, ["./other"]), /a\.tar\.gz has no \.\/other/);
  await assert.rejects(get(good, ["node", "./bin/demo", "./other"]), /has no \.\/other/);
  await assert.rejects(get(good, ["./../../outside"]), /has no/);
  assert.equal(existsSync(join(dir, "demo")) ? readdirSync(join(dir, "demo")).length : 0, 0, "nothing is left of a refused one");
  assert.deepEqual(readdirSync(await get(good, ["./bin/demo"])).sort(), ["bin", "lib"]);

  if (process.platform === "win32") return;
  const outside = join(dir, "demo/outside");
  writeFileSync(outside, "x", { mode: 0o600 });
  await assert.rejects(get(archive(t, { demo: null }), ["./demo"]), /has no \.\/demo/);
  assert.equal(statSync(outside).mode & 0o777, 0o600);
});

test("one way to start them all: a file of the archive, tg's Node or a command, in the caller's folder", { skip: process.platform === "win32" }, async (t) => {
  const programs = realpathSync(temp(t)), dir = join(programs, "demo/local"), cwd = realpathSync(temp(t)), tg = join(REPO, "bin/tg.js");
  mkdirSync(dir, { recursive: true });
  const run = async (run: string[], args: string[]) => {
    const child = await startProgram(program({ any: { file: "a.tar.gz", run } }), dir, args, tg, { cwd, env: { EXTRA: "1" }, stdio: "pipe" });
    let out = "";
    child.stdout!.on("data", (b: Buffer) => { out += b; });
    return [await new Promise((done) => child.once("close", done)), out];
  };
  writeFileSync(join(dir, "tool"), '#!/bin/sh\necho "$PWD $EXTRA $@"; exit 3\n', { mode: 0o755 });
  assert.deepEqual(await run(["./tool", "--rpc"], ["a b", "./tool"]), [3, `${cwd} 1 --rpc a b ./tool\n`], "the user's arguments stay as they are");
  assert.deepEqual(await run(["sh", "./tool"], []), [3, `${cwd} 1 \n`]);
  await assert.rejects(run(["tg-no-such-command", "./tool"], []), /Demo needs tg-no-such-command, which is not installed on this computer or not in its PATH/);
  assert.deepEqual(lastProgram("demo", programs)?.host.any.run, ["sh", "./tool"], "the last one that started");

  // its own packages come first, then the usb and koffi of tg; also for require
  const main = `import { createRequire } from "node:module";
    const own = (m) => m.own ?? m.default?.own ?? "tg's";
    console.log(process.cwd(), own(await import("usb")), own(createRequire(import.meta.url)("usb")), own(await import("koffi")), ...process.argv.slice(2));`;
  writeFileSync(join(dir, "main.mjs"), main);
  assert.deepEqual(await run(["node", "--no-warnings", "./main.mjs"], ["--json"]), [0, `${cwd} tg's tg's tg's --json\n`]);
  mkdirSync(join(dir, "node_modules/usb"), { recursive: true });
  writeFileSync(join(dir, "node_modules/usb/index.js"), 'exports.own = "its";');
  assert.deepEqual(await run(["node", "./main.mjs"], []), [0, `${cwd} its its tg's\n`]);
  // the archive's own folder: Node takes the main of its package.json
  writeFileSync(join(dir, "package.json"), '{ "main": "main.mjs" }');
  assert.deepEqual(await run(["node", "./"], ["x"]), [0, `${cwd} its its tg's x\n`]);
  await assert.rejects(run(["node", "./.."], []), /has no \.\/\.\./);
});

test("tg dev host packs host/index.ts, or takes the mod's own archive; packing the mod pins it", async (t) => {
  const mod = temp(t), programs = temp(t), host = { any: { file: "demo-test.tar.gz", run: ["node", "./main.mjs"] } };
  writeFileSync(join(mod, "mod.json"), JSON.stringify(manifest(host)));
  process.env.TG_PROGRAMS = programs;
  t.after(() => { delete process.env.TG_PROGRAMS; rmSync(join(REPO, "out/host/demo"), { recursive: true, force: true }); });
  await assert.rejects(buildHost(REPO, mod), /--from=<dir> must name the folder with the built demo-test\.tar\.gz/);
  mkdirSync(join(mod, "host"));
  writeFileSync(join(mod, "host/index.ts"), `import { device } from "#tg/core/contract.ts";
    import { panelLimits } from "#tg/panel";
    const { usb } = await import("usb");
    process.stdin.on("data", (b: Buffer) => process.stdout.write(b.toString().toUpperCase())).on("end", () => process.exit(3));
    process.stderr.write([typeof usb, typeof panelLimits, device.usb.vid, ...process.argv.slice(2)].join(","));`);
  const { dir } = await buildHost(REPO, mod);
  const m = validateManifest(manifest(host));
  assert.equal((await pinHost(m, dir)).host!.any.sha256, sha(readFileSync(join(dir, "demo-test.tar.gz"))));
  const run = async () => {
    const folder = await ensureProgram({ id: "demo", name: "Demo", version: "1.0.0", host: m.host! });
    const c = programCommand(folder, host.any, ["a b", "--json"], join(REPO, "bin/tg.js"));
    const r = spawnSync(c.command, c.args, { env: c.env, input: "hello", encoding: "utf8" });
    return [r.status, r.stdout, r.stderr];
  };
  assert.deepEqual(await run(), [3, "HELLO", "object,object,11427,a b,--json"]);

  const built = temp(t);
  writeFileSync(join(built, "demo-test.tar.gz"), archive(t, { "main.mjs": "process.exit(7)" }));
  await buildHost(REPO, mod, built);
  // a source whose `requires` differs by platform has the same program on each
  const source = JSON.parse(readFileSync(join(mod, "mod.json"), "utf8"));
  writeFileSync(join(mod, "mod.json"), JSON.stringify({ ...source, requires: { network: { [Object.keys(source.platforms)[0]]: "^0.3.0" } } }));
  await buildHost(REPO, mod, built);
  assert.deepEqual(await run(), [7, "", ""]);
  writeFileSync(join(mod, "mod.json"), JSON.stringify(manifest({ any: { file: "demo-test.tar.gz", run: ["./demo"] } })));
  await assert.rejects(buildHost(REPO, mod), /host\/index\.ts becomes a Node program/);
});

test("tg run says why it failed on stderr: stdout is the program's", () => {
  const r = spawnSync(process.execPath, [join(REPO, "bin/tg.js"), "run", "--serial=none", "demo", "--stdout"], { encoding: "utf8", env: { ...process.env, PATH: "/nonexistent" } });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^error: /m);
});

test("a request to end tg run is passed on to the program, which ends in its own time", { skip: process.platform === "win32" }, async (t) => {
  const js = temp(t), program = join(js, "program.mjs"), tg = join(js, "tg.mts");
  writeFileSync(program, `process.on("SIGTERM", () => setTimeout(() => { console.log("cleaned up"); process.exit(5); }, 50)); setInterval(() => {}, 1000); console.log("up");`);
  writeFileSync(tg, `import { spawn } from "node:child_process"; import { programEnd } from ${JSON.stringify(join(REPO, "host/cli/src/mod-program.ts"))};
    process.exitCode = await programEnd(spawn(process.execPath, [${JSON.stringify(program)}], { stdio: "inherit" }));`);
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), tg], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (b: Buffer) => { out += b; if (out === "up\n") child.kill("SIGTERM"); });
  const code = await new Promise((done) => child.once("close", done));
  assert.deepEqual([code, out], [5, "up\ncleaned up\n"]);
});
