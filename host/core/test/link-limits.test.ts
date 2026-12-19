// What the client refuses or cuts off itself: a request the server could not decode (a field
// beyond nanopb.options' room), a shell command's output beyond SHELL_OUT_MAX.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ClientMessage, ServerMessage } from "../src/gen/tinkerglass-control.ts";
import { Code, ControlLink, FIELD_MAX, FrameReader, LinkError, PROTOCOL, Role, SHELL_OUT_MAX, frame, type Pipe, type Request } from "../src/link.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** A scripted server: `answer` gets each request and returns the messages to send back. */
function fakeServer(answer: (q: Request) => ServerMessage[]) {
  const reader = new FrameReader();
  const out: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  const push = (m: ServerMessage) => { out.push(frame(ServerMessage.encode(m).finish())); wake?.(); };
  const requests: Request[] = [];
  const pipe: Pipe = {
    async send(data) {
      for (const f of reader.push(data)) {
        const m = ClientMessage.decode(f).body;
        if (m?.$case === "hello") push({ body: { $case: "welcome", value: { protocol: PROTOCOL, version: "test", interface: 0 } } });
        if (m?.$case === "request") { requests.push(m.value); for (const r of answer(m.value)) push(r); }
      }
    },
    async recv() {
      while (!out.length) await new Promise<void>((ok) => { wake = ok; });
      return out.shift()!;
    },
    close: async () => {},
  };
  return { link: new ControlLink(pipe), requests };
}

test("shellExec fails once the output passes SHELL_OUT_MAX, at once and with why", async () => {
  const chunk = new Uint8Array(8192).fill(0x78);
  const { link } = fakeServer((q) => [
    ...Array.from({ length: SHELL_OUT_MAX / chunk.length + 1 }, () => ({
      body: { $case: "event" as const, value: { body: { $case: "shell" as const, value: { id: q.id, session: 0, data: chunk, exited: false, exitCode: 0 } } } },
    })),
    // never answered: the failure must not wait for the timeout
  ]);
  await link.hello(Role.CLI, "test", 500);
  const t0 = Date.now();
  await assert.rejects(link.shellExec("yes"), /running a shell command: the command's output is over 16 MiB/);
  assert.ok(Date.now() - t0 < 5000, `after ${Date.now() - t0} ms`);
  assert.equal(link.lost, null, "the link goes on");
});

test("the client's field limits are the server's (nanopb.options), each field of those requests listed", () => {
  const options = new Map<string, { size?: number; count?: number }>();
  for (const line of readFileSync(join(REPO, "device/core/link/nanopb.options"), "utf8").split("\n")) {
    const m = /^tinkerglass\.control\.v1\.(\w+\.\w+)\s+(.*)$/.exec(line);
    if (!m) continue;
    options.set(m[1], { size: Number(/max_size:(\d+)/.exec(m[2])?.[1]) || undefined, count: Number(/max_count:(\d+)/.exec(m[2])?.[1]) || undefined });
  }
  const nested: Record<string, string> = { "setConfig.values": "Setting" };
  const messages = new Set<string>();
  const listed = new Set<string>();
  for (const [key, max] of Object.entries(FIELD_MAX)) {
    const parts = key.replace(/#$/, "").split(".");
    const msg = parts.length > 2 ? nested[`${parts[0]}.${parts[1]}`] : parts[0][0].toUpperCase() + parts[0].slice(1);
    const name = `${msg}.${parts.at(-1)!.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
    messages.add(msg);
    listed.add(`${name}${key.endsWith("#") ? "#" : ""}`);
    assert.equal(key.endsWith("#") ? options.get(name)?.count : options.get(name)?.size, max, key);
  }
  for (const [name, o] of options) {
    if (!messages.has(name.split(".")[0])) continue;
    if (o.size) assert.ok(listed.has(name), `${name} max_size is missing in FIELD_MAX`);
    if (o.count) assert.ok(listed.has(`${name}#`), `${name} max_count is missing in FIELD_MAX`);
  }
});

test("a field the server could not decode fails at once, nothing sent", async () => {
  const { link, requests } = fakeServer((q) => [{
    body: { $case: "response", value: { id: q.id, code: Code.OK, message: "", body: { $case: "shellExit", value: { exitCode: 0 } } } },
  }]);
  await link.hello(Role.CLI, "test", 500);
  await assert.rejects(link.shellExec("x".repeat(8192)),
    (e: LinkError) => e.code === Code.INVALID && /running a shell command: command is 8192 bytes; the goggles take at most 8191/.test(e.message));
  await assert.rejects(link.shellExec("ä".repeat(4096)), /command is 8192 bytes/, "bytes, not characters");
  await assert.rejects(link.setConfig("m", Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, "v"])), false),
    /saving the settings: values has 33 entries; the goggles take at most 32/);
  await assert.rejects(link.readFile(`/${"p".repeat(255)}`), /path is 256 bytes; the goggles take at most 255/);
  assert.equal(requests.length, 0);
  assert.equal((await link.shellExec("x".repeat(8191))).code, 0, "what fits goes");
  assert.equal(requests.length, 1);
});
