// The window's preload: `window.tgDesktop` (host/core/src/desktop.ts), and nothing else of Electron, for the page.
import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, UpdateState } from "../../core/src/desktop.ts";

const bridge: DesktopBridge = {
  getSettings: () => ipcRenderer.invoke("getSettings"),
  setSettings: (patch) => ipcRenderer.invoke("setSettings", patch),
  cliState: () => ipcRenderer.invoke("cliState"),
  installCli: () => ipcRenderer.invoke("installCli"),
  removeCli: () => ipcRenderer.invoke("removeCli"),
  updateState: () => ipcRenderer.invoke("updateState"),
  checkUpdate: () => ipcRenderer.invoke("checkUpdate"),
  installUpdate: () => ipcRenderer.invoke("installUpdate"),
  setStatus: (status) => ipcRenderer.send("status", status),
  onNavigate: (listener) => { ipcRenderer.on("navigate", (_, request) => listener(request)); },
  onUpdate: (listener) => {
    const on = (_: unknown, state: UpdateState) => listener(state);
    ipcRenderer.on("update", on);
    return () => { ipcRenderer.off("update", on); };
  },
};
contextBridge.exposeInMainWorld("tgDesktop", bridge);
