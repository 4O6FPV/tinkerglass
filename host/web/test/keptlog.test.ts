import assert from "node:assert/strict";
import { test } from "node:test";
import { readKeptLog, writeKeptLog } from "../src/lib/keptlog.ts";
test("kept logs cap entries and ignore malformed storage", () => {
  const values = new Map<string,string>();
  (globalThis as any).localStorage = { getItem:(k:string)=>values.get(k) ?? null, setItem:(k:string,v:string)=>values.set(k,v) };
  writeKeptLog(Array.from({length: 405},(_,i)=>String(i)));
  assert.equal(readKeptLog().length, 400);
  assert.equal(readKeptLog()[0], "5");
  values.set("tg.host-log", "{bad");
  assert.deepEqual(readKeptLog(), []);
});
