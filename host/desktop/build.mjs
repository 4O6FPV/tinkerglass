// The desktop app from the npm package (out/npm, host/release/pack-npm.mjs: the compiled CLI and the site with its device
// bundles) and src/. `pnpm tg dev desktop` runs it after making that package.
// Usage: node host/desktop/build.mjs [--npm=out/npm] [--dir | --app]   (--dir: unpacked, no installers; --app: only out/desktop/app)
// Output: out/desktop/app (what goes in), out/desktop/dist (the installers, and the update files of a release)
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { addNotices, bundledPackages } from "../release/notices.mjs";

const here = dirname(fileURLToPath(import.meta.url)), root = resolve(here, "../..");
const npm = resolve(process.argv.find((a) => a.startsWith("--npm="))?.slice(6) ?? join(root, "out/npm"));
const out = join(root, "out/desktop"), app = join(out, "app"), dist = join(out, "dist");
if (!existsSync(join(npm, "dist/tg.js"))) throw new Error(`${npm} is no npm package (host/release/pack-npm.mjs makes it)`);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(app, "node_modules"), { recursive: true });
for (const f of ["dist", "site", "LICENSE", "NOTICE", "THIRD-PARTY-NOTICES"]) cpSync(join(npm, f), join(app, f), { recursive: true });
const { metafile } = await build({
  entryPoints: { main: join(here, "src/main.ts"), preload: join(here, "src/preload.ts") },
  outdir: join(app, "dist"), outExtension: { ".js": ".cjs" },
  bundle: true, platform: "node", format: "cjs", target: "node24", external: ["electron", "koffi"], metafile: true, legalComments: "none", logLevel: "warning",
});
cpSync(join(here, "assets/trayTemplate@2x.png"), join(app, "dist/trayTemplate@2x.png"));
const pkg = JSON.parse(readFileSync(join(npm, "package.json"), "utf8"));
writeFileSync(join(app, "package.json"), JSON.stringify({
  name: pkg.name, version: pkg.version, description: pkg.description, license: pkg.license, homepage: pkg.homepage, author: "tinkerglass contributors",
  type: "module", main: "dist/main.cjs", desktopName: "tinkerglass.desktop",
}, null, 2) + "\n");

// the CLI's native modules, with this platform's binary alone: usb (libusb), and on Windows koffi (WinUSB)
const from = createRequire(join(root, "package.json"));
const modules = join(app, "node_modules"), target = `${process.platform}-${process.arch}`;
const usb = realpathSync(dirname(from.resolve("usb/package.json")));
const prebuild = readdirSync(join(usb, "prebuilds")).find((d) => { const [os, arch] = d.split(/-(.*)/); return os === process.platform && arch.split("+").includes(process.arch); });
if (!prebuild) throw new Error(`usb has no binary for ${target}`);
for (const f of ["package.json", "LICENSE", "libusb/COPYING", "dist", join("prebuilds", prebuild)]) if (existsSync(join(usb, f))) cpSync(join(usb, f), join(modules, "usb", f), { recursive: true });
cpSync(realpathSync(dirname(createRequire(join(usb, "package.json")).resolve("node-gyp-build/package.json"))), join(modules, "node-gyp-build"), { recursive: true });
if (process.platform === "win32") {
  // neither package exports its package.json; pnpm puts a package's dependencies beside it
  const koffi = realpathSync(dirname(from.resolve("koffi"))), native = `@koromix/koffi-${target}`;
  // its JavaScript without the C sources beside it
  cpSync(koffi, join(modules, "koffi"), { recursive: true, filter: (f) => !/[\\/](vendor|doc)$/.test(f) && (statSync(f).isDirectory() || /\.(c?js|json|txt)$/.test(f)) });
  cpSync(realpathSync(join(koffi, "..", native)), join(modules, native), { recursive: true });
}
// Electron brings its own licenses
addNotices(join(app, "THIRD-PARTY-NOTICES"), [...bundledPackages(metafile), ...["usb", "node-gyp-build", ...(process.platform === "win32" ? ["koffi"] : [])].map((m) => join(modules, m))]);

if (process.argv.includes("--app")) process.exit(0);

// no version in the installers' names: tinkerglass.org links to releases/latest/download/<name>. Written out here, as
// electron-builder names the processor differently in every format (x64, amd64, x86_64)
const name = `tinkerglass-${{ win32: "windows", darwin: "macos" }[process.platform] ?? process.platform}-${process.arch}`;
const cli = join(here, "node_modules/electron-builder/cli.js");
execFileSync(process.execPath, [cli, "--config", "electron-builder.yml", "--publish", "never", `-c.artifactName=${name}.\${ext}`, ...(process.argv.includes("--dir") ? ["--dir"] : []),
  ...(process.platform === "win32" ? ["-c.compression=maximum"] : [])], { cwd: here, stdio: "inherit" });

// LZMA, which electron-builder does not offer: about a third smaller than its zlib
for (const f of process.platform === "darwin" ? readdirSync(dist).filter((f) => f.endsWith(".dmg")) : []) {
  const small = join(out, f);
  execFileSync("hdiutil", ["convert", join(dist, f), "-format", "ULMO", "-o", small], { stdio: "inherit" });
  renameSync(small, join(dist, f));
}
console.log(`${dist}: tinkerglass ${pkg.version}`);
