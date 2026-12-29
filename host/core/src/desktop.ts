// What the desktop app (host/desktop) and the web app in its window say to each other: the types only, free of any
// Electron import. The app's preload puts a DesktopBridge at `window.tgDesktop`; in a browser there is none.

import type { ModProgram } from "./mod/installed.ts";
import type { Usb0Ops } from "./usb0.ts";

export interface DesktopSettings {
  /** a tray icon, with which the app stays when its window is closed; without it, closing the window quits */
  tray: boolean;
  /** open the window when the app starts, not only the tray icon; without the tray it always opens */
  openOnStart: boolean;
  /** the mods whose program for the PC may run: their repository, or `local:<id>` */
  programs: string[];
}

/** The `tg` command in the user's shell: a small script that runs the CLI inside the app. */
export interface CliState {
  /** where the command is, or would be put */
  path: string;
  /** the command exists and is a desktop app's */
  installed: boolean;
  /** it runs another copy of the app (the app was moved) */
  stale: boolean;
  /** something else is at `path`: it is never replaced */
  conflict: boolean;
  /** the folder is on the PATH of a new terminal; null when that could not be read */
  onPath: boolean | null;
  /** the line that puts the folder on the PATH ("" on Windows, where installing does it) */
  pathLine: string;
}

/** `off`: a development build, which has no updates. */
export type UpdatePhase = "off" | "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "error";

export interface UpdateState {
  version: string;
  phase: UpdatePhase;
  /** this build cannot replace itself: installing opens the download page */
  manual: boolean;
  latest?: string;
  /** download progress, 0 to 100 */
  progress?: number;
  message?: string;
}

export interface NavigateRequest {
  go?: "app" | "mods" | "about" | "settings";
  theme?: "system" | "light" | "dark";
}

/** What the page tells the app: the tray shows it, and closing the window asks first while it is busy. */
export interface PageStatus {
  /** one line each for the tray; empty when no goggles are connected */
  lines: string[];
  /** the operation that closing would break off halfway, e.g. "Installing"; not a connection or a restart of the mods */
  busy: string | null;
}

/** Who has the goggles' USB when the page cannot get it. */
export interface UsbHolders {
  /** an adb server runs on this computer, and no other program is known to have the goggles instead */
  adb: boolean;
  /** the programs that have the goggles open; only Linux tells, elsewhere empty */
  programs: string[];
}

/** Mods' programs for the PC (panels' launchHost); a program is named by the number `launch` answers. */
export interface DesktopPrograms {
  /** gets it from the mod's release when it is not there yet, and asks the user the first time a mod wants to run one */
  prepare(program: ModProgram): Promise<void>;
  /** starts it, prepared or not */
  launch(program: ModProgram, args: string[]): Promise<number>;
  read(id: number, stream: "stdout" | "stderr"): Promise<Uint8Array | null>;
  write(id: number, bytes: Uint8Array | null): Promise<void>;
  exited(id: number): Promise<number | null>;
  kill(id: number): Promise<void>;
}

export interface DesktopBridge {
  getSettings(): Promise<DesktopSettings>;
  setSettings(patch: Partial<DesktopSettings>): Promise<DesktopSettings>;
  cliState(): Promise<CliState>;
  installCli(): Promise<CliState>;
  removeCli(): Promise<CliState>;
  updateState(): Promise<UpdateState>;
  checkUpdate(): Promise<UpdateState>;
  installUpdate(): Promise<void>;
  usbHolders(): Promise<UsbHolders>;
  /** end the adb server, as `adb kill-server` does */
  stopAdb(): Promise<void>;
  /** the USB driver of DJI Assistant, which the page's WebUSB cannot use; only on Windows */
  usb0?: Usb0Ops;
  programs: DesktopPrograms;
  setStatus(status: PageStatus): void;
  /** the menu of the header's ⋯ button, at this point of the page */
  showMenu(x: number, y: number): void;
  onNavigate(listener: (request: NavigateRequest) => void): void;
  onUpdate(listener: (state: UpdateState) => void): () => void;
}
