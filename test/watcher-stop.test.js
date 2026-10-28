import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readNotifyState } from "../lib/state/notify-state-store.js";
import { BIN_PATH, readLastWatcher, readPidFile, STOP_WAIT_MS, stopWatcher } from "../lib/watcher/supervisor.js";

const T0 = "2026-10-21T07:00:00.000Z";
const lib = (f) => JSON.stringify(pathToFileURL(path.resolve("lib", f)).href);

/**
 * A stand-in watcher in its own process: it writes its pid record (outdated code from this checkout, so a
 * start replaces it), gathers a state change it hasn't written yet, and, unless `answers` is false, looks
 * for a stop the way the real one does (exitWhenStopped). Resolves once it is ready.
 */
async function standIn(dir, { answers = true, advertises = answers } = {}) {
  const pidFile = path.join(dir, "watch.pid.json");
  const stateFile = path.join(dir, "notify-state.json");
  const script = `
    import { writeFileSync } from "node:fs";
    import { createWatcherCore } from ${lib("watcher/core/index.js")};
    import { exitWhenStopped, flushStateOnExit } from ${lib("watcher/supervisor.js")};
    import { writeNotifyState } from ${lib("state/notify-state-store.js")};
    const pidFile = ${JSON.stringify(pidFile)};
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), codeStamp: 1, binPath: ${JSON.stringify(BIN_PATH)}, ...(${advertises} ? { stopCheckMs: 250 } : {}) }));
    const state = { createdAt: "${T0}", threads: {} };
    const core = createWatcherCore({
      state, baseline: true, persistCoalesceMs: 60_000,
      persist: () => writeNotifyState(state, { stateFile: ${JSON.stringify(stateFile)} }),
      readTracked: () => [], readConfig: () => ({ bots: {} }), post: async () => ({ ok: true }), log: () => {},
    });
    flushStateOnExit(core);
    if (${answers}) exitWhenStopped({ pidFile });
    core.applyHttpSnapshot({ threads: [] });
    await core.evaluate();
    console.log("ready");
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => String(d).includes("ready") && resolve());
    exited.then(() => reject(new Error("stand-in exited early")));
  });
  return { child, exited, pidFile, stateFile, lastFile: path.join(dir, "watch.last.json") };
}

/**
 * Runs `body` (which ends with `return <value>`) with the supervisor in another process, as `watch --stop` or
 * a thread command would: a stand-in that is this process's child stays a zombie until this event loop reaps
 * it, so a stopper here would see it alive. Its watcher folder (the spawn lock) is `dir`. Resolves with what
 * it returned and how long that took.
 */
function inStopper(dir, body) {
  const script = `
    import * as supervisor from ${lib("watcher/supervisor.js")};
    import { readNotifyState } from ${lib("state/notify-state-store.js")};
    const started = Date.now();
    const result = (() => { ${body} })();
    console.log(JSON.stringify({ result, ms: Date.now() - started }));
  `;
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GROKBOT_DISPATCHER_WATCH_DIR: dir };
    execFile(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000, env }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`));
      else resolve(JSON.parse(stdout));
    });
  });
}

