// SvelteKit static output: pages are prerendered except dynamic mod details;
// /app runs client-only (WebUSB). TG_BASE sets the base path, e.g.
// /tinkerglass for a GitHub project page or /pr-42 for a preview.
import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { buildVersion } from "../cli/src/build.ts";
import { livePanels } from "../cli/src/panel-dev.ts";
import { modProxy } from "../cli/src/proxy-dev.ts";

const repo = fileURLToPath(new URL("../..", import.meta.url));
// the mod bundle `tg web` / CI copied in: the app and the service worker accept only this one
// (site.ts BUNDLE_SHA256), so a page never installs a bundle from another deploy
const bundle = fileURLToPath(new URL("static/bundle/tinkerglass.zip", import.meta.url));
const bundleSha256 = existsSync(bundle) ? createHash("sha256").update(readFileSync(bundle)).digest("hex") : "";
const base = (process.env.TG_BASE ?? "") as "" | `/${string}`;
const staticAdapter = adapter({ strict: true, fallback: "fallback.html" });

export default defineConfig({
  plugins: [
    modProxy(),
    livePanels(repo, JSON.parse(process.env.TG_LIVE_PANEL_MODS ?? "[]"), process.env.TG_LIVE_BUNDLE_DIR),
    sveltekit({
      adapter: {
        ...staticAdapter,
        async adapt(builder) {
          await staticAdapter.adapt(builder);
          writeFileSync(fileURLToPath(new URL("build/_redirects", import.meta.url)),
            `${base}/mod/local ${base}/fallback 200\n${base}/mod/local/ ${base}/fallback 200\n` +
            `${base}/mod/local/:dir ${base}/fallback 200\n${base}/mod/local/:dir/ ${base}/fallback 200\n` +
            `${base}/mod/installed/:id ${base}/fallback 200\n${base}/mod/installed/:id/ ${base}/fallback 200\n` +
            `${base}/mod/:host/:owner/:repo ${base}/fallback 200\n${base}/mod/:host/:owner/:repo/ ${base}/fallback 200\n` +
            `${base}/mod/:host/:owner/:repo/:tag ${base}/fallback 200\n${base}/mod/:host/:owner/:repo/:tag/ ${base}/fallback 200\n`);
        },
      },
      paths: { base },
      // registered by the page (lib/update.svelte.ts): production builds only, with an update prompt
      serviceWorker: { register: false },
    }),
  ],
  define: {
    "import.meta.env.VITE_TG_BUNDLE_SHA256": JSON.stringify(bundleSha256),
    // the mod bundle's version rule (buildVersion: -dev-/-pr- suffixes), so the footer matches it
    "import.meta.env.VITE_TG_VERSION": JSON.stringify(buildVersion(repo)),
  },
  // host/core, contract/ and mods/*/web live outside host/web
  server: { fs: { allow: [repo] }, port: 5173 },
});
