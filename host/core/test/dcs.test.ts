// N3 01.00.1000+ DCS root path: MD5, USTAR tar, shell framing and the tar import sequence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firmwareInfo } from "../src/contract.ts";
import {
  DcsSession, dcsAdbScript, dcsAdbTar, dcsShellFrame, encodeSysPerfCommand, md5,
  sysPerfHookName, sysPerfHookPaths, traversalPath, ustarTar,
  type DcsLink,
} from "../src/dcs.ts";
import { parseDumlFrames } from "../src/blackbox.ts";
import { frame } from "../src/duml.ts";

const N3_1500 = firmwareInfo("01.00.1500", "zv300");
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

test("N3 firmware carries the sys_perf/DCS contract; the Goggles 3 have neither", () => {
  for (const version of ["01.00.0900", "01.00.1500"]) {
    const fw = firmwareInfo(version, "zv300");
    assert.equal(fw.sysPerf?.hook_dir, "/blackbox/system/sys_perf");
    assert.equal(fw.sysPerf?.max_filename_bytes, 85);
    assert.equal(fw.sysPerf?.poll_period_s, 60);
    assert.equal(fw.dcs?.export_dir, "/data/export/exported");
    assert.equal(fw.dcs?.adb_script, "/data/dji/tg-adb-dcs.sh");
  }
  const g3 = firmwareInfo("01.00.1600", "zv902");
  assert.deepEqual([g3.sysPerf, g3.dcs], [null, null]);
});

test("sys_perf hook names encode /, fit the monitor limit, and cover every active dir and index", () => {
  const cfg = N3_1500.sysPerf!;
  const cmd = "sh /data/dji/tg-adb-dcs.sh";
  assert.equal(encodeSysPerfCommand(cmd), "x=${PATH:0:1};sh ${x}data${x}dji${x}tg-adb-dcs.sh");
  assert.throws(() => encodeSysPerfCommand("a\nb"), /control/);
  assert.throws(() => encodeSysPerfCommand(""), /empty/);
  const name = sysPerfHookName(cfg, "1", cmd);
  assert.equal(name, "ktop.log.1;x=${PATH:0:1};sh ${x}data${x}dji${x}tg-adb-dcs.sh #.9999");
  const priorityName = sysPerfHookName(cfg, "1", cmd, cfg.hook_priority_suffix);
  assert.equal(priorityName, "ktop.log.1;x=${PATH:0:1};sh ${x}data${x}dji${x}tg-adb-dcs.sh #.1");
  assert.ok(new TextEncoder().encode(name).length <= cfg.max_filename_bytes);
  assert.ok(new TextEncoder().encode(priorityName).length <= cfg.max_filename_bytes);
  const paths = sysPerfHookPaths(cfg, cmd);
  assert.equal(paths.length, 16);
  assert.ok(paths.every((p) => p.startsWith("/blackbox/system/sys_perf/")));
  assert.equal(new Set(paths).size, 16);
  assert.equal(paths[0], `/blackbox/system/sys_perf/0/${priorityName}`);
  assert.equal(paths[1], `/blackbox/system/sys_perf/0/${sysPerfHookName(cfg, "2", cmd, cfg.hook_priority_suffix)}`);
  assert.equal(paths[2], `/blackbox/system/sys_perf/0/${sysPerfHookName(cfg, "3", cmd, cfg.hook_priority_suffix)}`);
  assert.equal(paths[3], `/blackbox/system/sys_perf/0/${sysPerfHookName(cfg, "4", cmd, cfg.hook_suffix)}`);
  assert.throws(() => sysPerfHookName({ ...cfg, max_filename_bytes: 10 }, "1", "true"), /over the 10-byte limit/);
});

test("md5 matches known vectors and block data", () => {
  assert.equal(hex(md5(new Uint8Array())), "d41d8cd98f00b204e9800998ecf8427e");
  assert.equal(hex(md5(new TextEncoder().encode("abc"))), "900150983cd24fb0d6963f7d28e17f72");
  assert.equal(hex(md5(new TextEncoder().encode("The quick brown fox jumps over the lazy dog"))), "9e107d9d372bb6826bd81d3542a419d6");
  const block = new Uint8Array(512).map((_, i) => i & 0xff);
  assert.equal(hex(md5(block)), "f5c8e3c31c044bae0e65569560b54332");
});

