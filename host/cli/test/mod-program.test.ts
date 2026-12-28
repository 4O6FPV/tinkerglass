import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { buildHost, pinHost } from "../src/host-build.ts";
import { ensureProgram, lastProgram, programCommand, releasedProgram, storeLocalProgram } from "../src/mod-program.ts";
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

test("host in mod.json: one .mjs for all systems or a file each", () => {
  const ok = validateManifest(manifest({ "linux-x64": { file: "demo-linux" }, "win32-x64": { file: "demo.tar.gz", run: "demo.exe" } }));
  assert.equal(hostFile(ok.host, "win32", "x64")?.run, "demo.exe");
  assert.equal(hostFile(ok.host, "darwin", "arm64"), undefined);
  assert.equal(hostFile(validateManifest(manifest({ any: { file: "demo.mjs" } })).host, "darwin", "arm64")?.file, "demo.mjs");
  for (const [host, why] of [
    [{ any: { file: "demo" } }, /\.mjs/], [{ "linux-x64": { file: "demo.mjs" } }, /\.mjs/],
    [{ any: { file: "a.mjs" }, "linux-x64": { file: "a" } }, /only one/], [{ "linux-x64": { file: "a.tar.gz" } }, /run/],
    [{ "linux-x64": { file: "a", run: "b" } }, /run/], [{ "linux-x64": { file: "../a" } }, /pattern/], [{ "linux-x64": { file: "a.tar.gz", run: "../b" } }, /host/],
    [{ "linux-x64": { file: "tinkerglass-mod.zip" } }, /own archive/], [{ "beos-x64": { file: "a" } }, /host/], [{}, /host/],
  ] as const) assert.throws(() => validateManifest(manifest(host)), why, JSON.stringify(host));
});

test("without the goggles: the latest release of the project's repository named after the mod", async () => {
  const meta = validateManifest({ ...manifest({ any: { file: "demo.mjs" } }), id: "my_demo" }), asked: string[] = [];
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
  const dir = temp(t), one = Buffer.from("#!/bin/sh\necho one\n"), two = Buffer.from("two"), asked: string[] = [];
  const p = program({ "linux-x64": { file: "demo", sha256: sha(one) } }), on = { dir, platform: "linux", arch: "x64" };
  const path = await ensureProgram(p, { ...on, fetcher: serve({ demo: one }, asked) });
  assert.deepEqual(asked, ["https://github.com/o/r/releases/download/v1.0.0/demo"]);
  assert.deepEqual(readFileSync(path), one);
  if (process.platform !== "win32") assert.ok(statSync(path).mode & 0o100);
  assert.equal(await ensureProgram(p, { ...on, fetcher: serve({}) }), path);
  assert.deepEqual(lastProgram("demo", dir), p);

  const next = program({ "linux-x64": { file: "demo", sha256: sha(two) } });
  await assert.rejects(ensureProgram(next, { ...on, fetcher: serve({ demo: one }) }), /SHA-256 differs/);
  assert.ok(existsSync(path), "a refused download changes nothing");
  await ensureProgram(next, { ...on, fetcher: serve({ demo: two }) });
  assert.ok(existsSync(path), "the version before may still run");
  const three = Buffer.from("three");
  await ensureProgram(program({ "linux-x64": { file: "demo", sha256: sha(three) } }), { ...on, fetcher: serve({ demo: three }) });
  assert.ok(!existsSync(path));
  assert.equal(readdirSync(join(dir, "demo")).length, 3);

  // the user allows a repository: another one's name does not run what this one released
  const other = { ...next, release: { source: "https://github.com/o/other", tag: "v1.0.0" } };
  await assert.rejects(ensureProgram(other, { ...on, fetcher: serve({}) }), /could not download/);

  await assert.rejects(ensureProgram(p, { ...on, arch: "arm64" }), /no program for linux-arm64/);
  await assert.rejects(ensureProgram({ ...p, release: undefined }, on), /only with a release/);
  await assert.rejects(ensureProgram({ ...p, release: { source: "https://evil.example/o/r", tag: "v1" } }, on), /github\.com/);
  await assert.rejects(ensureProgram({ ...p, id: "../x" }, on), /invalid mod ID/);
});

