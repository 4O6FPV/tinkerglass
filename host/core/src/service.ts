// Opening the dji_services channel for hosts. Firmware the contract does not name falls back to the
// blackbox channel (the platform has one); when the unit rejects it with 0xd6, retry through sys_perf.
import type { ServiceChannel } from "./backend.ts";
import { BlackboxRejected } from "./blackbox.ts";

export interface ServiceChannelOptions {
  blackbox: () => Promise<ServiceChannel>;
  /** the sys_perf channel over root ADB, when the firmware/platform has it */
  sysPerf?: () => Promise<ServiceChannel>;
  /** send a harmless command at open, so an unlisted firmware picks sys_perf before the caller changes the goggles */
  probe?: boolean;
  log?: (line: string) => void;
}

export async function openServiceWithFallback(opts: ServiceChannelOptions): Promise<ServiceChannel> {
  const blackbox = await opts.blackbox();
  let sysPerf: ServiceChannel | undefined;
  let blackboxClosed = false, closed = false, failed: unknown;
  const channel: ServiceChannel = {
    async run(cmd) {
      if (sysPerf) return sysPerf.run(cmd);
      if (failed) throw failed;
      try {
        return await blackbox.run(cmd);
      } catch (error) {
        if (!(error instanceof BlackboxRejected) || !opts.sysPerf) throw error;
        opts.log?.("dji_blackbox rejected the command (0xd6); using the sys_perf dji_services channel over root ADB");
        await blackbox.close().catch(() => undefined);
        blackboxClosed = true;
        try {
          sysPerf = await opts.sysPerf();
        } catch (openError) {
          failed = openError;
          throw openError;
        }
        return sysPerf.run(cmd);
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      if (sysPerf) await sysPerf.close();
      else if (!blackboxClosed) await blackbox.close();
    },
  };
  if (opts.probe) {
    try {
      await channel.run(":");
    } catch (error) {
      await channel.close().catch(() => undefined);
      throw error;
    }
  }
  return channel;
}
