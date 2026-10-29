import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isPidAlive, killOnProcessExit, killProcessTree } from "../lib/process-util.js";
import { beginWait, sentByThread } from "../lib/state/sent-log.js";
import { T3_CLI_ENV, runT3Cli } from "../lib/backend/t3/cli-launch.js";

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

describe("killProcessTree", () => {
  it("POSIX: asks the child's whole process group to stop, then kills it after the grace period", async () => {
    const sent = [];
    killProcessTree({ pid: 4242, kill: () => sent.push("child") }, { platform: "linux", kill: (pid, sig) => sent.push([pid, sig]), graceMs: 1 });
    assert.deepEqual(sent, [[-4242, "SIGTERM"]]);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent, [[-4242, "SIGTERM"], [-4242, "SIGKILL"]]);
  });

  it("POSIX: no SIGKILL once the child closed and nothing of its group is left", async () => {
    const sent = [];
    const gone = (pid, sig) => {
      sent.push(sig);
      if (sig === 0) throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    };
    const closed = killProcessTree({ pid: 4242 }, { platform: "darwin", kill: gone, graceMs: 1 });
    closed();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent, ["SIGTERM", 0]);
  });

  it("POSIX: the SIGKILL still comes when the child closed but something of its group is left", async () => {
    const sent = [];
    const closed = killProcessTree({ pid: 4242 }, { platform: "darwin", kill: (pid, sig) => sent.push(sig), graceMs: 1 });
    closed();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(sent, ["SIGTERM", 0, "SIGKILL"]);
  });

  it("Windows: kills the tree with taskkill /T /F (by full path), not just the direct child", () => {
    const spawned = [];
    let plain = 0;
    killProcessTree(
      { pid: 4242, kill: () => plain++ },
      { platform: "win32", spawn: (cmd, args) => (spawned.push([cmd, ...args]), { on: () => {} }) },
    );
    assert.deepEqual(spawned.map(([cmd, ...args]) => [path.win32.basename(cmd), ...args]), [["taskkill.exe", "/pid", "4242", "/T", "/F"]]);
    assert.match(spawned[0][0], /System32[\\/]taskkill\.exe$/);
    assert.equal(plain, 0);
  });

  it("falls back to the child's own kill when there is no pid, taskkill can't start or the group is gone", () => {
    let plain = 0;
    const child = (pid) => ({ pid, kill: () => plain++ });
    killProcessTree(child(undefined), { platform: "linux" });
    killProcessTree(child(4242), { platform: "win32", spawn: () => { throw new Error("ENOENT"); } });
    killProcessTree(child(4242), { platform: "linux", kill: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); } });
    assert.equal(plain, 3);
  });

  it("a T3 CLI run that times out takes its grandchild with it, even one that ignores SIGTERM and has its own output (real processes)", { skip: process.platform === "win32" && "POSIX process groups" }, async () => {
    // The CLI (like npx) starts a grandchild (like t3) with its own output that ignores SIGTERM, and prints
    // its pid once the grandchild is ready. The CLI dies of the SIGTERM; the grandchild must not outlive it.
    const dir = mkdtempSync(path.join(tmpdir(), "gd-tree-"));
    const grandchild = `process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000);`;
    const cli = path.join(dir, "fake-t3.cjs");
    writeFileSync(
      cli,
      `const { spawn } = require("node:child_process");
       const g = spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: ["ignore", "pipe", "ignore"] });
       g.stdout.once("data", () => console.log(g.pid));
       setInterval(() => {}, 1000);`,
    );
    const r = await runT3Cli(["auth", "session", "issue"], { env: { [T3_CLI_ENV]: cli }, timeoutMs: 2_000, killGraceMs: 300 });
    assert.match(r.error?.message ?? "", /timed out/);
    const grandPid = Number(r.stdout.trim());
    assert.ok(Number.isInteger(grandPid) && grandPid > 0, `the fake CLI reported its grandchild (${JSON.stringify(r.stdout)})`);
    const deadline = Date.now() + 5_000;
    while (isPidAlive(grandPid) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
    assert.equal(isPidAlive(grandPid), false, "the grandchild was killed with the group");
  });
});
