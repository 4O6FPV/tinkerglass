// The desktop app: the web app in a window of its own, a tray icon if the settings say so, and the `tg` CLI inside. The
// window's page talks to the goggles itself (WebUSB); they are connected only while it is open. Bundled to CommonJS by
// ../build.mjs.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, nativeImage, net, Notification, protocol, session, shell, Tray, type MenuItemConstructorOptions } from "electron";
import { device } from "../../core/src/contract.ts";
import type { DesktopBridge, DesktopPrograms, NavigateRequest, PageStatus, UpdatePhase } from "../../core/src/desktop.ts";
import type { ModProgram } from "../../core/src/mod/installed.ts";
import type { Usb0Ops } from "../../core/src/usb0.ts";
import { stopAdb, usbHolders } from "./usb-holders.ts";
import { windowsUsb0 } from "../../cli/src/libusb0.ts";
import { DISCORD_URL, REPO_URL, SITE_URL } from "../../web/src/lib/links.ts";
import { cliState, installCli, removeCli, type CliEnv } from "./cli-command.ts";
import { Programs } from "./programs.ts";
import { loadSettings, saveSettings } from "./settings.ts";
import { siteFile } from "./site.ts";
import { checkUpdate, installUpdate, startUpdates, updateState } from "./updates.ts";

const ROOT = resolve(__dirname, "..");   // package.json, dist/, site/
const SITE = join(ROOT, "site");
const mac = process.platform === "darwin";
// a scheme of its own instead of a local server: one origin for good (the page's settings), and no port to be taken
const ORIGIN = "app://tinkerglass";
type Page = NonNullable<NavigateRequest["go"]>;
const PATHS: Record<Page, string> = { app: "/app/", mods: "/mods/", about: "/about/", settings: "/app/settings/" };

protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
app.setAppUserModelId("org.tinkerglass.desktop");

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let status: PageStatus = { lines: [], busy: null };
let quitting = false;

const settingsFile = () => join(app.getPath("userData"), "settings.json");
const cliEnv = (): CliEnv => ({
  platform: process.platform as CliEnv["platform"], home: homedir(), localAppData: process.env.LOCALAPPDATA,
  exe: process.execPath, tgJs: join(ROOT, "dist/tg.js"), appImage: process.env.APPIMAGE, shell: process.env.SHELL,
});

/** A mod's panel wants to run the mod's program for the first time: the user decides, once per repository. */
async function allowProgram(p: ModProgram): Promise<boolean> {
  const from = p.release?.source ?? `local:${p.id}`, settings = loadSettings(settingsFile());
  if (settings.programs.includes(from)) return true;
  if (!win) return false;
  const { response } = await dialog.showMessageBox(win, {
    type: "question", buttons: ["Cancel", "Allow"], defaultId: 0, cancelId: 0,
    message: `Let “${p.name}” run its program on this computer?`,
    detail: `${p.release ? `It is downloaded from ${p.release.source}` : "It is a local build"} and can do what any program you start can do. Allow it only if you trust this mod. You are asked once.`,
  });
  if (response !== 1) return false;
  const now = loadSettings(settingsFile());
  saveSettings(settingsFile(), { ...now, programs: [...now.programs, from] });
  return true;
}
const programs = new Programs(allowProgram, join(ROOT, "dist/tg.js"));
const usb0 = windowsUsb0();
usb0.catch(() => {});   // told by the calls

/** The window's page is gone: nothing it had open stays. */
function pageGone(): void {
  void programs.killAll();
  void usb0.then((ops) => ops?.closeAll(), () => {});
}

/** Closing the window drops the connection and ends the mods' programs: ask only while that would break off an install. */
function mayClose(): boolean {
  if (!status.busy || !win) return true;
  return dialog.showMessageBoxSync(win, {
    type: "warning", buttons: ["Keep open", "Close anyway"], defaultId: 0, cancelId: 0,
    message: `“${status.busy}” is still running.`, detail: "Closing the window disconnects the goggles and breaks it off.",
  }) === 1;
}

function openWindow(page: Page = "app"): void {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  const w = win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 380, minHeight: 480, title: "tinkerglass",
    ...(mac ? {} : { icon: join(SITE, "icons/icon-512.png"), autoHideMenuBar: true }),
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  w.webContents.on("will-navigate", (e) => {
    if (e.url.startsWith(`${ORIGIN}/`)) return;
    e.preventDefault();
    if (/^https?:/.test(e.url)) void shell.openExternal(e.url);
  });
  w.on("close", (e) => { if (!mayClose()) { e.preventDefault(); quitting = false; } });
  // the page's own guard (+layout.svelte) is for browser tabs; here it would silently keep the window, whatever mayClose() decided
  w.webContents.on("will-prevent-unload", (e) => e.preventDefault());
  w.webContents.on("did-navigate", pageGone);   // a new page (Reload) knows nothing of the last one's
  w.webContents.on("render-process-gone", pageGone);
  w.on("closed", () => { win = null; pageGone(); setStatus({ lines: [], busy: null }); });
  void w.loadURL(ORIGIN + PATHS[page]);
}

