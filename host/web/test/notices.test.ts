import assert from "node:assert/strict";
import { test } from "node:test";
import { isDismissed, keepDismissed, noticeId } from "../src/lib/notices.ts";

test("a dismissed banner stays dismissed, others do not", () => {
  const m = new Map<string, string>();
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  assert.equal(isDismissed("a", store), false);
  keepDismissed("a", store);
  assert.equal(isDismissed("a", store), true);
  assert.equal(isDismissed("b", store), false);
});

test("a broken store dismisses nothing, and IDs are safe in a selector", () => {
  const broken = () => { throw new Error("denied"); };
  assert.equal(isDismissed("a", { getItem: broken }), false);
  keepDismissed("a", { setItem: broken });
  assert.equal(noticeId("fw", '01.00"]{'), "fw-01.00___");
});