describe("stopping the watcher", () => {
  it("watch --stop asks it to exit, and it writes its pending state on the way out (every OS)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-stop-"));
    const w = await standIn(dir);
    try {
      assert.ok(!existsSync(w.stateFile), "still gathered when the stop comes");
      const { result, ms } = await inStopper(dir, `return supervisor.stopWatcher(${JSON.stringify({ pidFile: w.pidFile, lastFile: w.lastFile })});`);
      assert.deepEqual(result, { stopped: true, pid: w.child.pid, wasRunning: true });
      assert.ok(ms < STOP_WAIT_MS, `it exited by itself, before the kill fallback (${ms} ms)`);
      assert.deepEqual(await w.exited, { code: 0, signal: null }, "a normal exit, not a kill");
      assert.equal(readNotifyState({ stateFile: w.stateFile }).state.createdAt, T0, "the pending write was flushed");
      assert.equal(readPidFile({ pidFile: w.pidFile }), null);
      assert.equal(readLastWatcher({ lastFile: w.lastFile }).pid, w.child.pid);
    } finally {
      w.child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a start that replaces an outdated watcher lets it write its pending state before the new one starts", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-replace-"));
    const w = await standIn(dir);
    try {
      const { result, ms } = await inStopper(dir, `
        let flushedBeforeSpawn = null;
        const r = supervisor.ensureWatcherRunning({
          force: true,
          pidFile: ${JSON.stringify(w.pidFile)},
          lastFile: ${JSON.stringify(w.lastFile)},
          tryTakeSpawnLock: () => true,
          spawn: () => {
            flushedBeforeSpawn = readNotifyState({ stateFile: ${JSON.stringify(w.stateFile)} }).state.createdAt === "${T0}";
            return { pid: 1, unref() {} };
          },
        });
        return { ...r, flushedBeforeSpawn };
      `);
      assert.equal(result.started, true);
      assert.equal(result.reason, "outdated");
      assert.equal(result.flushedBeforeSpawn, true, "the old watcher's state was on disk before the new one was spawned");
      assert.ok(ms < STOP_WAIT_MS, `it exited by itself (${ms} ms)`);
      assert.deepEqual(await w.exited, { code: 0, signal: null });
    } finally {
      w.child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills a watcher whose record doesn't say it answers a stop at once, without waiting", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-old-"));
    const w = await standIn(dir, { answers: false, advertises: false });
    try {
      const { result, ms } = await inStopper(dir, `return supervisor.stopWatcher(${JSON.stringify({ pidFile: w.pidFile, lastFile: w.lastFile })});`);
      assert.deepEqual(result, { stopped: true, pid: w.child.pid, wasRunning: true });
      assert.ok(ms < STOP_WAIT_MS, `no wait for a watcher that never looks (${ms} ms)`);
      await w.exited;
    } finally {
      w.child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("kills a watcher that doesn't answer the stop in time", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-kill-"));
    const w = await standIn(dir, { answers: false, advertises: true });
    try {
      const { result, ms } = await inStopper(dir, `return supervisor.stopWatcher(${JSON.stringify({ pidFile: w.pidFile, lastFile: w.lastFile, stopWaitMs: 300 })});`);
      assert.deepEqual(result, { stopped: true, pid: w.child.pid, wasRunning: true });
      assert.ok(ms >= 300, "waited for it first");
      const end = await w.exited;
      if (process.platform !== "win32") assert.equal(end.signal, "SIGTERM");
      assert.equal(readPidFile({ pidFile: w.pidFile }), null);
    } finally {
      w.child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("holds the spawn lock while the watcher goes, and removes a pid record it writes again meanwhile", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-lock-"));
    try {
      const pidFile = path.join(dir, "watch.pid.json");
      const record = { pid: 4242, heartbeatAt: new Date().toISOString(), stopCheckMs: 250 };
      writeFileSync(pidFile, JSON.stringify(record));
      const events = [];
      let looks = 0;
      const r = stopWatcher({
        pidFile,
        lastFile: path.join(dir, "watch.last.json"),
        tryTakeSpawnLock: () => events.push("lock") > 0,
        releaseSpawnLock: () => events.push("release"),
        kill: (pid, sig) => {
          assert.equal(pid, 4242);
          looks++;
          events.push(existsSync(pidFile) ? "record" : "no-record");
          // Its status write lands just after the stopper removed the file: the record is back once.
          if (looks === 2) writeFileSync(pidFile, JSON.stringify(record));
          if (sig === 0 && looks < 4) return true;
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        },
      });
      assert.deepEqual(r, { stopped: true, pid: 4242, wasRunning: true });
      // The first look is the liveness check; the lock is taken before the pid file goes.
      assert.deepEqual(events.slice(0, 2), ["record", "lock"]);
      assert.equal(events.at(-1), "release");
      assert.ok(looks >= 4, "it looked again after the record came back");
      assert.deepEqual(events.slice(2, -1).filter((e) => e === "record"), [], "never left in place while it is going");
      assert.equal(readPidFile({ pidFile }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a successor's record alone when a start already under way holds the lock", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-race-"));
    try {
      const pidFile = path.join(dir, "watch.pid.json");
      writeFileSync(pidFile, JSON.stringify({ pid: 4242, heartbeatAt: new Date().toISOString(), stopCheckMs: 250 }));
      const successor = { pid: 4343, heartbeatAt: new Date().toISOString(), stopCheckMs: 250 };
      let looks = 0;
      const r = stopWatcher({
        pidFile,
        lastFile: path.join(dir, "watch.last.json"),
        // The replacing start won the lock and its watcher has written its record already.
        tryTakeSpawnLock: () => {
          writeFileSync(pidFile, JSON.stringify(successor));
          return false;
        },
        releaseSpawnLock: () => assert.fail("not the stop's lock to release"),
        kill: (pid, sig) => {
          if (sig === 0 && pid === 4242 && ++looks < 3) return true;
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        },
      });
      assert.equal(r.stopped, true);
      assert.deepEqual(readPidFile({ pidFile }), successor);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
