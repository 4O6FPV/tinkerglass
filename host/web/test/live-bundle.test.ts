import assert from "node:assert/strict";
import { test } from "node:test";
import type { Bundle } from "../../core/src/bundle.ts";
import { LiveBundleLoader, type LiveBundleState } from "../src/lib/live-bundle.ts";

// a bundle is told apart by its version; the fake dev server answers each request when the test says so
const bundle = (version: string) => ({ source: "local", files: new Map(), meta: { version } }) as unknown as Bundle;
const zipOf = (version: string) => new TextEncoder().encode(version);

function server() {
  const requests: { method: string; answer: (revision: string | Error) => void }[] = [];
  const fetchLive = (method: "GET" | "HEAD") => new Promise<Response>((resolve, reject) => {
    requests.push({ method, answer: (revision) => revision instanceof Error ? reject(revision)
      : resolve(new Response(method === "HEAD" ? null : zipOf(revision), { headers: { "x-tg-revision": revision } })) });
  });
  const read = async (zip: Uint8Array) => bundle(new TextDecoder().decode(zip));
  return { requests, fetchLive, read };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("an older live-bundle load that finishes last does not replace the newer one", async () => {
  const state: LiveBundleState = { bundle: null, revision: null, error: null };
  const dev = server();
  const loader = new LiveBundleLoader(state, dev.fetchLive, dev.read);
  const older = loader.load(), newer = loader.load();
  dev.requests[1].answer("2");
  assert.equal((await newer).bundle.meta.version, "2");
  dev.requests[0].answer("1");
  assert.equal((await older).bundle.meta.version, "1", "its caller still gets what it read");
  assert.deepEqual([state.bundle?.meta.version, state.revision, state.error], ["2", "2", null]);
});

test("a failed live-bundle load keeps the last good bundle and shows its error; an older failure shows nothing", async () => {
  const state: LiveBundleState = { bundle: null, revision: null, error: null };
  const dev = server();
  const loader = new LiveBundleLoader(state, dev.fetchLive, dev.read);
  const first = loader.load();
  dev.requests[0].answer("1");
  await first;
  const failing = loader.load();
  dev.requests[1].answer(new Error("local mod build failed: boom"));
  await assert.rejects(failing, /boom/);
  assert.deepEqual([state.bundle?.meta.version, state.error], ["1", "local mod build failed: boom"]);

  const older = loader.load(), newer = loader.load();
  dev.requests[3].answer("2");
  await newer;
  dev.requests[2].answer(new Error("stale failure"));
  await assert.rejects(older, /stale failure/);
  assert.deepEqual([state.bundle?.meta.version, state.error], ["2", null]);
});

test("a refresh downloads the live bundle only when its revision changed", async () => {
  const state: LiveBundleState = { bundle: null, revision: null, error: null };
  const dev = server();
  const loader = new LiveBundleLoader(state, dev.fetchLive, dev.read);
  const first = loader.load(true);
  await settle();
  assert.equal(dev.requests[0].method, "GET", "nothing loaded yet: no revision to compare");
  dev.requests[0].answer("1");
  await first;

  const same = loader.load(true);
  await settle();
  dev.requests[1].answer("1");
  assert.equal(await same.then((r) => r.bundle), state.bundle);
  assert.deepEqual(dev.requests.map((r) => r.method), ["GET", "HEAD"]);

  const changed = loader.load(true);
  await settle();
  dev.requests[2].answer("2");
  await settle();
  assert.equal(dev.requests[3].method, "GET");
  dev.requests[3].answer("2");
  await changed;
  assert.deepEqual([state.bundle?.meta.version, state.revision], ["2", "2"]);
});
