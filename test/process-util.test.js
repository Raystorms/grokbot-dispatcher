import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isPidAlive, killOnProcessExit } from "../lib/process-util.js";
import { beginWait, sentByThread } from "../lib/state/sent-log.js";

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

describe("killOnProcessExit", () => {
  it("removes every handler it added when the remover runs", () => {
    const count = () => ["exit", "SIGTERM", "SIGINT"].map((e) => process.listenerCount(e));
    const before = count();
    const remove = killOnProcessExit(() => {});
    assert.deepEqual(count(), before.map((n) => n + 1));
    remove();
    assert.deepEqual(count(), before);
  });

  it("runs on SIGTERM, then the process still dies of the signal", { skip: process.platform === "win32" && "a kill on Windows runs no handlers" }, async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "gd-exit-")), "ran");
    const mod = JSON.stringify(pathToFileURL(path.resolve("lib", "process-util.js")).href);
    const script = `
      import { writeFileSync } from "node:fs";
      import { killOnProcessExit } from ${mod};
      killOnProcessExit(() => writeFileSync(${JSON.stringify(file)}, "yes"));
      console.log("ready");
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => String(d).includes("ready") && resolve());
      child.on("exit", () => reject(new Error("child exited early")));
    });
    const exited = new Promise((r) => child.on("exit", (code, signal) => r(signal)));
    child.kill("SIGTERM");
    assert.equal(await exited, "SIGTERM");
    assert.ok(existsSync(file));
    assert.equal(readFileSync(file, "utf8"), "yes");
  });
});
