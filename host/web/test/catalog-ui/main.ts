// The marketplace page of the web app, mounted with a fake marketplace proxy and a fake installed snapshot, for
// the browser test of the catalog's repository dropdown. ?scenario=local: as installed, with a local checkout of alpha.
// ?scenario=local-update: a local build 1.5.0 of alpha is installed and the checkout is 2.0.0; ?scenario=local-only: the
// same with nothing listed in the marketplace. ?scenario=installed: alpha is installed from repository A at
// a release the marketplace lists; ?scenario=unlisted: from A at a release it no longer lists. Repositories A and
// B both list alpha 1.0.0. ?scenario=legacy: alpha 0.5.0 is installed from before the marketplace.
// ?scenario=newest: as update, with 1.1.0 installed.
// ?scenario=update: as installed, and A also lists 1.1.0; ?scenario=late-update: only once the test calls publish().
import { mount, unmount } from "svelte";
import { validateManifest } from "../../../core/src/mod/manifest.ts";
import type { ModReleaseMeta } from "../../../core/src/mod/release.ts";
import MarketplaceInstall from "../../src/lib/components/MarketplaceInstall.svelte";
import { app, localMods } from "./app.ts";

const A = "https://github.com/owner-a/alpha-mod";
const B = "https://github.com/owner-b/alpha-mod";
const digest = (letter: string) => letter.repeat(64);
const manifest = (version: string) => validateManifest({
  schema: 3, id: "alpha", name: "Alpha", summary: `Alpha as of ${version}`, version, sdk: "^1.0.0",
  platforms: { zv902: "^1.0.0" }, build: { preload: { src: ["main.c"] } },
});
const release = (version: string, sha: string) => ({ tag: `v${version}`, releaseId: 1, mods: { alpha: [{
  assetId: 1, sha256: sha, size: 1, downloads: 1, attestations: [], manifest: manifest(version),
}] } });
const repo = (url: string, sha: string, newer = false) => ({
  url, stars: 1, releases: [...(newer ? [release("1.1.0", digest("e"))] : []), release("1.0.0", sha)],
});

const json = (value: unknown) => Response.json(value);
globalThis.fetch = async (input) => {
  const url = new URL(String(input));
  const repos = scenario === "local-only" ? [] : [repo(A, digest("a"), published), repo(B, digest("b"))];
  if (url.pathname === "/repos") return json({ repos });
  // a mod's page asks for its own repository only
  const own = repos.find((item) => url.pathname === `/repos/${item.url.replace("https://", "")}`);
  if (own) return json(own);
  return new Response("not found", { status: 404 });
};

const scenario = new URLSearchParams(location.search).get("scenario");
let published = scenario === "update" || scenario === "newest";
const listed = scenario !== "unlisted";
const localInstalled = scenario === "local-update" || scenario === "local-only";
if (scenario === "local" || localInstalled) {
  localMods.push({ id: "alpha", directory: "alpha" });
  app.bundle = { meta: { version: "1.0.0", sdk: "1.4.0", mods: [] } };
  app.localBundle = { meta: { version: "1.0.0", sdk: "1.4.0", mods: [{ manifest: manifest("2.0.0") }] }, files: new Map() };
}
app.snapshot = {
  dir: "/data/tinkerglass", version: "1.0.0",
  mods: [{
    id: "alpha", version: listed ? "1.0.0" : "0.9.0",
    release: {
      identity: { schema: 1, source: A, tag: listed ? "v1.0.0" : "v0.9.0", releaseId: 1, assetId: 1, sha256: digest(listed ? "a" : "c") },
      manifest: manifest(listed ? "1.0.0" : "0.9.0"), files: [],
    },
  }],
};
if (localInstalled) {
  app.snapshot.mods = [{ id: "alpha", version: "1.5.0", release: null,
    local: { sha256: digest("d"), meta: { manifest: manifest("1.5.0") } as ModReleaseMeta } }];
}
if (scenario === "newest") {
  const [own] = app.snapshot.mods, release = own.release!;
  app.snapshot.mods = [{ ...own, version: "1.1.0", release: { ...release, manifest: manifest("1.1.0"),
    identity: { ...release.identity, tag: "v1.1.0", sha256: digest("e") } } }];
}
if (scenario === "legacy") app.snapshot.mods = [{ id: "alpha", version: "0.5.0", release: null }];
const page = mount(MarketplaceInstall, { target: document.getElementById("app")! });
/** the full check's plan for alpha 1.0.0 of repository B in place of A's, as app.previewMarketplace returns it */
const planOfB = () => {
  const from = { version: "1.0.0", identity: app.snapshot!.mods[0].release!.identity };
  return {
    snapshot: app.snapshot, bootStart: false, downgrade: null, localBuild: false, trustedIds: [] as string[],
    prepared: { bundle: null, plan: { version: "1.0.0", dir: "v1.0.0-test", files: [], index: "", mods: [{ manifest: manifest("1.0.0"), files: [] }], warnings: [] as string[] },
      changes: [{ id: "alpha", action: "replace-source", from,
        to: { version: "1.0.0", identity: { ...from.identity, source: B, sha256: digest("b") }, capabilities: [] as string[], panel: false } }] },
  };
};
/** the same for going back from alpha 1.1.0 to 1.0.0 of repository A */
const planBack = () => {
  const plan = planOfB(), [change] = plan.prepared.changes;
  const from = { version: "1.1.0", identity: app.snapshot!.mods[0].release!.identity };
  const to = { ...change.to, identity: { ...from.identity, tag: "v1.0.0", sha256: digest("a") } };
  return { ...plan, prepared: { ...plan.prepared, changes: [{ ...change, action: "update", from, to }] } };
};
Object.assign(globalThis, { app, planOfB, planBack, leave: () => unmount(page), publish: () => { published = true; } });
