// The marketplace page in a real browser: a Vite dev server serves it (catalog-ui/) over a fake marketplace proxy
// and a fake installed snapshot, and Chromium is driven over the DevTools protocol (select changes, checkbox clicks,
// the Apply button). Skipped where there is no Chrome or Chromium (set CHROME to point at one).
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { createServer, type ViteDevServer } from "vite";
import { setTimeout as delay } from "node:timers/promises";
import { killAll, leftovers, reap, tmpDir } from "../../leftovers.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const ui = fileURLToPath(new URL("./catalog-ui/", import.meta.url));
const A = "https://github.com/owner-a/alpha-mod";
const B = "https://github.com/owner-b/alpha-mod";

const chrome = [process.env.CHROME, "chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]
  .find((name) => name && spawnSync(name, ["--version"], { stdio: "ignore" }).status === 0);

class Page {
  private id = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly exceptions: string[] = [];
  private constructor(private socket: WebSocket, private session: string) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") this.exceptions.push(message.params.args.map((a: { value?: string; description?: string }) => a.value ?? a.description).join(" "));
      if (message.method === "Runtime.exceptionThrown") this.exceptions.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
    });
  }
  /** `shutdown` asks the browser to quit (Browser.close) and drops the connection */
  static async open(endpoint: string, url: string): Promise<{ page: Page; shutdown: () => Promise<void> }> {
    const socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("cannot reach the browser")), { once: true });
    });
    const browser = new Page(socket, "");
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" }) as { targetId: string };
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true }) as { sessionId: string };
    const page = new Page(socket, sessionId);
    page.pending = browser.pending;
    await page.send("Runtime.enable");
    await page.send("Page.navigate", { url });
    const shutdown = async () => {
      if (socket.readyState === WebSocket.OPEN) await Promise.race([browser.send("Browser.close").catch(() => {}), delay(2000)]);
      socket.close();
    };
    return { page, shutdown };
  }
  send(method: string, params: object = {}): Promise<unknown> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params, ...(this.session ? { sessionId: this.session } : {}) }));
    });
  }
  async eval<T>(expression: string): Promise<T> {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }) as
      { result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text: string } };
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  /** polls until the expression is truthy; fails with the last value */
  async until<T>(what: string, expression: string): Promise<T> {
    let last: unknown;
    for (let i = 0; i < 400; i++) {
      try { last = await this.eval<T>(expression); if (last) return last as T; } catch (error) { last = error; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const body = await this.eval<string>("document.body.innerText").catch(() => "");
    throw new Error(`timed out waiting for ${what}; last: ${last instanceof Error ? last.message : JSON.stringify(last)}; page: ${body.slice(0, 400)}; exceptions: ${this.exceptions.join(" | ")}`);
  }
}

interface Card { repository: string; checked: boolean; outcome: string; text: string }
/** what the details dialog offers: the repositories and versions, and the chosen ones */
interface Choices { repository: string; repositories: string[]; version: string; versions: string[] }
const CARD = `document.querySelector('li[data-card="remote%3Aalpha"]')`;

async function withCatalog(scenario: string, body: (page: Page) => Promise<void>) {
  const profile = tmpDir("tg-catalog-browser-");
  let server: ViteDevServer | undefined, browser: ChildProcess | undefined, shutdown: (() => Promise<void>) | undefined;
  try {
    server = await createServer({
      configFile: false, root: ui, logLevel: "silent", cacheDir: `${profile}/vite`,
      plugins: [svelte({ configFile: false })],
      // host/web/tsconfig.json extends the one SvelteKit generates, which this server does not
      tsconfig: `${ui}tsconfig.json`,
      resolve: { alias: [
        { find: /^#web\/app\.svelte\.ts$/, replacement: `${ui}app.ts` },
        { find: /^#web\/mod-proxy\.ts$/, replacement: `${ui}mod-proxy.ts` },
        { find: "$app/paths", replacement: `${ui}paths.ts` },
        { find: "$app/navigation", replacement: `${ui}navigation.ts` },
        { find: "$app/state", replacement: `${ui}state.svelte.ts` },
      ] },
      define: { "import.meta.env.VITE_TG_MOD_PROXY": JSON.stringify("https://proxy.example") },
      server: { host: "127.0.0.1", port: 0, fs: { allow: [root] }, hmr: false },
    });
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address !== "string");
    browser = spawn(chrome!, ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-breakpad", "--disable-crash-reporter", "--no-first-run", "--remote-debugging-port=0",
      "--window-size=1280,900",
      // without it the first page waits for the desktop's keyring, up to D-Bus' 25 s where nothing answers
      "--password-store=basic",
      `--user-data-dir=${profile}/chrome`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    const endpoint = await new Promise<string>((resolve, reject) => {
      let log = "";
      browser!.stderr!.on("data", (chunk) => {
        log += chunk;
        const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (found) resolve(found[1]);
      });
      browser!.once("exit", () => reject(new Error(`the browser exited: ${log.slice(-300)}`)));
    });
    const opened = await Page.open(endpoint, `http://127.0.0.1:${address.port}/?scenario=${scenario}`);
    const page = opened.page;
    shutdown = opened.shutdown;
    await page.until("the page's script", "!!window.app");
    await body(page);
    assert.deepEqual(page.exceptions, [], "the page threw");
  } finally {
    await stopBrowser(browser, shutdown);
    await server?.close();
  }
}

/** Quits the browser and everything it started. A browser leaves helpers behind when it is killed (Chromium's
 *  crashpad handlers outlive it, and the leftovers check at exit fails the file for them), so: ask it to quit,
 *  wait for it, kill it if it will not, then end what is still running of this process's (leftovers.ts) and wait
 *  until nothing is. */
async function stopBrowser(browser: ChildProcess | undefined, shutdown: (() => Promise<void>) | undefined) {
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    const exited = new Promise((resolve) => browser.once("exit", resolve));
    await shutdown?.().catch(() => {});
    if (await Promise.race([exited, delay(5000, false)]) === false) await killAll([browser]);
  }
  for (let i = 0; i < 100 && leftovers().length; i++) {
    reap();
    await delay(50);
  }
  assert.deepEqual(leftovers(), [], "processes of the browser are still running");
}

const card = (page: Page) => page.eval<Card>(`(() => {
  const li = ${CARD};
  // the repository the card shows is the one its title links to
  const [, host, owner, repo] = new URL(li?.querySelector("h3 a")?.getAttribute("href") ?? "x:/", location.href).pathname.match(/^\\/mod\\/([^/]+)\\/([^/]+)\\/([^/]+)/) ?? [];
  return { repository: host && "https://" + host + "/" + owner + "/" + repo,
    checked: li?.querySelector('input[type="checkbox"]')?.checked, outcome: li?.querySelector(".outcome")?.textContent ?? "",
    text: li?.innerText ?? "" };
})()`);
/** Opens the details of a card, with the list of versions where there is one, for `body`, and closes them again. */
async function inDetails<T>(page: Page, body: () => Promise<T>, selector = CARD): Promise<T> {
  await page.eval(`${selector}.querySelector("h3 a").click()`);
  await page.until("the details dialog", `document.querySelector("dialog[open] .outcome-bar")`);
  await page.eval(`document.querySelector("dialog .outcome-bar button[aria-expanded]")?.click()`);
  await delay(50);
  const result = await body();
  await page.eval(`document.querySelector("dialog[open] button[aria-label='Close']").click()`);
  await page.until("the dialog closed", `!document.querySelector("dialog[open]") && window.shallow.entries === 0`);
  return result;
}
const option = (name: string, value: string) => `document.querySelector('dialog button[name="${name}"][value=${JSON.stringify(value)}]')`;
const choices = (page: Page, selector = CARD) => inDetails(page, () => page.eval<Choices>(`(() => {
  const all = (name) => [...document.querySelectorAll('dialog button[name="' + name + '"]')];
  const chosen = (name) => all(name).find((b) => b.getAttribute("aria-pressed") === "true")?.value;
  return { repository: chosen("repository"), repositories: all("repository").map((b) => b.value),
    version: chosen("version"), versions: all("version").map((b) => b.value) };
})()`), selector);
const chooseRepository = (page: Page, url: string) => inDetails(page, async () => {
  await page.eval(`${option("repository", url)}.click()`);
  await page.until(`${url} chosen`, `${option("repository", url)}.getAttribute("aria-pressed") === "true"`);
});
const chooseVersion = (page: Page, value: string, selector = CARD) => inDetails(page, async () => {
  await page.eval(`${option("version", value)}.click()`);
  await page.until("the list closed", `!${option("version", value)}`);
  assert.equal(await page.eval("document.activeElement.textContent"), "Other versions", "the focus stays in the dialog");
}, selector);
const cardButton = (name: string) => `[...${CARD}.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(name)})`;
const toggle = (page: Page) => page.eval(`${CARD}.querySelector('input[type="checkbox"]').click()`);
const APPLY = `document.querySelector("aside button.primary")`;
const button = (name: string) => `[...document.querySelectorAll("aside button")].find((b) => b.textContent.trim() === ${JSON.stringify(name)})`;
/** what the Apply button would send: the selected releases and the mods to remove; nothing when there is no change */
async function preview(page: Page) {
  if (await page.eval<boolean>(`${APPLY}.disabled`)) return { selections: [], remove: [], local: [] };
  const before = await page.eval<number>("window.app.previews.length");
  await page.eval(`${APPLY}.click()`);
  await page.until("a check request", `window.app.previews.length > ${before} && !${APPLY}.disabled`);
  assert.deepEqual(await page.eval("window.app.installs"), [], "a failed check installs nothing");
  return page.eval<{ selections: string[]; remove: string[]; local: string[] }>("window.app.previews.at(-1)");
}

test("keeping the installed version shows its repository again; removing the install keeps the remembered one", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  await withCatalog("installed", async (page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('input[role="switch"]')`);
    let shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked, shown.outcome], [A, true, ""], "the installed repository is shown and kept");
    assert.match(shown.text, /in 2 places/);
    assert.equal(await page.eval(`${CARD}.querySelector("select")`), null, "the choices are in the details");
    assert.deepEqual((await choices(page)).repositories.toSorted(), [A, B]);

    await chooseRepository(page, B);
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked, shown.outcome], [B, true, "Will be replaced"], "switching a kept mod to B selects B's release");
    assert.match(shown.text, /installing this replaces it/);
    assert.match(shown.text, /1\.0\.0 → 1\.0\.0 from owner-b\/alpha-mod/);
    assert.deepEqual(await preview(page), { selections: [`${B}@v1.0.0`], remove: [], local: [] });

    await page.eval(`(() => { const keep = ${cardButton("Keep 1.0.0")}; keep.focus(); keep.click(); })()`);
    await page.until("the installed repository again", `${CARD}.querySelector('h3 a').getAttribute("href").startsWith("/mod/github.com/owner-a/")`);
    shown = await card(page);
    assert.equal((await choices(page)).repository, A, "and the details agree");
    assert.deepEqual([shown.repository, shown.checked, shown.outcome], [A, true, ""], "keeping A drops the replacement");
    assert.equal(await page.eval(`document.activeElement === ${CARD}.querySelector('input[role="switch"]')`), true, "the focus stays on the card");
    assert.doesNotMatch(shown.text, /installing this replaces it/);
    assert.deepEqual(await preview(page), { selections: [], remove: [], local: [] }, "no replacement by B is pending");

    await chooseRepository(page, B);
    await toggle(page);
    await page.until("A removed", `/Will be removed/.test(${CARD}.innerText)`);
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked], [B, false], "off means removed, also from a replacement; the remembered B is shown");
    assert.deepEqual(await preview(page), { selections: [], remove: ["alpha"], local: [] });
    await toggle(page);
    await page.until("B again", `/Will be replaced/.test(${CARD}.innerText)`);
  });
});

test("an installed release the marketplace no longer lists has one card, which its repository choice does not pin", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  await withCatalog("unlisted", async (page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('input[role="switch"]')`);
    assert.equal(await page.eval<number>(`document.querySelectorAll("li[data-card]").length`), 1);
    let shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked, shown.outcome], [A, true, "Will be updated"]);
    await toggle(page);
    await page.until("the removal", `/Will be removed/.test(${CARD}.innerText)`);
    await toggle(page);
    await page.until("the update again", `/Will be updated/.test(${CARD}.innerText)`);
    await page.eval(`${cardButton("Skip")}.click()`);
    await page.until("the installed release", `!${CARD}.querySelector(".outcome")`);
    assert.equal((await choices(page)).version, "installed-local");
    shown = await card(page);
    assert.deepEqual([shown.checked, shown.outcome], [true, ""]);
    assert.match(shown.text, /0\.9\.0[\s\S]*1\.0\.0 is available/);
    await chooseRepository(page, B);
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked, shown.outcome], [B, true, "Will be replaced"]);
    await chooseRepository(page, A);
    shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked, shown.outcome], [A, true, "Will be updated"]);
    await page.eval(`${cardButton("Skip")}.click()`);
    await page.until("the installed release", `!${CARD}.querySelector(".outcome")`);
    assert.equal((await choices(page)).version, "installed-local");
    assert.deepEqual(await preview(page), { selections: [], remove: [], local: [] });
    await toggle(page);
    await page.until("the removal", `/Will be removed/.test(${CARD}.innerText)`);
    assert.deepEqual(await preview(page), { selections: [], remove: ["alpha"], local: [] });
    await toggle(page);
    await page.until("no change", `!${CARD}.querySelector(".outcome")`);
    assert.deepEqual([(await choices(page)).version, (await card(page)).checked], ["installed-local", true], "switched on again it stays as it was");
  });
});

