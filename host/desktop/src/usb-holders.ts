// Who has the goggles' USB when the page cannot get it: usually an adb server, which takes every device in ADB mode.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { connect } from "node:net";
import { basename, join } from "node:path";
import type { UsbHolders } from "../../core/src/desktop.ts";

const PORT = Number(process.env.ANDROID_ADB_SERVER_PORT) || 5037;
const WAIT_MS = 3000;

/** One request to the adb server; null when none answers there. */
function ask(request: string, port: number): Promise<string | null> {
  return new Promise((done) => {
    let got = "";
    const s = connect(port, "127.0.0.1", () => s.write(request.length.toString(16).padStart(4, "0") + request));
    s.setTimeout(1000, () => s.destroy());
    s.on("data", (b) => { got += b.toString("latin1"); });
    s.on("error", () => {});
    s.on("close", () => done(got.startsWith("OKAY") ? got : null));
  });
}

export const adbRunning = async (port = PORT): Promise<boolean> => await ask("host:version", port) !== null;

/** `adb kill-server`, without needing adb. */
export async function stopAdb(port = PORT): Promise<void> {
  await ask("host:kill", port);
  for (const end = Date.now() + WAIT_MS; await adbRunning(port);) {
    if (Date.now() > end) throw new Error("the adb server did not stop");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
const text = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };

/** Linux: the programs of this user, but for `self`, that have a USB device of this vendor open. */
export function openedBy(vendorId: number, self = process.pid, root = "/"): string[] {
  const devices = join(root, "sys/bus/usb/devices"), three = (s: string) => s.trim().padStart(3, "0");
  const nodes = new Set(list(devices).filter((d) => parseInt(text(join(devices, d, "idVendor")), 16) === vendorId)
    .map((d) => `/dev/bus/usb/${three(text(join(devices, d, "busnum")))}/${three(text(join(devices, d, "devnum")))}`));
  if (!nodes.size) return [];
  const names = new Set<string>();
  for (const pid of list(join(root, "proc"))) {
    if (!/^\d+$/.test(pid) || Number(pid) === self) continue;
    const dir = join(root, "proc", pid);
    const has = list(join(dir, "fd")).some((fd) => { try { return nodes.has(readlinkSync(join(dir, "fd", fd))); } catch { return false; } });
    // the executable: Chromium writes over its command line, and Node calls its main thread MainThread
    if (has) try { names.add(basename(readlinkSync(join(dir, "exe"))).replace(/ \(deleted\)$/, "")); } catch { /* it ended */ }
  }
  return [...names].sort();
}

/** An adb server counts unless other programs are known to have the goggles: it then runs for another device. */
export async function usbHolders(vendorId: number, port = PORT, programs = process.platform === "linux" ? openedBy(vendorId) : []): Promise<UsbHolders> {
  return { adb: (!programs.length || programs.includes("adb")) && await adbRunning(port), programs };
}
