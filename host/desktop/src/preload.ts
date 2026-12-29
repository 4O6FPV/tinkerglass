// The window's preload: `window.tgDesktop` (host/core/src/desktop.ts), and nothing else of Electron, for the page.
import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge, DesktopPrograms, UpdateState } from "../../core/src/desktop.ts";
import type { Usb0Ops } from "../../core/src/usb0.ts";

const usb0 = (method: keyof Usb0Ops) => (...args: unknown[]) => ipcRenderer.invoke("usb0", method, ...args);

const program = (method: keyof DesktopPrograms) => (...args: unknown[]) => ipcRenderer.invoke("program", method, ...args);

const bridge: DesktopBridge = {
  programs: { prepare: program("prepare"), launch: program("launch"), read: program("read"), write: program("write"), exited: program("exited"), kill: program("kill") },
  ...(process.platform === "win32" ? {
    usb0: { list: usb0("list"), open: usb0("open"), close: usb0("close"), control: usb0("control"), write: usb0("write"), read: usb0("read") },
  } : {}),
  getSettings: () => ipcRenderer.invoke("getSettings"),
  setSettings: (patch) => ipcRenderer.invoke("setSettings", patch),
  cliState: () => ipcRenderer.invoke("cliState"),
  installCli: () => ipcRenderer.invoke("installCli"),
  removeCli: () => ipcRenderer.invoke("removeCli"),
  updateState: () => ipcRenderer.invoke("updateState"),
  checkUpdate: () => ipcRenderer.invoke("checkUpdate"),
  installUpdate: () => ipcRenderer.invoke("installUpdate"),
  usbHolders: () => ipcRenderer.invoke("usbHolders"),
  stopAdb: () => ipcRenderer.invoke("stopAdb"),
  setStatus: (status) => ipcRenderer.send("status", status),
  showMenu: (x, y) => ipcRenderer.send("menu", x, y),
  onNavigate: (listener) => { ipcRenderer.on("navigate", (_, request) => listener(request)); },
  onUpdate: (listener) => {
    const on = (_: unknown, state: UpdateState) => listener(state);
    ipcRenderer.on("update", on);
    return () => { ipcRenderer.off("update", on); };
  },
};
contextBridge.exposeInMainWorld("tgDesktop", bridge);
