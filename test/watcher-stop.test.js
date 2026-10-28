import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readNotifyState } from "../lib/state/notify-state-store.js";
import { BIN_PATH, readLastWatcher, readPidFile, STOP_WAIT_MS } from "../lib/watcher/supervisor.js";

const T0 = "2026-10-21T07:00:00.000Z";
const lib = (f) => JSON.stringify(pathToFileURL(path.resolve("lib", f)).href);

/**
 * A stand-in watcher in its own process: it writes its pid record (outdated code from this checkout, so a
 * start replaces it), gathers a state change it hasn't written yet, and, unless `answers` is false, looks
 * for a stop the way the real one does (exitWhenStopped). Resolves once it is ready.
 */
async function standIn(dir, { answers = true } = {}) {
  const pidFile = path.join(dir, "watch.pid.json");
  const stateFile = path.join(dir, "notify-state.json");
  const script = `
    import { writeFileSync } from "node:fs";
    import { createWatcherCore } from ${lib("watcher/core/index.js")};
    import { exitWhenStopped, flushStateOnExit } from ${lib("watcher/supervisor.js")};
    import { writeNotifyState } from ${lib("state/notify-state-store.js")};
    const pidFile = ${JSON.stringify(pidFile)};
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString(), codeStamp: 1, binPath: ${JSON.stringify(BIN_PATH)} }));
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
 * it, so a stopper here would see it alive. Resolves with what it returned and how long that took.
 */
function inStopper(body) {
  const script = `
    import * as supervisor from ${lib("watcher/supervisor.js")};
    import { readNotifyState } from ${lib("state/notify-state-store.js")};
    const started = Date.now();
    const result = (() => { ${body} })();
    console.log(JSON.stringify({ result, ms: Date.now() - started }));
  `;
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 }, (error, stdout, stderr) => {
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
      const { result, ms } = await inStopper(`return supervisor.stopWatcher(${JSON.stringify({ pidFile: w.pidFile, lastFile: w.lastFile })});`);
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
      const { result, ms } = await inStopper(`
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

  it("kills a watcher that doesn't answer the stop in time", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-kill-"));
    const w = await standIn(dir, { answers: false });
    try {
      const { result, ms } = await inStopper(`return supervisor.stopWatcher(${JSON.stringify({ pidFile: w.pidFile, lastFile: w.lastFile, stopWaitMs: 300 })});`);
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
});
