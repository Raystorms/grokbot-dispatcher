import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isPidAlive } from "../lib/process-util.js";
import { beginWait, sentByThread } from "../lib/sent-log.js";

function deadPid() {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

describe("isPidAlive", () => {
  it("is true for the running process and false for one that has exited", () => {
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(deadPid()), false);
  });

  it("is false for anything that is not a positive integer pid", () => {
    for (const pid of [0, -1, 1.5, NaN, undefined, null, "123"]) assert.equal(isPidAlive(pid), false, String(pid));
  });

  it("treats a process it may not signal (EPERM) as alive and any other failure as gone", () => {
    const failing = (code) => ({ kill: () => { throw Object.assign(new Error(code), { code }); } });
    assert.equal(isPidAlive(4242, failing("EPERM")), true);
    assert.equal(isPidAlive(4242, failing("ESRCH")), false);
    assert.equal(isPidAlive(4242, { kill: () => true }), true);
  });

  it("is what a sent-log wait is judged by when no probe is injected", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-pid-"));
    const until = Date.now() + 60_000;
    beginWait("CoreBot", "t1", until, { sentLogFile: path.join(dir, "CoreBot.sent.json"), pid: process.pid });
    beginWait("GuideBot", "t1", until, { sentLogFile: path.join(dir, "GuideBot.sent.json"), pid: deadPid() });
    assert.deepEqual([...sentByThread("t1", { sentLogsDir: dir }).waiting], ["corebot"]);
  });
});
