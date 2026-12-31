// tg dev host and tg dev pack --host: the program a mod has for the PC (host/cli/src/mod-program.ts runs it).
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256Hex } from "../../core/src/bundle.ts";
import { targetPlatform } from "../../core/src/contract.ts";
import { hostFile, validateManifest, type HostFile, type Manifest } from "../../core/src/mod/manifest.ts";
import { storeLocalProgram, tar } from "./mod-program.ts";

const manifestOf = (dir: string) => validateManifest(JSON.parse(readFileSync(join(dir, "mod.json"), "utf8")), dir, targetPlatform());

/** Bundle the mod's host/index.ts into the .mjs that `run` starts, and pack it as the archive its manifest names, in out/host/<id>. */
async function buildJs(root: string, dir: string, id: string, { file, run }: HostFile): Promise<string> {
  const out = join(root, "out/host", id), files = join(out, "files"), entry = run.find((arg) => /^\.\/.+\.mjs$/.test(arg));
  if (run[0] !== "node" || !entry) throw new Error(`host/index.ts becomes a Node program: \`run\` must be like ["node", "./main.mjs"]`);
  rmSync(files, { recursive: true, force: true });
  mkdirSync(files, { recursive: true });
  const { build } = await import("esbuild");   // the installed package has none
  await build({
    entryPoints: [join(dir, "host/index.ts")], outfile: join(files, entry),
    bundle: true, platform: "node", format: "esm", target: "node24", external: ["usb", "koffi"], legalComments: "none", logLevel: "warning",
    // a bundled CommonJS package may still call require
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    nodePaths: [join(root, "node_modules")],
    alias: { "#tg/core": join(root, "host/core/src"), "#tg/cli": join(root, "host/cli/src"), "#tg/panel": join(root, "device/sdk/panel.ts") },
  });
  await tar(["-czf", file, "-C", "files", "."], out);
  return out;
}

/** Build (host/index.ts) or take from `from` the program for this computer, and keep it for the mod's local build. */
export async function buildHost(root: string, modDir: string, from?: string): Promise<{ dir: string; file: string }> {
  const dir = resolve(modDir), manifest = manifestOf(dir), file = hostFile(manifest.host, process.platform, process.arch);
  if (!file) throw new Error(`${manifest.id} declares no program for ${process.platform}-${process.arch} (host in mod.json)`);
  if (!from && !existsSync(join(dir, "host/index.ts"))) throw new Error(`--from=<dir> must name the folder with the built ${file.file}: there is no host/index.ts to build it from`);
  const built = from ? resolve(from) : await buildJs(root, dir, manifest.id, file);
  await storeLocalProgram(manifest.id, file, readFileSync(join(built, file.file)));
  return { dir: built, file: file.file };
}

/** The manifest with the SHA-256 of every program file, all of which are in `dir`. */
export async function pinHost(manifest: Manifest, dir: string): Promise<Manifest> {
  if (!manifest.host) throw new Error("--host is only for a mod with `host` in its mod.json");
  const host = await Promise.all(Object.entries(manifest.host).map(async ([key, file]) =>
    [key, { ...file, sha256: await sha256Hex(new Uint8Array(readFileSync(join(resolve(dir), file.file)))) }] as const));
  return { ...manifest, host: Object.fromEntries(host) };
}
