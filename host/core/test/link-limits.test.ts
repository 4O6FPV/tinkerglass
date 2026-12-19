// What the client refuses or cuts off itself: a shell command's output beyond SHELL_OUT_MAX.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ClientMessage, ServerMessage } from "../src/gen/tinkerglass-control.ts";
import { ControlLink, FrameReader, PROTOCOL, Role, SHELL_OUT_MAX, frame, type Pipe, type Request } from "../src/link.ts";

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