test("choosing another repository while a local checkout is selected shows its releases and keeps the checkout", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  await withCatalog("local", async (page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('input[role="switch"]')`);
    let shown = await card(page);
    const release = (letter: string) => `v1.0.0:${letter.repeat(64)}`;
    let offered = await choices(page);
    assert.deepEqual([shown.repository, offered.version, shown.checked], [A, release("a"), true]);
    assert.ok(offered.versions.includes("local"), "the details offer the local checkout");

    await chooseVersion(page, "local");
    shown = await card(page);
    offered = await choices(page);
    assert.deepEqual([offered.repository, offered.version, shown.checked, shown.outcome], [A, "local", true, "Will be replaced"]);
    assert.deepEqual(await preview(page), { selections: [], remove: [], local: ["alpha"] });

    await chooseRepository(page, B);
    shown = await card(page);
    offered = await choices(page);
    assert.equal(offered.repository, B);
    assert.deepEqual(offered.versions.filter((value) => value !== "local"), [release("b")], "B's releases are listed");
    assert.deepEqual([offered.version, shown.checked, shown.outcome], ["local", true, "Will be replaced"], "the local checkout stays selected");
    assert.deepEqual(await preview(page), { selections: [], remove: [], local: ["alpha"] }, "and nothing of B is staged");

    await chooseVersion(page, release("b"));
    shown = await card(page);
    assert.deepEqual([shown.repository, (await choices(page)).version, shown.checked], [B, release("b"), true], "choosing B's release replaces the checkout");
    assert.deepEqual(await preview(page), { selections: [`${B}@v1.0.0`], remove: [], local: [] });
  });
});

test("a local checkout replaces an installed build this version cannot keep", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 60000 }, async () => {
  await withCatalog("local-only", async (page) => {
    await page.until("the page", "draft.count !== null");
    await page.eval(`leave(); app.snapshot = { ...app.snapshot, dir: "/data/other", mods: [{ id: "alpha", version: "0.1.0", release: null, incompatible: { reason: "older" } }] }; enter()`);
    const on = `document.querySelector('li[data-card="local%3Aalpha"] input[role="switch"]')`;
    await page.until("the card, off", `${on} && !${on}.checked`);
    await page.eval(`${on}.click()`);
    await page.until("the checkout", `draft.selectedLocal[0] === "alpha" && ${on}.checked`);
    await page.eval(`${on}.click()`);
    await page.until("off again", `!draft.selectedLocal.length && !${on}.checked`);
  });
});

test("a mod's details open in a dialog over the installer, which keeps its choices", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  await withCatalog("installed", async (page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('input[role="switch"]')`);
    await chooseRepository(page, B);
    await page.eval(`${CARD}.querySelector("h3 a").click()`);
    await page.until("the details dialog", `document.querySelector("dialog[open]")`);
    assert.equal(await page.eval<string>("location.search"), "?scenario=installed", "the installer page stays");
    await page.eval(`document.querySelector("dialog[open] button[aria-label='Close']").click()`);
    await page.until("the dialog closed", `!document.querySelector("dialog")`);
    await page.until("its history entry gone", "window.shallow.entries === 0");

    // Back closes the dialog, not the page; the close button took the dialog's history entry with it
    await page.eval(`${CARD}.querySelector("h3 a").click()`);
    await page.until("the dialog again", `document.querySelector("dialog[open]")`);
    await page.eval("history.back()");
    await page.until("the dialog closed by Back", `!document.querySelector("dialog")`);
    assert.equal(await page.eval<string>("location.search"), "?scenario=installed", "Back stayed on the installer");
    assert.equal(await page.eval<number>("window.shallow.entries"), 0, "no entry was left behind");
    const shown = await card(page);
    assert.deepEqual([shown.repository, shown.checked], [B, true], "B's release is still chosen");
    assert.deepEqual(await preview(page), { selections: [`${B}@v1.0.0`], remove: [], local: [] });
  });
});

