import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { sha256Hex } from "../../core/src/bundle.ts";
import { device } from "../../core/src/contract.ts";
import { writeModRelease, type ModReleaseMeta } from "../../core/src/mod/release.ts";
import { modSource } from "../../core/src/mod/source.ts";
import { addBrowserRepository, clearTrustCache, downloadBrowserMod, downloadSelectedMod, listKnownMods, proxyUrl, trustedMod, trustOf } from "../src/lib/mod-proxy.ts";
import { assessBundle } from "../../core/src/mod/trust.ts";

test("trust needs a verified attestation of this archive from the organization or a maintainer", async () => {
  const fixture = JSON.parse(readFileSync(new URL("../../core/test/fixtures/attestation-set.json", import.meta.url), "utf8"));
  const bundle = fixture.bundles[0];
  const source = modSource("https://github.com/stv0g/tinkerglass-mod-doom");
  // the fixture was built in stv0g's repository: a maintainer by GitHub account, in this policy
  const policy = { org: "tinkerglass-org", maintainers: ["stv0g"] };
  const roles = async (src: typeof source, tag: string, digest: string) => (await assessBundle(bundle, src, tag, digest, policy)).roles;
  assert.deepEqual(await roles(source, "v0.8.1", fixture.sha256), ["provenance", "maintainer"]);
  assert.deepEqual(await roles(source, "v0.8.2", fixture.sha256), ["maintainer"], "provenance is for the exact tag");
  assert.deepEqual(await roles(source, "v0.8.1", "0".repeat(64)), [], "and for the exact archive");
  assert.deepEqual(await roles(modSource("https://github.com/other/example"), "v0.8.1", fixture.sha256), ["maintainer"],
    "a maintainer's attestation vouches for another repository's archive");
  const original = globalThis.fetch;
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://site.example") });
  try {
    clearTrustCache();
    globalThis.fetch = async () => Response.json({ bundles: fixture.bundles, githubIds: [null] });
    // with the real policy that signer is neither the organization nor a listed maintainer
    assert.equal(await trustedMod(source, "v0.8.1", "doom", fixture.sha256), false);
    assert.equal(await trustedMod(modSource("https://github.com/tinkerglass-org/example"), "v0.8.1", "doom", fixture.sha256), false);
    await assert.rejects(trustedMod(source, "v0.8.1", "doom", "0".repeat(64)), /does not match the archive/);
    clearTrustCache();
    globalThis.fetch = async () => Response.json({ bundles: [], githubIds: [] });
    assert.equal(await trustedMod(source, "v0.8.1", "doom", fixture.sha256), false);
    assert.equal((await trustOf(source, "v0.8.1", "doom", fixture.sha256, [])).provenance, false, "no attestations listed, no lookup");
  } finally {
    clearTrustCache();
    globalThis.fetch = original;
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("marketplace defaults to the hosted proxy regardless of site origin", () => {
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://site.example") });
  try { assert.equal(proxyUrl(), "https://api.tinkerglass.org"); }
  finally {
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("marketplace UI errors hide transport terminology and preserve failure details", async () => {
  const fetch = globalThis.fetch;
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://tinkerglass.example") });
  const source = modSource("https://github.com/owner/example");
  try {
    globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
    await assert.rejects(listKnownMods(), /cannot reach the marketplace/);
    await assert.rejects(downloadBrowserMod(source, undefined, true), /cannot reach the marketplace/);

    globalThis.fetch = async () => Response.json({ error: "mod not seen by this proxy" }, { status: 404 });
    await assert.rejects(downloadBrowserMod(source, undefined, true), /marketplace: mod not seen by this marketplace/);

    globalThis.fetch = async () => Response.json({ error: "release changed upstream; refusing" }, { status: 502 });
    await assert.rejects(downloadBrowserMod(source, undefined, true), /marketplace: release changed upstream; refusing/);

    globalThis.fetch = async () => Response.json({
      error: `${source.url} is not a tinkerglass mod repository: add the "tinkerglass-mod" topic in the GitHub repository's About settings.`,
    }, { status: 422 });
    await assert.rejects(addBrowserRepository(source.url, [], "1.0.1600", device.sdk, true),
      /marketplace: https:\/\/github.com\/owner\/example is not a tinkerglass mod repository: add the "tinkerglass-mod" topic/);
    globalThis.fetch = async () => Response.json({
      error: "rate limit exceeded: 5 upstream requests per minute per IP; retry in 42 seconds",
    }, { status: 429, headers: { "retry-after": "42" } });
    await assert.rejects(addBrowserRepository(source.url, [], "1.0.1600", device.sdk, true), /marketplace: rate limit exceeded: .*retry in 42 seconds/);
  } finally {
    clearTrustCache();
    globalThis.fetch = fetch;
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("add repository announces an exact tag and selects a verified variant", async () => {
  const fetch = globalThis.fetch;
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://tinkerglass.example") });
  const source = "https://github.com/owner/example";
  const data = new TextEncoder().encode("library");
  const path = "mods/alpha/alpha.so";
  const meta: ModReleaseMeta = {
    schema: 1, sdk: device.sdk,
    manifest: { schema: 3, id: "alpha", name: "Alpha", summary: "Example", version: "1.0.0",
      platforms: { zv902: "1.0.1600" },
      sdk: "^1.0.0", build: { preload: { src: ["main.c"] } } },
    files: [{ path, size: data.length, sha256: await sha256Hex(data), mode: "0644", label: "lib" }],
  };
  const archive = writeModRelease(meta, new Map([[path, data]]));
  const alternate = writeModRelease({ ...meta, manifest: { ...meta.manifest, summary: "Alternative" } },
    new Map([[path, data]]));
  const newer = writeModRelease({ ...meta, sdk: "999.0.0" }, new Map([[path, data]]));
  let requests = 0;
  try {
    const sha = await sha256Hex(archive);
    const alternateSha = await sha256Hex(alternate);
    const newerSha = await sha256Hex(newer);
    const archives = new Map([[sha, archive], [alternateSha, alternate], [newerSha, newer]]);
    const makeRepo = (yanked?: string) => ({
      url: source, releases: [{ tag: "v1.0.0", releaseId: 1, mods: { alpha: [{
        assetId: 2, sha256: sha, size: archive.length, manifest: meta.manifest,
        ...(yanked !== undefined ? { yanked } : {}),
      }] } }],
    });
    let announcement = makeRepo();
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/-/latest") && init?.method === "POST")
        return Response.json({ tag: "v1.0.0", repo: announcement });
      if (url.endsWith("/repos")) return Response.json({ repos: [announcement] });
      if (url.endsWith("/repos/github.com/owner/example")) return Response.json(announcement);
      if (url.endsWith("/-/stars")) return Response.json({ stars: 4 });
      if (url.endsWith("/-/mods/alpha/downloads")) return Response.json({ downloads: 0 });
      if (url.endsWith("/-/releases/v1.0.0/mods"))
        return Response.json({ mods: announcement.releases[0].mods });
      if (new URL(url).pathname.endsWith("/attestations")) return Response.json({ bundles: [], githubIds: [], github: null });
      if (url.endsWith("/archive")) {
        requests++;
        const digest = url.split("/").at(-2)!;
        const bytes = archives.get(digest);
        if (!bytes) throw new Error(`unexpected archive ${digest}`);
        return new Response(bytes, { headers: {
          "x-mod-tag": "v1.0.0", "x-mod-sha256": digest, "x-mod-release-id": "1", "x-mod-asset-id": "2",
        } });
      }
      throw new Error(`unexpected marketplace request: ${url}`);
    };
    await assert.rejects(addBrowserRepository(`${source} ${source}`, [], "1.0.1600"), /one repository URL at a time/);
    await assert.rejects(addBrowserRepository("javascript:alert(1)", [], "1.0.1600"), /expected an HTTPS/);
    await assert.rejects(addBrowserRepository("https://github.com/OWNER/Example.git", [source], "1.0.1600"), /already selected/);
    await assert.rejects(addBrowserRepository(source, [], ""), /known firmware/);
    assert.equal(requests, 0);
    await assert.rejects(addBrowserRepository(source, [], "1.0.1600"), /is not trusted \(no attestation stored\)/);
    const added = await addBrowserRepository("https://github.com/OWNER/Example.git", [], "1.0.1600", device.sdk, true);
    assert.deepEqual(added.map(({ id, tag }) => [id, tag]), [["alpha", "v1.0.0"]]);
    const live = globalThis.fetch;
    globalThis.fetch = async (input, init) => String(input).endsWith("/repos") ? Response.json({ repos: [] }) : live(input, init);
    assert.equal((await addBrowserRepository(source, [], "1.0.1600", device.sdk, true)).length, 1, "a shared cache may still serve the list from before");
    globalThis.fetch = live;
    await assert.rejects(addBrowserRepository(source, [], "1.0.1600", "2.0.0", true), /No non-yanked variants are compatible/);
    announcement.releases[0].mods.alpha.unshift({
      assetId: 3, sha256: "0".repeat(64), size: archive.length,
      manifest: { ...meta.manifest, platforms: { zv902: "2.0.0" } },
    });
    assert.equal((await addBrowserRepository(source, [], "1.0.1600", device.sdk, true))[0].sha256, sha);
    announcement.releases[0].mods.alpha.pop();
    await assert.rejects(addBrowserRepository(source, [], "1.0.1600", device.sdk, true), /No non-yanked variants are compatible/);
    announcement = makeRepo();
    announcement.releases[0].mods.alpha.unshift({
      assetId: 3, sha256: newerSha, size: newer.length, manifest: meta.manifest,
    });
    assert.equal((await addBrowserRepository(source, [], "1.0.1600", device.sdk, true))[0].sha256, sha);
    announcement.releases[0].mods.alpha[0] = {
      assetId: 3, sha256: alternateSha, size: alternate.length, manifest: meta.manifest,
    };
    await assert.rejects(addBrowserRepository(source, [], "1.0.1600", device.sdk, true), /select a variant explicitly/);
    announcement = makeRepo();
    const before = requests;
    const calls: string[] = [];
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => { calls.push(String(input)); return previousFetch(input, init); };
    const selected = await downloadSelectedMod({ source: modSource(source), id: "alpha", tag: "v1.0.0", sha256: sha }, true);
    assert.equal(selected.tag, "v1.0.0");
    assert.ok(calls.some((url) => url.endsWith(`/releases/v1.0.0/mods/alpha/variants/${sha}/archive`)));
    assert.equal(requests, before + 1);
    globalThis.fetch = async (input) => {
      const url = String(input);
      return Response.json({ tag: "v1.0.0", repo: { ...makeRepo(), url: "https://github.com/other/example" } });
    };
    await assert.rejects(addBrowserRepository(source, [], "1.0.1600", device.sdk, true), /invalid marketplace announcement/);
    announcement = makeRepo("unsafe");
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/-/latest")) return Response.json({ tag: "v1.0.0", repo: announcement });
      if (url.endsWith("/repos")) return Response.json({ repos: [announcement] });
      if (url.endsWith("/repos/github.com/owner/example")) return Response.json(announcement);
      if (url.endsWith("/-/stars")) return Response.json({ stars: 4 });
      if (url.endsWith("/-/mods/alpha/downloads")) return Response.json({ downloads: 0 });
      if (new URL(url).pathname.endsWith("/attestations")) return Response.json({ bundles: [], githubIds: [], github: null });
      throw new Error(`unexpected yanked lookup: ${url}`);
    };
    await assert.rejects(addBrowserRepository(source, [], "1.0.1600", device.sdk, true), /marketplace: yanked: unsafe/);
    announcement = makeRepo("");
    await assert.rejects(addBrowserRepository(source, [], "1.0.1600", device.sdk, true), /marketplace: yanked$/);
  } finally {
    clearTrustCache();
    globalThis.fetch = fetch;
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("trustOf caches verified results, deduplicates concurrent calls, and skips caching failures", async () => {
  const originalFetch = globalThis.fetch;
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://tinkerglass.example") });
  const source = modSource("https://github.com/owner/example");
  const listed = (...types: string[]) => types.map((type) => ({ type }));
  let calls = 0;
  let fail = false;
  let release!: () => void;
  let hold: Promise<void> | null = null;
  const fixture = JSON.parse(readFileSync(new URL("../../core/test/fixtures/attestation-set.json", import.meta.url), "utf8"));
  const bundles = fixture.bundles.slice(0, 1);
  const digest: string = fixture.sha256;
  try {
    clearTrustCache();
    globalThis.fetch = async () => {
      calls++;
      if (hold) await hold;
      if (fail) throw new TypeError("fetch failed");
      return Response.json({ bundles, githubIds: [null] });
    };
    hold = new Promise<void>((resolve) => { release = resolve; });
    const first = trustOf(source, "v1.0.0", "alpha", digest, listed("a"));
    const second = trustOf(source, "v1.0.0", "alpha", digest, listed("a"));
    release();
    hold = null;
    await Promise.all([first, second]);
    assert.equal(calls, 1, "concurrent identical lookups share one request");
    await trustOf(source, "v1.0.0", "alpha", digest, listed("a"));
    assert.equal(calls, 1, "subsequent lookup hits the cache");
    await trustOf(source, "v1.0.0", "alpha", digest, listed("b"));
    assert.equal(calls, 2, "as many attestations but others invalidate the cached entry");
    await trustOf(source, "v1.0.0", "alpha", digest, listed("b", "c"));
    await trustOf(source, "v1.0.0", "alpha", digest, listed("b", "c"));
    assert.equal(calls, 4, "fewer bundles than listed are not remembered");
    await trustOf(source, "v1.0.0", "alpha", digest, listed("a"));
    await trustOf(source, "v1.0.0", "alpha", digest, []);
    await trustOf(source, "v1.0.0", "alpha", digest, listed("a"));
    assert.equal(calls, 5, "a listing without attestations drops what was held");
    await trustOf(source, "v1.0.0", "alpha", digest);
    assert.equal(calls, 6, "without a listing the cache is bypassed");

    fail = true;
    await assert.rejects(trustOf(source, "v1.0.0", "beta", digest, listed("a")), /cannot reach the marketplace/);
    fail = false;
    await trustOf(source, "v1.0.0", "beta", digest, listed("a"));
    assert.equal(calls, 8, "failed lookup is not cached and retries");
  } finally {
    clearTrustCache();
    globalThis.fetch = originalFetch;
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

test("listing verifies nothing; a variant's attestations are fetched once, when its trust is checked", async () => {
  const fixture = JSON.parse(readFileSync(new URL("../../core/test/fixtures/attestation-set.json", import.meta.url), "utf8"));
  const original = { fetch: globalThis.fetch, caches: Object.getOwnPropertyDescriptor(globalThis, "caches"),
    location: Object.getOwnPropertyDescriptor(globalThis, "location") };
  const entries = new Map<string, Response>();
  const cache = { match: async (url: string) => entries.get(url)?.clone(), put: async (url: string, r: Response) => void entries.set(url, r) };
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { open: async () => cache } });
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("https://tinkerglass.example") });
  const source = modSource("https://github.com/tinkerglass-org/alpha");
  const manifest = {
    schema: 3, id: "alpha", name: "Alpha", summary: "Example", version: "1.0.0",
    platforms: { zv902: "1.0.1600" }, sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
  };
  let attestationRequests = 0;
  try {
    clearTrustCache();
    globalThis.fetch = async (input) => {
      if (String(input).endsWith("/repos")) return Response.json({ repos: [{ url: source.url, releases: [{
        tag: "v1.0.0", releaseId: 1, mods: { alpha: [{ assetId: 1, sha256: fixture.sha256, size: 10, manifest,
          attestations: [{ type: "https://slsa.dev/provenance/v1", issuer: "https://token.actions.githubusercontent.com",
            repository: "https://github.com/tinkerglass-org/alpha", ref: "refs/tags/v1.0.0" }] }] } }] }] });
      attestationRequests++;
      return Response.json({ bundles: fixture.bundles, githubIds: [null] });
    };
    const [mod] = await listKnownMods();
    assert.equal(attestationRequests, 0);
    // filtering goes by what the listing claims; verifying the bundles themselves can say otherwise
    assert.deepEqual([mod.trust.org, mod.trusted], [true, true]);
    const check = () => trustOf(source, mod.tag, mod.id, mod.sha256, mod.attestations);
    assert.equal((await check()).org, false);
    await Promise.all([check(), check()]);
    clearTrustCache();                          // a reload: the bundles come from Cache Storage
    await check();
    assert.equal(attestationRequests, 1);
  } finally {
    clearTrustCache();
    globalThis.fetch = original.fetch;
    for (const key of ["caches", "location"] as const) {
      const before = original[key];
      if (before) Object.defineProperty(globalThis, key, before); else Reflect.deleteProperty(globalThis, key);
    }
  }
});
