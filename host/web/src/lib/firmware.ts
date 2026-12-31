// The firmware warning: shown on every page while connected goggles run a firmware other than
// the tested one (untested, or not known at all) or an older supported one, however the connection
// came about.
import { firmwareListText, oldFirmwareNote, platformName, type FirmwareInfo } from "#core/contract.ts";

export interface FirmwareWarning {
  kind: "untested" | "old";
  title: string;
  body: string;
}

function firmwareSupportedText(fw: FirmwareInfo): string {
  const supported = fw.supported.length ? fw.supported : fw.latest ? [fw.latest] : [];
  if (supported.length === 0) return "";
  if (supported.length === 1) return `${supported[0]} only`;
  return firmwareListText(supported);
}

export function firmwareWarning(fw: FirmwareInfo | null, connected: boolean): FirmwareWarning | null {
  if (!connected || !fw) return null;
  const old = oldFirmwareNote(fw);
  if (old) return { kind: "old", title: `New tinkerglass updates will focus on firmware ${fw.latest}`, body: old };
  if (fw.status === "supported") return null;
  const advisory = fw.platform === "zv902"
    ? " Do not update to 01.00.1700 yet — it is not supported."
    : "";
  const supported = firmwareSupportedText(fw);
  return {
    kind: "untested",
    title: `${fw.version ? `Untested firmware ${fw.version}` : "Unknown firmware"}: mods may not work`,
    body: supported
      ? `tinkerglass supports firmware ${supported}. Mods may crash the goggles' menu (it comes back by itself) ` +
        `or not work at all.${advisory}`
      : `tinkerglass has no supported firmware for the ${platformName(fw.platform)} yet. Mods may crash the goggles' menu (it comes back by itself) ` +
        `or not work at all.`,
  };
}
