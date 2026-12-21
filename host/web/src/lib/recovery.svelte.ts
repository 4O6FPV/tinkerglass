// Reactive state for read-only Recovery mode (/app/recovery).
// Reuses an active app connection if present, otherwise opens plain ADB directly
// without pushing tinkerglass_link or touching SELinux.
import { sleep, type Device } from "#core/device.ts";
import { collectRecovery, type RecoveryProgress, type RecoveryResult } from "#core/recovery.ts";
import { reportEnvironment } from "#core/report-environment.ts";
import { enableAdb, UsbClaimError } from "#core/usb.ts";
import { app } from "./app.svelte.ts";
import { VERSION } from "./site.ts";
import { WebAdbDevice, grantedAdbDevice } from "./webadb.ts";

export type RecoveryStage = "idle" | "usb" | "waiting" | "scanning" | "done";

const sanitizeLines = (lines: string[]) =>
  lines.map((l) => l.replace(/^connected \(USB .*\)$/, "connected (goggles)"));

class RecoveryState {
  running = $state(false);
  needClick = $state(false);
  stage = $state<RecoveryStage>("idle");
  progress = $state<RecoveryProgress | null>(null);
  lines = $state<string[]>([]);
  error = $state<string | null>(null);
  claimError = $state<string | null>(null);
  result = $state<RecoveryResult | null>(null);
  private platformHint: string | undefined;

  log = (line: string) => {
    this.lines = [...this.lines, line];
  };

  reset() {
    this.running = false;
    this.needClick = false;
    this.stage = "idle";
    this.progress = null;
    this.lines = [];
    this.error = null;
    this.claimError = null;
    this.result = null;
  }

  private async runWithDevice(dev: Device, owned: WebAdbDevice | null) {
    try {
      this.stage = "scanning";
      this.log(`running read-only recovery scan (${dev.label.replace(/^USB .*$/, "goggles")})…`);
      const res = await collectRecovery(dev, {
        client: `web ${VERSION}`,
        platform:
          typeof navigator !== "undefined"
            ? reportEnvironment(navigator.userAgent, navigator.maxTouchPoints)
            : undefined,
        host: sanitizeLines(this.lines),
        onProgress: (p) => {
          this.progress = p;
          if (p.detail) this.log(p.detail);
        },
      });
      this.result = res;
      this.stage = "done";
      this.log(
        `done: ${res.summary.collected.length} file(s), ` +
          `${res.summary.otherMods.blocking.length} blocking finding(s), ` +
          `${res.summary.otherMods.warnings.length} warning(s)`,
      );
    } finally {
      this.progress = null;
      if (owned) await owned.close().catch(() => {});
    }
  }

  run = async () => {
    if (this.running) return;
    this.running = true;
    this.error = null;
    this.claimError = null;
    this.needClick = false;
    this.result = null;
    this.lines = [];
    try {
      // Reuse an existing connection without disrupting it.
      if (app.dev) {
        await this.runWithDevice(app.dev, null);
        return;
      }
      if (app.g && !app.g.link.lost) {
        await this.runWithDevice(app.g.device(), null);
        return;
      }

      // Otherwise connect plain ADB (no control server, no SELinux patch).
      this.stage = "usb";
      let dev: WebAdbDevice | null = null;
      if (await grantedAdbDevice()) {
        dev = await WebAdbDevice.connect(false, undefined, this.platformHint);
      } else {
        const r = await enableAdb(navigator.usb, {
          log: this.log,
          allowScan: app.devMode,
          confirmEnable: () => app.confirmRisks(),
          confirmFirmware: async () => true,
        });
        this.platformHint = r.alreadyEnabled ? undefined : r.firmware.platform;
        const twice = !r.alreadyEnabled && !!r.firmware.blackbox;
        this.stage = "waiting";
        this.log("waiting for the goggles to come back in ADB mode…");
        let seen: USBDevice | undefined;
        let same = 0;
        for (let i = 0; i < (twice ? 60 : 30) && !dev; i++) {
          await sleep(500);
          const d = (await grantedAdbDevice().catch(() => undefined))?.raw;
          same = d && d === seen ? same + 1 : 0;
          seen = d;
          try {
            if (d && same >= (twice ? 4 : 0)) {
              dev = await WebAdbDevice.connect(false, undefined, this.platformHint);
            }
          } catch {
            /* still settling */
          }
        }
        if (!dev) {
          this.needClick = true;
          this.stage = "idle";
          this.log("click Choose the goggles to grant ADB access");
          return;
        }
      }
      await this.runWithDevice(dev, dev);
    } catch (e) {
      this.stage = "idle";
      if (e instanceof UsbClaimError) {
        this.claimError = e.reason ?? "";
      } else {
        this.error = e instanceof Error ? e.message : String(e);
      }
      this.log(`error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.running = false;
    }
  };

  pickDevice = async () => {
    if (this.running) return;
    this.running = true;
    this.error = null;
    this.claimError = null;
    try {
      const dev = await WebAdbDevice.connect(true, undefined, this.platformHint);
      this.needClick = false;
      await this.runWithDevice(dev, dev);
    } catch (e) {
      this.stage = "idle";
      if (e instanceof UsbClaimError) {
        this.claimError = e.reason ?? "";
      } else {
        this.error = e instanceof Error ? e.message : String(e);
      }
      this.log(`error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.running = false;
    }
  };

  download() {
    if (!this.result) return;
    const blob = new Blob([this.result.zip as BlobPart], { type: "application/zip" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = this.result.filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  async copySummary(): Promise<boolean> {
    if (!this.result) return false;
    try {
      await navigator.clipboard.writeText(JSON.stringify(this.result.summary, null, 2));
      return true;
    } catch {
      this.error = "copy failed; use Download archive instead";
      return false;
    }
  }
}

export const recovery = new RecoveryState();
