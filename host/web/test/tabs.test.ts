// One tab on the link: a tab asks the others before it claims a link interface, and a tab that
// holds one answers (another tab is modelled by a BroadcastChannel of the same name).
import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLink, otherTabHolds, releaseLink } from "../src/lib/tabs.ts";

const NAME = "tinkerglass-link";
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

test("a tab that asks learns whether another tab holds a link", async () => {
  assert.equal(await otherTabHolds(50), false, "no other tab");
  const other = new BroadcastChannel(NAME);
  other.onmessage = (e) => { if (e.data === "ask") other.postMessage("held"); };
  try {
    assert.equal(await otherTabHolds(), true);
  } finally { other.close(); }
});

test("a tab that holds a link answers, and stops when it lets go", async () => {
  const other = new BroadcastChannel(NAME);
  const answers: unknown[] = [];
  other.onmessage = (e) => answers.push(e.data);
  try {
    holdLink();
    other.postMessage("ask");
    await sleep(50);
    assert.deepEqual(answers, ["held"]);
    releaseLink();
    other.postMessage("ask");
    await sleep(50);
    assert.deepEqual(answers, ["held"], "no answer after letting go");
  } finally { releaseLink(); other.close(); }
});