function parseHeader(tar: Uint8Array, at: number) {
  const name = new TextDecoder().decode(tar.subarray(at, at + 100)).replace(/\0.*$/s, "");
  const prefix = new TextDecoder().decode(tar.subarray(at + 345, at + 500)).replace(/\0.*$/s, "");
  const size = Number.parseInt(new TextDecoder().decode(tar.subarray(at + 124, at + 136)).replace(/\0.*$/s, ""), 8);
  const mode = Number.parseInt(new TextDecoder().decode(tar.subarray(at + 100, at + 108)).replace(/\0.*$/s, ""), 8);
  return { path: prefix ? `${prefix}/${name}` : name, size, mode };
}

test("USTAR tar splits long paths into prefix/name and pads to 512 bytes", () => {
  const longPath = traversalPath("/blackbox/system/sys_perf/0/ktop.log.1;x=${PATH:0:1};sh ${x}data${x}dji${x}tg-adb-dcs.sh #.9999");
  assert.ok(longPath.length > 100);
  const data = new TextEncoder().encode("hello");
  const tar = ustarTar([
    { path: "short.txt", data, mode: 0o755 },
    { path: longPath, data: new Uint8Array(), mode: 0o644 },
  ]);
  assert.equal(tar.length % 512, 0);
  const first = parseHeader(tar, 0);
  assert.equal(first.path, "short.txt");
  assert.equal(first.size, 5);
  assert.equal(first.mode, 0o755);
  assert.equal(new TextDecoder().decode(tar.subarray(512, 517)), "hello");
  const second = parseHeader(tar, 1024);
  assert.equal(second.path, longPath);
  assert.equal(second.size, 0);
  assert.equal(second.mode, 0o644);
});

test("dcsAdbTar carries the switch script and 16 hook files, with cleanup", () => {
  const cfg = N3_1500.dcs!, sp = N3_1500.sysPerf!;
  const tar = dcsAdbTar(cfg, sp, "tgroot-test.tar");
  assert.equal(tar.length % 512, 0);
  const text = dcsAdbScript(cfg, "tgroot-test.tar");
  assert.match(text, /setprop service\.adb\.root 1/);
  assert.doesNotMatch(text, /service\.adb\.tcp\.port/);
  assert.match(text, /setprop sys\.usb\.config none/);
  assert.match(text, /rm -f \/blackbox\/system\/sys_perf\/\*\/\*tg-adb-dcs\.sh\*/);
  assert.match(text, /rm -f \/data\/export\/exported\/tgroot-test\.tar/);
  assert.match(text, /rm -f \/data\/export\/exported\/tgroot-\*\.tar /, "tars of attempts that were cut off");
  assert.match(text, /rm -f \/data\/dji\/tg-adb-dcs\.sh\n/);
  assert.ok(text.indexOf("rm -f /blackbox/system/sys_perf") < text.indexOf("setprop sys.usb.config none"), "hooks are retired before the USB switch");
  let count = 0;
  for (let at = 0; at < tar.length;) {
    const h = parseHeader(tar, at);
    if (!h.path) break;
    count++;
    if (h.path.endsWith("/tg-adb-dcs.sh")) assert.equal(h.mode, 0o755);
    at += 512 + ((h.size + 511) & ~511);
  }
  assert.equal(count, 17);
});

