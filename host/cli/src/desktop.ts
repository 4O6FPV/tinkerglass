// tg dev desktop: the desktop app (host/desktop) for this computer, from the site to the installers.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { act, dev, ROOT } from "./registry.ts";

dev.command("desktop").description("build the desktop app for this computer: the site with its device bundles, then the installers in out/desktop/dist")
  .option("--bundle <zips>", "use these built core-only device bundles (comma-separated) instead of building")
  .option("--no-site", "reuse the site in host/web/build")
  .option("--dir", "only the unpacked app, no installers (fast)")
  .action(act<{ bundle?: string; site: boolean; dir?: boolean }>(({ opts, out, json }) => {
    const desktop = join(ROOT, "host/desktop"), stdio = json ? "ignore" : "inherit";
    const node = (...args: string[]) => execFileSync(process.execPath, args, { cwd: ROOT, stdio });
    if (!existsSync(join(desktop, "node_modules/electron-builder"))) throw new Error("the desktop app's build tools are missing: pnpm --dir host/desktop install");
    if (opts.site) node("bin/tg.js", "web", "--build", ...(opts.bundle ? [`--bundle=${opts.bundle}`] : []));
    node("host/release/pack-npm.mjs");
    node(join(desktop, "build.mjs"), ...(opts.dir ? ["--dir"] : []));
    out("the desktop app is in out/desktop/dist", { ok: true, dir: "out/desktop/dist" });
  }));