/** Take the page there without a reload, which would drop the connection. */
function goTo(go: Page): void {
  if (!win) { openWindow(go); return; }
  openWindow();
  win.webContents.send("navigate", { go } satisfies NavigateRequest);
}

function setStatus(next: PageStatus): void {
  status = next;
  const lines = !win ? ["Open tinkerglass to connect the goggles"] : status.lines.length ? status.lines : ["No goggles connected"];
  tray?.setContextMenu(Menu.buildFromTemplate([
    ...lines.map((label) => ({ label, enabled: false })),
    { type: "separator" },
    { label: "Open tinkerglass", click: () => openWindow() },
    { label: "Settings…", click: () => goTo("settings") },
    { type: "separator" },
    { label: "Quit", click: () => app.quit() },
  ]));
}

const line: MenuItemConstructorOptions = { type: "separator" };
const page = (label: string, go: Page, key?: string): MenuItemConstructorOptions => ({ label, click: () => goTo(go), ...(key ? { accelerator: `CmdOrCtrl+${key}` } : {}) });
const link = (label: string, url: string): MenuItemConstructorOptions => ({ label, click: () => void shell.openExternal(url) });
const checkItem: MenuItemConstructorOptions = { label: "Check for Updates…", click: () => void askedForUpdate() };
const themeItem = (): MenuItemConstructorOptions => {
  const theme = (label: string, mode: NonNullable<NavigateRequest["theme"]>): MenuItemConstructorOptions =>
    ({ label, click: () => win?.webContents.send("navigate", { theme: mode } satisfies NavigateRequest) });
  return { label: "Theme", submenu: [theme("System", "system"), theme("Light", "light"), theme("Dark", "dark")] };
};
const helpLinks = [
  link("Release Notes", `${REPO_URL}/releases`),
  link("Documentation", `${REPO_URL}/tree/main/docs`),
  link("Report a Problem", `${REPO_URL}/issues`),
];

/** The ⋯ button of the page's header: what has no button there. */
const headerMenu = (): Menu => Menu.buildFromTemplate([
  page("Mods", "mods"), line, checkItem, line, ...helpLinks, line, page("About tinkerglass", "about"), { role: "quit", label: "Quit" },
]);

/** The menu bar: always there on macOS; elsewhere the header does its work, Alt shows it, and its shortcuts work. */
function applicationMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: "tinkerglass", submenu: [
      page("About tinkerglass", "about"),
      checkItem,
      line,
      page("Settings…", "settings", ","),
      line,
      ...(mac ? [{ role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, line] as MenuItemConstructorOptions[] : []),
      { role: "quit", label: "Quit" },
    ] },
    { role: "editMenu" },
    { label: "Go", submenu: [
      page("Goggles", "app", "1"), page("Mods", "mods", "2"), page("About", "about", "3"),
      line,
      { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => { if (win && mayClose()) win.webContents.reload(); } },
    ] },
    { label: "View", submenu: [
      themeItem(),
      { role: "togglefullscreen" },
      line,
      { role: "toggleDevTools", label: "Developer Tools" },
    ] },
    { role: "windowMenu" },
    { role: "help", submenu: [...helpLinks, line, link("GitHub", REPO_URL), link("Discord", DISCORD_URL), link("Project Website", SITE_URL)] },
  ]);
}

let told = "";
/** Look for an update and tell about a new one, once per version. */
async function lookForUpdate(): Promise<void> {
  const s = await checkUpdate(true);
  if (s.phase !== "available" || !s.latest || s.latest === told) return;
  told = s.latest;
  const n = new Notification({ title: `tinkerglass ${s.latest} is available`, body: "Click to install it from the settings." });
  n.on("click", () => goTo("settings"));
  n.show();
}

/** The menu's check: it always says what it found. */
async function askedForUpdate(): Promise<void> {
  const s = await checkUpdate();
  const answers: Partial<Record<UpdatePhase, [string, string]>> = {
    off: ["This is a development build", `tinkerglass ${s.version} does not update itself; only releases do.`],
    current: ["tinkerglass is up to date", `${s.version} is the newest version.`],
    error: ["The check for updates failed", s.message ?? ""],
  };
  const answer = answers[s.phase];
  if (!answer) { goTo("settings"); return; }   // one is available, or on its way: the settings install it
  const [message, detail] = answer, box = { type: s.phase === "error" ? "warning" as const : "info" as const, message, detail };
  await (win ? dialog.showMessageBox(win, box) : dialog.showMessageBox(box));
}

function serveSite(): void {
  protocol.handle("app", (request) => {
    const url = new URL(request.url);
    const file = url.host === "tinkerglass" ? siteFile(SITE, url.pathname) : null;
    return file ? net.fetch(pathToFileURL(file).href) : new Response("not found", { status: 404 });
  });
}