test("DcsSession uploads 512-byte blocks and imports the tar", async () => {
  const tar = ustarTar([{ path: "data/dji/tg-adb-dcs.sh", data: new TextEncoder().encode("echo hi\n"), mode: 0o755 }]);
  const blocks = tar.length / 512;
  const seen: Uint8Array[] = [];
  let blockIndex = -1;
  const link: DcsLink = {
    async exchange(f, _timeoutMs, done) {
      const p = parseDumlFrames(f)[0];
      const cmd = new TextDecoder("latin1").decode(p.payload).replace(/\0$/, "");
      assert.match(cmd, /^msg_send host_id=0x1704 /);
      const m = /data=0x([0-9a-f]*)$/.exec(cmd)!;
      const payload = new Uint8Array(m[1].length / 2);
      for (let i = 0; i < payload.length; i++) payload[i] = Number.parseInt(m[1].slice(2 * i, 2 * i + 2), 16);
      seen.push(payload);
      let resp: Uint8Array;
      if (cmd.startsWith("msg_send host_id=0x1704 cmd_set=0x0 cmd_id=0x2a data=0x")) {
        if (payload[0] === 1) {
          const total = payload[1] | (payload[2] << 8) | (payload[3] << 16) | (payload[4] << 24);
          blockIndex++;
          assert.equal(total, (blockIndex + 1) * 512, "blocks go up one by one");
          resp = new Uint8Array(14);
          resp[0] = 0;
          const off = total - 512;
          resp[10] = off & 0xff; resp[11] = (off >>> 8) & 0xff; resp[12] = (off >>> 16) & 0xff; resp[13] = (off >>> 24) & 0xff;
        } else if (payload[0] === 2) {
          const blk = tar.subarray(blockIndex * 512, blockIndex * 512 + 512);
          assert.deepEqual(payload.subarray(5, 476), blk.subarray(0, 471));
          resp = new Uint8Array([0]);
        } else if (payload[0] === 3) {
          const blk = tar.subarray(blockIndex * 512, blockIndex * 512 + 512);
          assert.deepEqual(payload.subarray(1, 17), md5(blk));
          resp = new Uint8Array([0]);
        } else throw new Error(`unexpected upload op ${payload[0]}`);
      } else if (cmd.includes("cmd_set=0x50 cmd_id=0x10 data=0x02")) {
        assert.match(cmd, /2f646174612f6578706f72742f6578706f727465642f7467726f6f742d746573742e746172/);
        resp = new Uint8Array([0, 2]);
      } else if (cmd.includes("cmd_set=0x50 cmd_id=0x10 data=0x08")) {
        assert.match(cmd, /7467726f6f742d746573742e746172/);
        resp = new Uint8Array([7, 8]);
      } else throw new Error(`unexpected command: ${cmd}`);
      const text = `resp_data:\r\n${hex(resp).replace(/(..)/g, "$1 ")}\r\nmsg_send end\r\n`;
      const blob = frame([0x8e, 0x2a, p.seq & 0xff, p.seq >> 8, 0x00, 0x00, 0x8a, ...new TextEncoder().encode(text)]);
      assert.equal(done(blob), true);
      return blob;
    },
  };
  const done: [number, number][] = [];
  await new DcsSession(link).uploadAndImport("/data/export/exported", "tgroot-test.tar", tar, (d, t) => done.push([d, t]));
  assert.equal(seen.filter((p) => p[0] === 1).length, blocks);
  assert.equal(seen.filter((p) => p[0] === 2).length, blocks + 1);
  assert.equal(seen.filter((p) => p[0] === 3).length, blocks);
  assert.deepEqual(done, Array.from({ length: blocks }, (_, i) => [i + 1, blocks]));
});

test("DcsSession reports shell/import failures and command length limit", async () => {
  const link: DcsLink = {
    async exchange() {
      const text = "msg send error failed count: 1/1\r\n";
      return frame([0x8e, 0x2a, 0, 0, 0x00, 0x00, 0x8a, ...new TextEncoder().encode(text)]);
    },
  };
  await assert.rejects(new DcsSession(link).request(0x50, 0x10, new Uint8Array([2]), 100), /msg_send failed|incomplete/);
  const incomplete: DcsLink = {
    async exchange() {
      const text = "resp_data:\r\n00\r\n";
      return frame([0x8e, 0x2a, 0, 0, 0x00, 0x00, 0x8a, ...new TextEncoder().encode(text)]);
    },
  };
  await assert.rejects(new DcsSession(incomplete).request(0x50, 0x10, new Uint8Array([2]), 100), /incomplete reply/);
  assert.throws(() => dcsShellFrame("x".repeat(1008), 1), /too long/);
});
