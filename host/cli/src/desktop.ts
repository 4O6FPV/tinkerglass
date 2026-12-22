// tg desktop and tg dev desktop: the desktop app (host/desktop) from this checkout, to try it or to make its installers.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { act, dev, program, requireCheckout, ROOT, type Run } from "./registry.ts";

const DESKTOP = join(ROOT, "host/desktop");

interface BuildOpts { bundle?: string; site: boolean }

/** Build the app: the site with its device bundles, the CLI, then host/desktop/build.mjs. */
function buildApp({ opts, json }: Run<BuildOpts>, ...args: string[]): void {
  const stdio = json ? "ignore" : "inherit";
  const node = (...a: string[]) => execFileSync(process.execPath, a, { cwd: ROOT, stdio });
  if (!existsSync(join(DESKTOP, "node_modules/electron-builder")))
    execFileSync("pnpm", ["--dir", "host/desktop", "install", "--frozen-lockfile"], { cwd: ROOT, stdio, shell: process.platform === "win32" });
  if (opts.site) node("bin/tg.js", "web", "--build", ...(opts.bundle ? [`--bundle=${opts.bundle}`] : []));
  node("host/release/pack-npm.mjs");
  node(join(DESKTOP, "build.mjs"), ...args);
}

const buildOptions = (c: typeof dev) => c
  .option("--bundle <zips>", "use these built core-only device bundles (comma-separated) instead of building")
  .option("--no-site", "reuse the site in host/web/build");

buildOptions(program.command("desktop").description("build the desktop app from this checkout and start it"))
  .action(act<BuildOpts>((r) => {
    requireCheckout("tg desktop");
    buildApp(r, "--app");
    // the electron package's main export is the path of its program
    const electron = createRequire(join(DESKTOP, "package.json"))("electron") as unknown as string;
    execFileSync(electron, [join(ROOT, "out/desktop/app")], { stdio: r.json ? "ignore" : "inherit" });
  }));

buildOptions(dev.command("desktop").description("build the desktop app's installers for this computer, in out/desktop/dist"))
  .option("--dir", "only the unpacked app, no installers (fast)")
  .action(act<BuildOpts & { dir?: boolean }>((r) => {
    buildApp(r, ...(r.opts.dir ? ["--dir"] : []));
    r.out("the desktop app is in out/desktop/dist", { ok: true, dir: "out/desktop/dist" });
  }));