test("a card, its links and the search describe the version chosen for it", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  const LOCAL = `document.querySelector('li[data-card="local%3Aalpha"]')`;
  const shows = async (page: Page, selector: string, version: string, value: string, href: string, github: string | null) => {
    await page.until(`${version} shown`, `${selector}?.querySelector(".summary")?.textContent === "Alpha as of ${version}"`);
    const links = await page.eval<unknown[]>(`(() => { const li = ${selector}; return [li.querySelector("h3 a").getAttribute("href").split("?")[0]]; })()`);
    assert.deepEqual(links, [href]);
    assert.equal((await choices(page, selector)).version, value);
    await page.eval(`${selector}.querySelector("h3 a").click()`);
    await page.until(`the details of ${version}`, `document.querySelector("dialog[open] .lead")?.textContent === "Alpha as of ${version}"`);
    assert.equal(await page.eval(`document.querySelector("dialog[open] .facts a")?.getAttribute("href") ?? null`), github);
    await page.eval(`document.querySelector("dialog[open] button[aria-label='Close']").click()`);
    await page.until("the dialog closed", `!document.querySelector("dialog") && window.shallow.entries === 0`);
  };
  const search = (page: Page, text: string) => page.eval(`(() => { const input = document.querySelector('input[type="search"]');
    input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await withCatalog("local-update", async (page) => {
    await shows(page, CARD, "1.5.0", "installed-local", "/mod/installed/alpha", null);
    await search(page, "as of 2.0.0");
    await page.until("no card for the checkout that is not shown", `!${CARD}`);
    await search(page, "as of 1.5.0");
    await page.until("the card by the text it shows", `!!${CARD}`);
    await search(page, "");
    await chooseVersion(page, "local");
    await shows(page, CARD, "2.0.0", "local", "/mod/local/alpha", null);
    const release = `v1.0.0:${"a".repeat(64)}`;
    await chooseVersion(page, release);
    await shows(page, CARD, "1.0.0", release, "/mod/github.com/owner-a/alpha-mod/v1.0.0", `${A}/releases/tag/v1.0.0`);
  });
  await withCatalog("local-only", async (page) => {
    await shows(page, LOCAL, "1.5.0", "installed-local", "/mod/installed/alpha", null);
    await chooseVersion(page, "local", LOCAL);
    await shows(page, LOCAL, "2.0.0", "local", "/mod/local/alpha", null);
  });
});

test("the panel lists the pending changes, and Reset goes back to what the page selected by itself", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  const panel = (page: Page) => page.eval<string[]>(`[...document.querySelectorAll("aside li")].map((li) => li.innerText.replace(/\\s+/g, " "))`);
  await withCatalog("installed", async (page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('input[role="switch"]')`);
    // an installed mod keeps the badges of its listing
    assert.deepEqual(await page.eval(`[...${CARD}.querySelectorAll(".facts [role=img]")].map((badge) => badge.getAttribute("aria-label").split(/[,.]/)[0])`),
      ["1 star", "1 download served by this marketplace", "0 attestations"]);
    assert.equal(await page.eval(`${CARD}.querySelector(".facts a")?.getAttribute("href")`), `${A}/releases/tag/v1.0.0`);
    assert.deepEqual(await panel(page), []);
    assert.match(await page.eval<string>(`document.querySelector("aside").innerText`), /No changes yet/);
    assert.equal(await page.eval<boolean>(`${button("Reset")}.disabled`), true);
    await toggle(page);
    await page.until("the removal", `document.querySelector("aside li .mark.remove")`);
    assert.deepEqual(await panel(page), ["Alpha Remove 1.0.0"]);
    await chooseRepository(page, B);
    await toggle(page);
    await page.until("the replacement", `/Change source/.test(document.querySelector("aside li")?.innerText)`);
    assert.deepEqual(await panel(page), ["Alpha Change source: 1.0.0 → 1.0.0 from owner-b/alpha-mod"]);
    await page.eval(`${button("Reset")}.click()`);
    await page.until("no changes", `!document.querySelector("aside li")`);
    assert.equal(await page.eval<string>("document.activeElement.id"), "pending-heading", "the focus stays in the panel");
    assert.equal((await card(page)).checked, true, "alpha stays installed");
    await page.eval(`(() => { const list = new DataTransfer(); list.items.add(new File(["x"], "mod.zip"));
      const input = document.querySelector('input[type="file"]'); input.files = list.files; input.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await page.until("the ZIP file", `/mod.zip/.test(document.querySelector("aside li")?.innerText)`);
    assert.doesNotMatch(await page.eval<string>(`document.querySelector("aside").innerText`), /No change/, "the ZIP file may replace alpha");
  });
  await withCatalog("legacy", async (page) => {
    const migrates = `/Replace 0.5.0 with 1.0.0 from the list/.test(document.querySelector("aside li")?.innerText)`;
    await page.until("the preselected release", migrates);
    assert.equal(await page.eval<boolean>(`${button("Reset")}.disabled`), true, "the page's own selection is nothing to reset");
    await toggle(page);
    await page.until("the removal", `document.querySelector("aside li .mark.remove")`);
    await page.eval(`${button("Reset")}.click()`);
    await page.until("the preselected release again", migrates);
  });
});

test("an update is included until it is skipped, and Reset brings it back", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  const panel = (page: Page) => page.eval<string[]>(`[...document.querySelectorAll("aside li")].map((li) => li.innerText.replace(/\\s+/g, " "))`);
  const shows = (page: Page, outcome: string) => page.until(outcome || "no outcome", `(${CARD}?.querySelector(".outcome")?.textContent ?? "") === ${JSON.stringify(outcome)}
    && ${CARD}?.querySelector('input[role="switch"]')`);
  const click = (page: Page, name: string) => page.eval(`${cardButton(name)}.click()`);
  const update = { selections: [`${A}@v1.1.0`], remove: [], local: [] }, nothing = { selections: [], remove: [], local: [] };
  await withCatalog("update", async (page) => {
    await shows(page, "Will be updated");
    assert.deepEqual(await panel(page), ["Alpha Update 1.0.0 → 1.1.0"]);
    assert.equal(await page.eval<boolean>(`${button("Reset")}.disabled`), true, "the page's own selection is nothing to reset");
    // the failed check reads the list again
    assert.deepEqual(await preview(page), update);

    await click(page, "Skip");
    await shows(page, "");
    assert.deepEqual(await panel(page), []);
    assert.equal((await card(page)).checked, true, "it stays installed");
    assert.equal(await page.eval(`!!${cardButton("Update")}`), true);
    // another change, so that there is something to check
    await chooseRepository(page, B);
    await preview(page);
    await click(page, "Keep 1.0.0");
    await delay(500);
    await shows(page, "");
    assert.deepEqual(await preview(page), nothing, "the update stays skipped after the list was read again");

    await click(page, "Update");
    await shows(page, "Will be updated");
    await toggle(page);
    await shows(page, "Will be removed");
    assert.deepEqual(await preview(page), { selections: [], remove: ["alpha"], local: [] });
    await delay(500);
    await shows(page, "Will be removed");

    await page.eval(`${button("Reset")}.click()`);
    await shows(page, "Will be updated");
    assert.deepEqual(await preview(page), update);
  });
  await withCatalog("late-update", async (page) => {
    await shows(page, "");
    await toggle(page);
    await shows(page, "Will be removed");
    await page.eval("publish()");
    await preview(page);
    await delay(500);
    assert.ok((await choices(page)).versions.some((value) => value.startsWith("v1.1.0:")), "the new release is listed");
    await shows(page, "Will be removed");
    assert.deepEqual(await panel(page), ["Alpha Remove 1.0.0"], "an update found later does not bring a removed mod back");
    await page.eval(`${button("Reset")}.click()`);
    await shows(page, "Will be updated");
  });
});

test("what was chosen is still there when the page is opened again, until the goggles have other mods", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  const shows = (page: Page, outcome: string) => page.until(outcome || "no outcome", `${CARD}?.querySelector('input[role="switch"]')
    && (${CARD}.querySelector(".outcome")?.textContent ?? "") === ${JSON.stringify(outcome)}`);
  const count = (page: Page, value: number) => page.until(`the count ${value}`, `draft.count === ${value}`);
  const again = async (page: Page, meanwhile = "") => {
    await page.eval("leave()");
    await page.until("the page left", `!document.querySelector("aside")`);
    if (meanwhile) await page.eval(meanwhile);
    await page.eval("enter()");
  };
  const chooseFile = `(() => { const list = new DataTransfer(); list.items.add(new File(["x"], "mod.zip"));
    const input = document.querySelector('input[type="file"]'); input.files = list.files; input.dispatchEvent(new Event("change", { bubbles: true })); })()`;
  await withCatalog("update", async (page) => {
    await shows(page, "Will be updated");
    await count(page, 1);
    await page.eval(`${cardButton("Skip")}.click()`);
    await shows(page, "");
    await count(page, 0);
    await again(page);
    await shows(page, "");
    await delay(300);
    await shows(page, "");
    assert.equal(await page.eval("draft.count"), 0, "the skipped update is not selected again");
    await page.eval(`${button("Reset")}.click()`);
    await shows(page, "Will be updated");

    await toggle(page);
    await shows(page, "Will be removed");
    await page.eval(chooseFile);
    await count(page, 2);
    await page.eval("leave()");
    assert.equal(await page.eval("draft.count"), 2, "the tab still counts them");
    await page.eval("enter()");
    await shows(page, "Will be removed");
    await page.until("the file by its name", `document.querySelector('input[type="file"]').files[0]?.name === "mod.zip"`);
    // turning untrusted mods off hides the file field
    await again(page, "app.allowUntrusted = false");
    await shows(page, "Will be removed");
    await count(page, 1);

    // another client installed something meanwhile
    await again(page, `app.snapshot = { ...app.snapshot, dir: "/data/other" }`);
    await shows(page, "Will be updated");
    assert.equal(await page.eval<boolean>(`${button("Reset")}.disabled`), true, "it starts over");
    // leaving with a ZIP and returning after another install clears the file field too
    await again(page, "app.allowUntrusted = true");
    await page.eval(chooseFile);
    await count(page, 2);
    await again(page, `app.snapshot = { ...app.snapshot, dir: "/data/third" }`);
    await page.until("the cleared file field", `document.querySelector('input[type="file"]')?.files.length === 0`);
    await shows(page, "Will be updated");
    // a flat install stays in its directory
    await toggle(page);
    await shows(page, "Will be removed");
    await again(page, `app.snapshot = { ...app.snapshot, mods: [...app.snapshot.mods, { id: "other", version: "1.0.0", release: null }] }`);
    await shows(page, "Will be updated");
    await toggle(page);
    await shows(page, "Will be removed");
    await again(page, "draft.drop()");
    await shows(page, "Will be updated");
    // rebuilt: the same version from another file
    await toggle(page);
    await shows(page, "Will be removed");
    await again(page, `{ const [alpha, ...others] = app.snapshot.mods, { release } = alpha;
      app.snapshot = { ...app.snapshot, mods: [{ ...alpha, release: { ...release, identity: { ...release.identity, sha256: "f".repeat(64) } } }, ...others] }; }`);
    await shows(page, "Will be updated");
  });
  await withCatalog("legacy", async (page) => {
    await page.until("the migration", "draft.preselected.length === 1");
    await again(page, "app.allowUntrusted = false");
    await page.until("the page again", `document.querySelector("aside") && draft.selectedMods.length === 0`);
    assert.equal(await page.eval("draft.preselected.length"), 0, "Reset does not bring back what is hidden");
  });
  // a repository's answer that comes after the goggles were disconnected
  await withCatalog("needs", async (page) => {
    const ask = `(() => { const input = document.querySelector('input[inputmode="url"]'); input.value = "https://github.com/owner-c/gamma-mod";
      input.dispatchEvent(new Event("input", { bubbles: true })); input.form.requestSubmit(); })()`;
    const answer = async () => {
      await page.eval("answerRepository([gamma])");
      await page.until("the end of the request", `!document.querySelector('input[inputmode="url"]').disabled`);
    };
    const chosen = () => page.eval<string[]>("draft.selectedMods.map(({ id }) => id)");
    await page.until("the page", `document.querySelector('input[inputmode="url"]') && draft.count === 0`);
    await page.eval(`globalThis.gamma = draft.choices.find(({ id }) => id === "gamma"); ${ask}`);
    await answer();
    assert.deepEqual(await chosen(), ["gamma"]);
    await page.eval("draft.drop()");
    await page.eval(ask);
    await page.eval("draft.drop()");
    await answer();
    assert.deepEqual(await chosen(), []);
    // leaving Mods before the answer arrives also ignores it
    await page.eval(ask);
    await page.eval("leave()");
    await page.eval("answerRepository([gamma])");
    await delay(100);
    assert.deepEqual(await chosen(), []);
  });
});

test("an older version that was applied stays, with its update on offer, until the user updates", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  const outcome = (page: Page, text: string) => page.until(text || "no outcome", `${CARD}?.querySelector('input[role="switch"]') &&
    (${CARD}.querySelector(".outcome")?.textContent ?? "") === ${JSON.stringify(text)}`);
  const stored = (page: Page) => page.eval(`JSON.parse(localStorage.getItem("tg.heldVersions") ?? "{}")`);
  const old = `v1.0.0:${"a".repeat(64)}`, hold = { [`${A}\0alpha`]: ["1.0.0"] };
  // 1.1.0 is on the goggles, and 1.0.0 chosen
  const goBack = async (page: Page) => {
    await outcome(page, "");
    await inDetails(page, async () => {
      await page.eval(`${option("version", old)}.click()`);
      await page.until("the outcome in the dialog", `/Will be downgraded 1.1.0 → 1.0.0/.test(document.querySelector("dialog .outcome-bar").innerText)`);
      await page.until("the details of 1.0.0", `document.querySelector("dialog .lead")?.textContent === "Alpha as of 1.0.0"`);
    });
    await outcome(page, "Will be downgraded");
    assert.deepEqual(await stored(page), {}, "choosing alone holds nothing");
    await page.eval("app.plan = planBack()");
    await page.eval(`${APPLY}.click()`);
    await page.until("the install", "app.installs.length");
    await delay(100);
  };
  const reload = async (page: Page, scenario: string) => {
    await page.eval(`void setTimeout(() => { location.search = "?scenario=${scenario}"; })`);
    await page.until("the page again", `location.search === "?scenario=${scenario}" && document.readyState === "complete" && !!window.app`);
  };
  await withCatalog("newest", async (page) => {
    await page.eval(`app.ends = { mods: [{ id: "alpha", version: "1.1.0" }], error: "The previous version is back." }`);
    await goBack(page);
    assert.deepEqual(await stored(page), {}, "a rolled back install holds nothing");
    await reload(page, "newest");
    await outcome(page, "");
    await page.eval(`app.ends = { mods: [{ id: "alpha", version: "1.1.0" }] }`);
    await goBack(page);
    assert.deepEqual(await stored(page), {}, "nor does one that ended without installing");
    await reload(page, "newest");
    await outcome(page, "");
    await page.eval(`app.ends = { mods: [{ id: "alpha", version: "1.0.0" }] }`);
    await goBack(page);
    assert.deepEqual(await stored(page), hold);

    await reload(page, "update");
    await outcome(page, "");
    assert.match((await card(page)).text, /1\.1\.0 is available/);
    assert.equal(await page.eval<boolean>(`${APPLY}.disabled`), true, "the update is not selected by itself");
    await page.eval(`${cardButton("Update")}.click()`);
    await outcome(page, "Will be updated");
    assert.deepEqual(await stored(page), {}, "asking for the update ends the hold");
    await reload(page, "update");
    await outcome(page, "Will be updated");

    await page.eval(`localStorage.setItem("tg.heldVersions", ${JSON.stringify(JSON.stringify({ [`${A}\0alpha`]: ["0.9.0"] }))})`);
    await reload(page, "update");
    await outcome(page, "Will be updated");
    assert.deepEqual(await stored(page), { [`${A}\0alpha`]: ["0.9.0"] }, "a hold of another version may be of other goggles");
  });
});

test("Apply installs what the panel showed, and asks about anything else the check finds", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  const installs = (page: Page) => page.eval<unknown[]>("window.app.installs");
  const chooseB = async (page: Page) => {
    await page.until("the alpha card", `${CARD}?.querySelector('input[role="switch"]')`);
    assert.equal(await page.eval<boolean>(`${APPLY}.disabled`), true, "nothing to apply");
    await chooseRepository(page, B);
    await page.until("one change", `${APPLY}.textContent.trim() === "Apply 1 change" && !${APPLY}.disabled`);
  };
  const press = (page: Page) => page.eval(`${APPLY}.click()`);
  const asked = (page: Page) => page.until("the question", `${button("Apply anyway")} && !${button("Apply anyway")}.disabled`);
  const text = (page: Page) => page.eval<string>(`document.querySelector("aside").innerText`);

  await withCatalog("installed", async (page) => {
    await chooseB(page);
    assert.match(await text(page), /Alpha does not come from the tinkerglass organization/, "the third-party warning is there before the click");
    assert.equal(await page.eval<boolean>(`document.querySelector("aside").textContent.includes(${JSON.stringify("b".repeat(64))})`), true, "with its digest");

    await page.eval("app.plan = planOfB(); app.hold = true");
    await press(page);
    await page.until("the check", `app.check && ${APPLY}.disabled && ${APPLY}.textContent.trim() === "Checking…"`);
    assert.equal(await page.eval<boolean>(`${CARD}.querySelector('input[type="checkbox"]').disabled`), true, "the selection is locked");
    await press(page);
    assert.deepEqual(await installs(page), []);
    await page.eval("app.check()");
    await page.until("the install", "app.installs.length");
    assert.deepEqual(await installs(page), [{ mods: ["alpha"], downgrade: false, checked: true }], "straight on, once, with the checked plan");
    assert.equal(await page.eval("app.previews.length"), 1);
    assert.equal(await page.eval<boolean>(`!!${button("Apply anyway")}`), false);
  });

  await withCatalog("installed", async (page) => {
    await chooseB(page);
    // another archive than the one shown
    await page.eval(`app.plan = planOfB(); app.plan.prepared.changes[0].to.identity.sha256 = "${"c".repeat(64)}"`);
    await press(page);
    await asked(page);
    assert.match(await text(page), /Check before applying[\s\S]*Different from the list[\s\S]*Alpha: Change source/);
    assert.equal(await page.eval<string>("document.activeElement.id"), "pending-heading");
    assert.deepEqual(await installs(page), [], "it waits for an answer");
    await page.eval(`${button("Back")}.click()`);
    await page.until("the list again", `${button("Apply 1 change")}`);
    assert.deepEqual(await installs(page), []);

    // a warning of the plan; changing the selection drops the checked plan
    await page.eval(`app.plan = planOfB(); app.plan.prepared.plan.warnings.push("Alpha is end-of-life")`);
    await press(page);
    await asked(page);
    assert.match(await text(page), /Alpha is end-of-life/);
    await toggle(page);
    await page.until("the list again", `!${button("Apply anyway")}`);
    assert.deepEqual(await installs(page), []);

    await chooseRepository(page, B);
    // too little space, read from the goggles
    await page.eval(`app.plan = planOfB(); app.plan.prepared.plan.files.push({ data: { length: 4096 } });
      app.g = { systemInfo: async () => ({ disks: [{ mount: "/vendor", freeKb: 1 }] }) }`);
    await press(page);
    await asked(page);
    assert.match(await text(page), /There may not be enough space/);
    await page.eval(`${button("Apply anyway")}.click()`);
    await page.until("the install", "app.installs.length");
    assert.deepEqual(await installs(page), [{ mods: ["alpha"], downgrade: false, checked: true }]);
  });

  await withCatalog("installed", async (page) => {
    await chooseB(page);
    await page.eval(`app.plan = planOfB(); app.plan.downgrade = { from: "1.0.0", to: "0.9.0" }`);
    await press(page);
    await page.until("the downgrade question", button("Downgrade permanently"));
    assert.deepEqual(await installs(page), []);
    await page.eval(`${button("Downgrade permanently")}.click()`);
    await page.until("the install", "app.installs.length");
    assert.deepEqual(await installs(page), [{ mods: ["alpha"], downgrade: true, checked: true }]);
  });

  await withCatalog("installed", async (page) => {
    await chooseB(page);
    await page.eval("app.plan = planOfB(); app.hold = true");
    await press(page);
    await page.until("the check", "app.check");
    await page.eval("leave()");
    await page.eval("app.check()");
    await delay(300);
    assert.deepEqual(await installs(page), [], "leaving the page during the check installs nothing");
  });
});

test("a mod with the platform's name has its own line", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 60000 }, async () => {
  await withCatalog("same-name", async (page) => {
    const own = `document.querySelector('li[data-card="remote%3Atinkerglass"] input[type="checkbox"]')`;
    await page.until("the card", own);
    await page.eval(`${own}.click()`);
    await page.until("both lines", `document.querySelectorAll("aside li").length === 2`);
  });
});

test("a needed mod comes and goes with the one that needs it, and a conflict is solved before Apply", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 60000 }, async () => {
  await withCatalog("needs", async (page) => {
    const card = (id: string) => `document.querySelector('li[data-card="remote%3A${id}"]')`;
    const box = (id: string) => `${card(id)}.querySelector('input[role="switch"]')`;
    await page.until("the cards", `${card("beta")} && ${card("gamma")} && ${card("delta")}`);
    await page.eval(`${box("beta")}.click()`);
    await page.until("both mods", button("Apply 2 changes"));
    assert.deepEqual(await page.eval(`[${box("gamma")}.checked, ${box("gamma")}.disabled]`), [true, true]);
    assert.match(await page.eval<string>(`${card("gamma")}.innerText`), /Will be added[\s\S]*Needed by Beta/);
    assert.match(await page.eval<string>(`document.querySelector("aside").innerText`), /Gamma\s+Add 1.0.0, needed by Beta/);
    assert.deepEqual((await preview(page)).selections.toSorted(), ["https://github.com/owner-c/beta-mod@v1.0.0", "https://github.com/owner-c/gamma-mod@v1.0.0"]);
    await page.eval(`${box("beta")}.click()`);
    await page.until("neither", `!${box("gamma")}.checked && !${box("gamma")}.disabled && ${APPLY}.disabled`);

    await page.eval(`${box("delta")}.click()`);
    await page.until("the conflict", `document.querySelector("aside [role=alert]").innerText.includes("Delta and Alpha can't be on the goggles together")
      || document.querySelector("aside [role=alert]").innerText.includes("Alpha and Delta can't be on the goggles together")`);
    assert.equal(await page.eval<boolean>(`${APPLY}.disabled`), true);
    await page.eval(`${button("Switch off Alpha")}.click()`);
    await page.until("the way out", `${button("Apply 2 changes")} && !${APPLY}.disabled`);
    assert.equal(await page.eval<string>("document.activeElement.id"), "pending-heading");
    assert.deepEqual((await preview(page)).remove, ["alpha"]);
  });
});

test("an update that another mod does not accept is offered, not included", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 60000 }, async () => {
  await withCatalog("breaks", async (page) => {
    const reason = `${CARD}?.querySelector(".note-line")?.textContent.includes("1.1.0 is available, but Beta needs ~1.0.0")`;
    const problem = `document.querySelector("aside .problems").innerText`;
    await page.until("the reason", reason);
    assert.match(await page.eval<string>(`document.querySelector("aside").innerText`), /No changes yet/);
    assert.equal(await page.eval<string>(problem), "");
    await page.eval(`${cardButton("Update")}.click()`);
    await page.until("the problem", `${problem}.includes("Beta needs Alpha ~1.0.0") && ${APPLY}.disabled`);
    await page.eval(`${button("Reset")}.click()`);
    await page.until("no update after Reset", `${reason} && !${problem} && !document.querySelector("aside li")`);
    await page.eval(`${cardButton("Update")}.click()`);
    await page.until("the way back", button("Keep Alpha 1.0.0"));
    await page.eval(`${button("Keep Alpha 1.0.0")}.click()`);
    await page.until("the update offered again", `${reason} && !${problem}`);
  });
});

test("on a phone a bar opens the changes as a sheet, and only the sheet applies them", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  const BAR = `document.querySelector(".apply-bar")`, SHEET = `document.querySelector("dialog.apply-sheet[open]")`;
  const inSheet = (name: string) => `[...(${SHEET}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === ${JSON.stringify(name)})`;
  const summary = (page: Page, text: string) => page.until(`the bar's ${text}`, `${BAR}?.querySelector("p").textContent === ${JSON.stringify(text)}`);
  const width = (page: Page, px: number) => page.send("Emulation.setDeviceMetricsOverride", { width: px, height: 640, deviceScaleFactor: 1, mobile: false });
  const review = async (page: Page) => {
    await page.eval(`${BAR}.querySelector("button").click()`);
    await page.until("the sheet", `${SHEET} && document.activeElement.id === "pending-heading"`);
  };
  const close = async (page: Page) => {
    await page.eval(`${SHEET}.querySelector("[aria-label=Close]").click()`);
    await page.until("the sheet closed", `!${SHEET}`);
  };
  const ready = async (page: Page) => {
    await width(page, 390);
    await page.until("the alpha card", `${CARD}?.querySelector('input[role="switch"]') && !document.querySelector("aside")`);
  };

  await withCatalog("installed", async (page) => {
    await ready(page);
    assert.equal(await page.eval(`!!${BAR}`), false, "no bar without changes");
    await chooseRepository(page, B);
    await summary(page, "Update 1");
    await page.eval("app.plan = planOfB()");
    await review(page);
    assert.equal(await page.eval("app.previews.length"), 0, "the bar's button only opens the sheet");
    assert.match(await page.eval<string>(`${SHEET}.innerText`), /Change source[\s\S]*Alpha does not come from the tinkerglass organization/);
    const size = (height: number) => page.send("Emulation.setDeviceMetricsOverride", { width: 390, height, deviceScaleFactor: 1, mobile: false });
    await size(380);
    await page.until("who it concerns beside the button", `/Third-party: Alpha/.test(${SHEET}.innerText)`);
    await size(640);
    await page.until("only the note again", `!/Third-party: Alpha/.test(${SHEET}.innerText)`);
    assert.equal(await page.eval("getComputedStyle(document.documentElement).overflow"), "hidden");
    await close(page);
    assert.notEqual(await page.eval("getComputedStyle(document.documentElement).overflow"), "hidden");

    // what the check finds opens the sheet again, also when it was closed meanwhile
    await page.eval(`app.plan.prepared.plan.warnings.push("Alpha is end-of-life"); app.hold = true`);
    await review(page);
    await page.eval(`${inSheet("Apply 1 change")}.click()`);
    await page.until("the check", "app.check");
    await close(page);
    await summary(page, "Checking…");
    // closed and opened again before the browser reports the closing
    await review(page);
    await page.eval(`${SHEET}.querySelector("[aria-label=Close]").click(); app.check()`);
    await page.until("the question", `${inSheet("Apply anyway")} && !${inSheet("Apply anyway")}.disabled`);
    assert.match(await page.eval<string>(`${SHEET}.innerText`), /Alpha is end-of-life/);
    await close(page);
    await summary(page, "Update 1");
    assert.deepEqual(await page.eval("app.installs"), []);

    // so does an error
    await page.eval("app.plan = null; app.hold = false");
    await review(page);
    await page.eval(`${inSheet("Apply 1 change")}.click()`);
    await page.until("the error", `/preview recorded/.test(${SHEET}?.innerText)`);
    await close(page);
    await summary(page, "Something went wrong");

    await page.eval("app.plan = planOfB()");
    await review(page);
    await page.eval(`${inSheet("Apply 1 change")}.click()`);
    await page.until("the install", "app.installs.length");
    // the page goes with the sheet open, as when the progress takes its place
    await page.eval("leave()");
    await page.until("the page left", `!document.querySelector("dialog")`);
    assert.notEqual(await page.eval("getComputedStyle(document.documentElement).overflow"), "hidden", "nothing stays locked");
  });

  await withCatalog("needs", async (page) => {
    await ready(page);
    await page.eval(`document.querySelector('li[data-card="remote%3Adelta"] input[role="switch"]').click()`);
    await summary(page, "1 problem · Add 1");
    await review(page);
    assert.equal(await page.eval(`${SHEET}.querySelector(".primary").disabled`), true);
    await page.eval(`${inSheet("Reset")}.click()`);
    await page.until("neither sheet nor bar", `!${SHEET} && !${BAR}`);
    // a wider window has the panel beside the mods
    await page.eval(`document.querySelector('li[data-card="remote%3Adelta"] input[role="switch"]').click()`);
    await review(page);
    await width(page, 1000);
    await page.until("the panel", `document.querySelector("aside li") && !document.querySelector("dialog") && !${BAR}`);
  });
});

test("a mod that stopped tinkerglass is switched off with those that need it, and no update brings it back", { skip: !chrome && "needs Chrome or Chromium (CHROME)", timeout: 120000 }, async () => {
  const panel = (page: Page, selector = "aside") => page.eval<string>(`document.querySelector("${selector}").innerText`);
  const lines = (page: Page) => page.eval<string[]>(`[...document.querySelectorAll("aside li")].map((li) => li.innerText.replace(/\\s+/g, " ").trim())`);
  const again = async (page: Page, meanwhile: string, before = "") => {
    await page.eval(`${before}leave()`);
    await page.until("the page left", `!document.querySelector("aside")`);
    await page.eval(meanwhile);
    await page.eval("enter()");
  };
  await withCatalog("without", async (page) => {
    // Alpha's and Gamma's updates are included, as without a crash
    await page.until("the updates", "draft.count === 2");
    const updates = await lines(page);

    // stopped later: the page opens with nothing chosen, and reads the list afterwards
    await again(page, `draft.drop(); draft.without = { id: "alpha", name: "Alpha" }`);
    await page.until("the removals", "draft.count === 2");
    await delay(300);
    assert.match(await panel(page), /Alpha most likely stopped tinkerglass last time[\s\S]*switched off in these changes, and so is Beta, which needs it/);
    assert.deepEqual((await lines(page)).map((line) => line.split(" ")[0]), ["Alpha", "Beta"], "Gamma's update needs Alpha");
    assert.deepEqual(await page.eval("[app.installs, app.previews]"), [[], []], "nothing is installed by itself");
    assert.deepEqual((await preview(page)).remove.sort(), ["alpha", "beta"]);
    await page.eval(`${button("Dismiss")}.click()`);
    // it stays so when the page is opened again
    await again(page, "");
    await page.until("the removals", "draft.count === 2");
    await delay(300);
    assert.deepEqual(await page.eval("[...draft.remove].sort()"), ["alpha", "beta"]);
    await toggle(page);
    await page.until("on again", `/It is switched on again/.test(document.querySelector("aside").innerText)`);
    await page.eval(`${button("Reset")}.click()`);
    await page.until("the updates again", `!/most likely/.test(document.querySelector("aside").innerText) && draft.count === 2`);
    assert.deepEqual(await lines(page), updates);

    // an install that failed: what was chosen is still there, and the offer is in the panel as well
    await page.eval(`app.failed = { mods: [], suspect: { id: "alpha", name: "Alpha" } }; app.error = "it crashed"; leave()`);
    await page.until("the page left", `!document.querySelector("aside")`);
    await page.eval("enter()");
    await page.until("the offer", `${button("Apply without Alpha")} && !${button("Apply without Alpha")}.disabled`);
    assert.deepEqual(await lines(page), updates, "kept");
    await page.eval(`${button("Apply without Alpha")}.click()`);
    await page.until("the note", `/Gamma stays at the installed version/.test(document.querySelector("aside").innerText)`);
    assert.deepEqual(await page.eval("[app.error, app.failed, [...draft.remove].sort(), draft.selectedMods.length]"), [null, null, ["alpha", "beta"], 0]);

    // the user leaves while the ZIP files are read: it is done once the page is open again
    await page.eval(`${button("Reset")}.click()`);
    await page.until("the updates again", `!/most likely/.test(document.querySelector("aside").innerText)`);
    await page.eval(`app.failed = { mods: [], suspect: { id: "alpha", name: "Alpha" } }; app.error = "it crashed"`);
    await page.until("the offer", button("Apply without Alpha"));
    await again(page, `0`, `${button("Apply without Alpha")}.click(); `);
    await page.until("the removals", `[...draft.remove].sort().join() === "alpha,beta"`);
    assert.equal(await page.eval("draft.without"), null);

    // another file chosen while the first is read
    await again(page, `draft.without = { id: "alpha", name: "Alpha" }; globalThis.reads = [];
      const zip = (name, reading) => Object.assign(new File(["x"], name), { arrayBuffer: async () => { reads.push(name); await reading; return new ArrayBuffer(1); } });
      draft.files = [zip("first.zip", new Promise((resolve) => { globalThis.readOn = resolve; }))]; globalThis.second = zip("second.zip")`);
    await page.until("the first file", "reads.length === 1");
    await page.eval("draft.files = [second]; readOn()");
    await page.until("the end", "draft.without === null");
    assert.deepEqual(await page.eval("[reads, draft.files.map(({ name }) => name)]"), [["first.zip", "second.zip"], ["second.zip"]]);
    await page.eval("draft.files = []");

    // other mods are on the goggles by now: the changes go, the request does not
    await again(page, `draft.without = { id: "alpha", name: "Alpha" }; app.snapshot = { ...app.snapshot, dir: "/data/other" }`);
    await page.until("the removals", "draft.count === 2");

    // on a phone the sheet opens to say so, once
    await page.eval("leave()");
    await page.until("the page left", `!document.querySelector("aside")`);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 640, deviceScaleFactor: 1, mobile: false });
    await page.eval(`draft.drop(); draft.without = { id: "alpha", name: "Alpha" }; enter()`);
    await page.until("the sheet", `/most likely stopped/.test(document.querySelector("dialog.apply-sheet[open]")?.innerText)`);
    await page.eval("leave()");
    await page.until("the page left", `!document.querySelector("dialog")`);
    await page.eval("enter()");
    await page.until("the bar", `/2 changes/.test(document.querySelector(".apply-bar")?.innerText)`);
    assert.equal(await page.eval(`!!document.querySelector("dialog.apply-sheet[open]")`), false);
  });
});