test("a local build is remembered; no name leads out of the mod's folder, no release runs unchecked", async (t) => {
  const dir = temp(t), on = { dir, platform: "linux", arch: "x64" }, { release: _, ...local } = program({ "linux-x64": { file: "demo" } });
  await assert.rejects(ensureProgram(local, on), /tg dev host/);
  assert.equal(lastProgram("demo", dir), undefined);
  await storeLocalProgram("demo", { file: "demo" }, Buffer.from("x"), dir);
  assert.equal(await ensureProgram(local, on), join(dir, "demo/local/demo"));
  assert.deepEqual(lastProgram("demo", dir), local);

  await assert.rejects(ensureProgram(program({ "linux-x64": { file: "demo" } }), on), /no SHA-256/);
  writeFileSync(join(dir, "outside"), "x");
  for (const file of [{ file: "../../outside" }, { file: "a.tar.gz", run: "../../outside" }, { file: "a.tar.gz", run: "/bin/sh" }, { file: "outside", sha256: "../.." }, { file: ".." }])
    await assert.rejects(ensureProgram({ ...local, host: { "linux-x64": file } }, on), /invalid program file/, JSON.stringify(file));
});

test("a .tar.gz is unpacked, and must hold the program", async (t) => {
  const dir = temp(t), src = join(dir, "src");
  mkdirSync(src);
  writeFileSync(join(src, "demo"), "x"); writeFileSync(join(src, "lib.so"), "y");
  assert.equal(spawnSync("tar", ["-czf", "../a.tar.gz", "."], { cwd: src }).status, 0);
  const bytes = readFileSync(join(dir, "a.tar.gz")), file = { file: "a.tar.gz", run: "demo", sha256: sha(bytes) };
  const on = { dir: join(dir, "p"), platform: "linux", arch: "x64", fetcher: serve({ "a.tar.gz": bytes }) };
  await assert.rejects(ensureProgram(program({ "linux-x64": { ...file, run: "other" } }), on), /has no other/);
  const path = await ensureProgram(program({ "linux-x64": file }), on);
  assert.deepEqual(readdirSync(join(path, "..")).sort(), ["demo", "lib.so"]);

  if (process.platform === "win32") return;
  const outside = join(dir, "outside");
  writeFileSync(outside, "x", { mode: 0o600 });
  rmSync(join(src, "demo")); symlinkSync(outside, join(src, "demo"));
  assert.equal(spawnSync("tar", ["-czf", "../b.tar.gz", "."], { cwd: src }).status, 0);
  const link = readFileSync(join(dir, "b.tar.gz")), linked = { file: "b.tar.gz", run: "demo", sha256: sha(link) };
  await assert.rejects(ensureProgram(program({ "linux-x64": linked }), { ...on, fetcher: serve({ "b.tar.gz": link }) }), /has no file demo/);
  assert.equal(statSync(outside).mode & 0o777, 0o600);
});

test("an .mjs is built from host/index.ts, pinned when packed, and runs in tg's Node with its packages", async (t) => {
  const mod = temp(t), programs = temp(t);
  mkdirSync(join(mod, "host"));
  writeFileSync(join(mod, "mod.json"), JSON.stringify(manifest({ any: { file: "demo-test.mjs" } })));
  writeFileSync(join(mod, "host/index.ts"), `import { device } from "#tg/core/contract.ts";
    import { panelLimits } from "#tg/panel";
    const { usb } = await import("usb");
    process.stdin.on("data", (b: Buffer) => process.stdout.write(b.toString().toUpperCase())).on("end", () => process.exit(3));
    process.stderr.write([typeof usb, typeof panelLimits, device.usb.vid, ...process.argv.slice(2)].join(","));`);
  process.env.TG_PROGRAMS = programs;
  t.after(() => { delete process.env.TG_PROGRAMS; rmSync(join(REPO, "out/host/demo"), { recursive: true, force: true }); });
  const { dir } = await buildHost(REPO, mod);
  const m = validateManifest(manifest({ any: { file: "demo-test.mjs" } }));
  assert.equal((await pinHost(m, dir)).host!.any.sha256, sha(readFileSync(join(dir, "demo-test.mjs"))));
  const path = await ensureProgram({ id: "demo", name: "Demo", version: "1.0.0", host: m.host! });
  const c = programCommand(path, ["a b", "--json"], join(REPO, "bin/tg.js"));
  const r = spawnSync(c.command, c.args, { env: c.env, input: "hello", encoding: "utf8" });
  assert.deepEqual([r.status, r.stdout, r.stderr], [3, "HELLO", "object,object,11427,a b,--json"]);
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
