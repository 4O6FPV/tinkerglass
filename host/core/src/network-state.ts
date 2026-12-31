// What core.network is doing, in the shape the web app shows: the control protocol's Status.network (core.link reads
// the module's files, device/core/link/netstatus.c) and the requests that press its two switches.
import { launchApp } from "./apps.ts";
import { device } from "./contract.ts";
import type { LinkGoggles } from "./goggles.ts";
import { LinkState, NetworkFailureReason, WifiMode, type NetworkStatus } from "./gen/tinkerglass-control.ts";

export type LinkStateName = "down" | "starting" | "up" | "stopping";

export interface NetworkState {
  wifi: {
    state: LinkStateName;
    /** "" while down */
    mode: "" | "hotspot" | "join";
    ssid: string;
    interface: string;
    /** the link's IPv4 address; empty while it is starting */
    address: string;
    /** unix seconds the link came up */
    since: number;
    band: string;
  };
  mdns: {
    running: boolean;
    /** `<name>.local`, empty while it announces nothing */
    hostname: string;
  };
  /** every interface that is up with an IPv4 address (Wi-Fi, USB), loopback apart */
  addresses: { interface: string; address: string }[];
  /** devices on the hotspot */
  devices: { address: string; name: string }[];
  /** why the last press of the switch brought nothing up, while the link is down */
  failure: { reason: NetworkFailureReason; detail: string } | null;
}

const STATES: Partial<Record<LinkState, LinkStateName>> = {
  [LinkState.STARTING]: "starting", [LinkState.UP]: "up", [LinkState.STOPPING]: "stopping",
};

/** The control link's NetworkStatus in the hosts' shape. */
export function fromNetworkStatus(s: NetworkStatus): NetworkState {
  const w = s.wifi, state = (w && STATES[w.state]) ?? "down";
  return {
    wifi: {
      state,
      mode: state === "down" ? "" : w?.mode === WifiMode.HOTSPOT ? "hotspot" : w?.mode === WifiMode.JOIN ? "join" : "",
      ssid: w?.ssid ?? "", interface: w?.interface ?? "", address: w?.address ?? "", since: Number(w?.since ?? 0), band: w?.band ?? "",
    },
    mdns: { running: !!s.mdns?.running, hostname: s.mdns?.hostname ?? "" },
    addresses: s.addresses.map(({ interface: name, address }) => ({ interface: name, address })),
    devices: s.devices.map(({ address, name }) => ({ address, name })),
    failure: s.failure ? { reason: s.failure.reason, detail: s.failure.detail } : null,
  };
}

/** The menu entries of the two switches: a launch request with `up` or `down` after the entry's own arguments sets the
 *  switch to that state (a bare press flips it, which a page that shows a possibly old state must not do). */
export const LINK_ENTRY = device.network.entry;
export const MDNS_ENTRY = device.network.mdns_entry;

/** Press a switch: it takes the request only while the mods run (core.menu reads it). */
export async function setSwitch(g: Pick<LinkGoggles, "device">, entry: string, on: boolean): Promise<void> {
  await launchApp(g.device(), entry, [on ? "up" : "down"]);
}

const FAILURES: Partial<Record<NetworkFailureReason, { title: string; advice?: string }>> = {
  [NetworkFailureReason.START]: { title: "The network could not start" },
  [NetworkFailureReason.NO_NETWORK]: { title: "No network to join", advice: "Set its name and password below, then switch Network on again." },
  [NetworkFailureReason.SETTINGS]: { title: "A setting does not work" },
  [NetworkFailureReason.DJI_WIFI]: { title: "DJI's own Wi-Fi is on", advice: "Turn it off on the goggles first; nothing was changed." },
  [NetworkFailureReason.JOIN]: { title: "The goggles could not join the network" },
};

/** What to tell people about a failed press: the goggles' own words where they say more than the reason does. */
export function failureText({ reason, detail }: NonNullable<NetworkState["failure"]>): { title: string; text: string } {
  const known = FAILURES[reason];
  return { title: known?.title ?? "The network did not come up", text: known?.advice ?? detail };
}
