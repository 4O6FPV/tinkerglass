// The app's updates, from the GitHub release (electron-builder.yml `publish`): electron-updater replaces the AppImage, the
// .deb and the Windows app. macOS lets only a signed app replace itself, so there the download page opens instead.
import { app, net, shell } from "electron";
import { autoUpdater } from "electron-updater";
import { gt } from "semver";
import type { UpdateState } from "../../core/src/desktop.ts";
import { REPO_URL } from "../../web/src/lib/links.ts";

const version = app.getVersion();
const manual = process.platform === "darwin";
// -dev-<commit> and -pr-<n>-<commit> builds are no releases
const off = !app.isPackaged || /-(dev|pr)-/.test(version);

let state: UpdateState = { version, manual, phase: off ? "off" : "idle" };
let changed: (s: UpdateState) => void = () => {};
function set(patch: Partial<UpdateState>): UpdateState {
  state = { version, manual, phase: state.phase, latest: state.latest, ...patch };
  changed(state);
  return state;
}
const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0];

export const updateState = (): UpdateState => state;

export function startUpdates(onChange: (s: UpdateState) => void): void {
  changed = onChange;
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;   // its default in a release candidate, which then never sees the final release
  autoUpdater.on("download-progress", (p) => { if (state.phase === "downloading") set({ progress: Math.round(p.percent) }); });
  autoUpdater.on("error", () => {});   // the calls below reject with it as well
}

async function latest(): Promise<string | null> {
  if (!manual) {
    const found = await autoUpdater.checkForUpdates();
    return found?.isUpdateAvailable ? found.updateInfo.version : null;
  }
  const r = await net.fetch(`${REPO_URL.replace("//github.com/", "//api.github.com/repos/")}/releases/latest`);
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
  const tag = ((await r.json()) as { tag_name: string }).tag_name.replace(/^v/, "");
  return gt(tag, version) ? tag : null;
}

/** `quiet` (the periodic check): a failure, such as no network, changes nothing. */
export async function checkUpdate(quiet = false): Promise<UpdateState> {
  if (["off", "checking", "downloading", "ready"].includes(state.phase)) return state;
  const before = state;
  if (!quiet) set({ phase: "checking" });
  try {
    const found = await latest();
    if (quiet && state !== before) return state;   // the user started a check or the download meanwhile
    return set(found ? { phase: "available", latest: found } : { phase: "current", latest: undefined });
  } catch (e) {
    return quiet ? state : set({ phase: "error", message: reason(e) });
  }
}

/** Download the update found and restart into it, if `mayRestart` agrees then; otherwise it is offered again. */
export async function installUpdate(mayRestart: () => boolean): Promise<void> {
  if (state.phase !== "available") return;
  if (manual) { await shell.openExternal(`${REPO_URL}/releases/latest`); return; }
  set({ phase: "downloading", progress: 0 });
  try {
    await autoUpdater.downloadUpdate();
    if (!mayRestart()) { set({ phase: "available" }); return; }
    set({ phase: "ready" });
    autoUpdater.quitAndInstall();
  } catch (e) {
    set({ phase: "error", message: reason(e) });
  }
}
