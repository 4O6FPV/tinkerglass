import assert from "node:assert/strict";
import { test } from "node:test";
import { reportEnvironment } from "../src/report-environment.ts";

test("support reports omit device names and distinguish desktop from mobile", () => {
  assert.equal(reportEnvironment("Linux Android 13 PrivateModel Chrome/123 Safari/12"), "Chromium on Android");
  assert.equal(reportEnvironment("Windows NT Chrome/123 Safari/12 Edg/123"), "Edge on Windows");
  assert.equal(reportEnvironment("iPhone Version/16 Safari/1"), "Safari on iOS");
  assert.equal(reportEnvironment("Linux Firefox/124"), "Firefox on Linux");
  assert.equal(reportEnvironment("PrivateModel"), "unknown browser on unknown OS");
});
