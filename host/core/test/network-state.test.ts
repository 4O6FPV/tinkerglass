// What the web app shows of core.network: the control protocol's Status.network in the hosts' shape, and the switches' requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Device } from "../src/device.ts";
import { LinkState, NetworkFailureReason, WifiMode, type NetworkStatus } from "../src/gen/tinkerglass-control.ts";
import type { LinkGoggles } from "../src/goggles.ts";
import { failureText, fromNetworkStatus, setSwitch } from "../src/network-state.ts";

const empty: NetworkStatus = { wifi: undefined, mdns: undefined, addresses: [], devices: [], failure: undefined };

test("a link that is up, with its addresses, name and devices", () => {
  const s = fromNetworkStatus({
    wifi: { state: LinkState.UP, mode: WifiMode.HOTSPOT, ssid: "tinkerglass", interface: "wlan0", address: "192.168.4.1", since: 1764937000, band: "24" },
    mdns: { running: true, hostname: "tinkerglass-ab12.local" },
    addresses: [{ interface: "wlan0", address: "192.168.4.1" }, { interface: "rndis0", address: "192.168.42.2" }],
    devices: [{ address: "192.168.4.50", name: "phone" }],
    failure: undefined,
  });
  assert.deepEqual(s.wifi, { state: "up", mode: "hotspot", ssid: "tinkerglass", interface: "wlan0", address: "192.168.4.1", since: 1764937000, band: "24" });
  assert.deepEqual(s.mdns, { running: true, hostname: "tinkerglass-ab12.local" });
  assert.equal(s.addresses.length, 2);
  assert.deepEqual(s.devices, [{ address: "192.168.4.50", name: "phone" }]);
  assert.equal(s.failure, null);
});

test("down, a state not reported, and the module's absence read as down", () => {
  for (const wifi of [undefined, { state: LinkState.DOWN, mode: WifiMode.HOTSPOT, ssid: "x", interface: "", address: "", since: 0, band: "" },
    { state: LinkState.UNSPECIFIED, mode: WifiMode.UNSPECIFIED, ssid: "", interface: "", address: "", since: 0, band: "" }]) {
    const s = fromNetworkStatus({ ...empty, wifi });
    assert.equal(s.wifi.state, "down");
    assert.equal(s.wifi.mode, "", "a down link has no mode");
  }
  assert.deepEqual(fromNetworkStatus(empty).mdns, { running: false, hostname: "" });
});

test("the states of a link on its way, and why a press failed", () => {
  const wifi = (state: LinkState) => ({ state, mode: WifiMode.JOIN, ssid: "home", interface: "wlan0", address: "", since: 0, band: "24" });
  assert.equal(fromNetworkStatus({ ...empty, wifi: wifi(LinkState.STARTING) }).wifi.state, "starting");
  assert.equal(fromNetworkStatus({ ...empty, wifi: wifi(LinkState.STOPPING) }).wifi.state, "stopping");
  const why = (reason: NetworkFailureReason, detail: string) => failureText(fromNetworkStatus({ ...empty, failure: { reason, detail } }).failure!);
  assert.deepEqual(why(NetworkFailureReason.JOIN, "no DHCP address within 15 s"), { title: "The goggles could not join the network", text: "no DHCP address within 15 s" });
  assert.match(why(NetworkFailureReason.DJI_WIFI, "x").text, /Turn it off on the goggles/, "the advice is the host's, not the goggles' English");
  assert.deepEqual(why(77 as NetworkFailureReason, "what newer goggles say"), { title: "The network did not come up", text: "what newer goggles say" });
});

test("a switch asks for a state, not for a flip", async () => {
  const written: string[] = [];
  const dev: Device = {
    label: "fake", push: async () => assert.fail(), pull: async () => assert.fail(),
    sh: async (cmd) => { written.push(cmd); return { out: "", code: cmd.startsWith("[ -e") ? 1 : 0 }; },
  };
  const g = { device: () => dev } as unknown as LinkGoggles;
  await setSwitch(g, "core.network.0", true);
  await setSwitch(g, "core.network.1", false);
  assert.match(written[0], /core\.network\.0 up/);
  assert.ok(written.some((c) => /core\.network\.1 down/.test(c)));
});