/** The page may use DJI's USB devices and what else it asks for; a mod's panel (a sandboxed frame, another origin) nothing. */
function permissions(): void {
  const s = session.defaultSession;
  const own = (origin: string) => origin.replace(/\/$/, "") === ORIGIN;
  s.setPermissionCheckHandler((_, __, origin) => own(origin));
  s.setPermissionRequestHandler((_, __, done, details) => done(details.isMainFrame && details.requestingUrl.startsWith(`${ORIGIN}/`)));
  s.setDevicePermissionHandler((d) => d.deviceType === "usb" && own(d.origin) && d.device.vendorId === device.usb.vid);
  s.on("select-usb-device", (event, { deviceList }, choose) => {
    event.preventDefault();
    choose(deviceList.find((d) => d.vendorId === device.usb.vid)?.deviceId);
  });
  // Electron has no picker of its own; macOS and Wayland bring theirs, elsewhere this asks which screen
  s.setDisplayMediaRequestHandler((_, done) => {
    void (async () => {
      const screens = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
      const portal = process.platform === "linux" && !!process.env.WAYLAND_DISPLAY;
      if (portal && screens[0]) return done({ video: screens[0] });
      const { response } = await dialog.showMessageBox({
        type: "question", message: "Share a screen with tinkerglass?", buttons: [...screens.map((x) => x.name), "Cancel"], cancelId: screens.length, defaultId: 0,
      });
      done(screens[response] ? { video: screens[response] } : {});
    })().catch(() => done({}));
  }, { useSystemPicker: true });
}

function answerPage(): void {
  const answers: { [K in Exclude<keyof DesktopBridge, "usb0" | "programs" | "setStatus" | "showMenu" | "onNavigate" | "onUpdate">]: DesktopBridge[K] } = {
    getSettings: async () => loadSettings(settingsFile()),
    setSettings: async (patch) => {
      const now = loadSettings(settingsFile());
      // a mod's program is allowed only by its question: here it can be forgotten
      const next = { tray: patch.tray ?? now.tray, openOnStart: patch.openOnStart ?? now.openOnStart, programs: now.programs.filter((x) => !patch.programs || patch.programs.includes(x)) };
      saveSettings(settingsFile(), next);
      showTray(next.tray);
      return next;
    },
    cliState: () => cliState(cliEnv()),
    installCli: () => installCli(cliEnv()),
    removeCli: () => removeCli(cliEnv()),
    updateState: async () => updateState(),
    checkUpdate: () => checkUpdate(),
    installUpdate: () => installUpdate(() => {
      if (!mayClose()) return false;
      status = { lines: [], busy: null };
      return quitting = true;
    }),
    usbHolders: () => usbHolders(device.usb.vid),
    stopAdb: () => stopAdb(),
  };
  for (const [name, answer] of Object.entries(answers)) ipcMain.handle(name, (_, arg) => (answer as (arg: unknown) => unknown)(arg));
  ipcMain.handle("program", (_, method: keyof DesktopPrograms, ...args: unknown[]) => {
    const answers: Record<keyof DesktopPrograms, unknown> = {
      prepare: programs.prepare, launch: programs.launch, read: programs.read, write: programs.write, exited: programs.exited, kill: programs.kill,
    };
    if (!Object.hasOwn(answers, method)) throw new Error("unknown request");
    return (answers[method] as (...args: unknown[]) => unknown).apply(programs, args);
  });
  ipcMain.handle("usb0", async (_, method: keyof Usb0Ops, ...args: unknown[]) => {
    const ops = await usb0;
    if (!ops) throw new Error("no libusb0 on this system");
    return (ops[method] as (...args: unknown[]) => unknown)(...args);
  });
  ipcMain.on("status", (_, next: PageStatus) => setStatus(next));
  ipcMain.on("menu", (_, x: number, y: number) => { if (win) headerMenu().popup({ window: win, x, y }); });
}

function showTray(on: boolean): void {
  if (on === !!tray) return;
  if (!on) { tray?.destroy(); tray = null; return; }
  const image = mac ? nativeImage.createFromPath(join(__dirname, "trayTemplate@2x.png")).resize({ width: 22, height: 22 })
    : nativeImage.createFromPath(join(SITE, "icons/icon-192.png")).resize({ width: 24, height: 24 });
  if (mac) image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip("tinkerglass");
  if (!mac) tray.on("click", () => openWindow());   // on macOS a click opens the menu
  setStatus(status);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => openWindow());
  app.on("activate", () => openWindow());
  app.on("window-all-closed", () => { if (quitting || !tray) app.quit(); });
  app.on("before-quit", () => { quitting = true; });
  app.on("will-quit", (e) => {
    if (!programs.names().length) return;
    e.preventDefault();
    void programs.killAll().then(() => app.quit());
  });
  void app.whenReady().then(() => {
    if (!existsSync(join(SITE, "index.html"))) throw new Error(`no site in ${SITE}`);
    serveSite();
    permissions();
    answerPage();
    Menu.setApplicationMenu(applicationMenu());
    const settings = loadSettings(settingsFile());
    showTray(settings.tray);
    startUpdates((s) => win?.webContents.send("update", s));
    if (settings.openOnStart || !settings.tray) openWindow();
    void lookForUpdate();
    setInterval(() => void lookForUpdate(), 6 * 3600_000);
  }).catch((e: unknown) => {
    dialog.showErrorBox("tinkerglass could not start", e instanceof Error ? e.message : String(e));
    app.exit(1);
  });
}
