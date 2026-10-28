// The macOS tray helper (lib/tray/tray-mac.jxa) against real processes. A status item may not
// render on a CI runner, so these stay to the self-test and the exit once the watcher is gone; the
// menu itself is checked by hand (see the PR).
import { describe, it } from "node:test";
import { guardChildProcesses } from "./helpers/child-guard.js";
guardChildProcesses();
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER = path.join(HERE, "..", "lib", "tray", "tray-mac.jxa");
const TRAY_INDEX = path.join(HERE, "..", "lib", "tray", "index.js");
const EXIT_WITHIN_MS = 5000;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Kills a pid not yet seen gone; a ChildProcess is killed through Node, which skips one already reaped. */
const killQuietly = (target) => {
  try {
    if (typeof target === "number") process.kill(target, "SIGKILL");
    else target?.kill("SIGKILL");
  } catch {
    /* already gone */
  }
};
const exited = (child) =>
  child.exitCode != null || child.signalCode != null ? Promise.resolve() : new Promise((r) => child.once("exit", r));

/** Resolves with the first stdout line of `child` that matches `re`; rejects after 20 s. */
function lineFrom(child, re) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`no ${re} line; got: ${buf}`)), 20_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      const hit = buf.split("\n").find((l) => re.test(l));
      if (hit) {
        clearTimeout(timer);
        resolve(hit);
      }
    });
  });
}

/** Polls until `pid` is gone; returns the ms it took, or rejects after EXIT_WITHIN_MS. */
async function goneWithin(pid) {
  const start = Date.now();
  while (alive(pid)) {
    if (Date.now() - start > EXIT_WITHIN_MS) throw new Error(`helper ${pid} still running after ${EXIT_WITHIN_MS} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
  return Date.now() - start;
}

const writePidFile = (dir, pid) => writeFileSync(path.join(dir, "watch.pid.json"), `${JSON.stringify({ pid, trackedThreads: 2, lastError: null })}\n`);

// Opening the menu can't be scripted on a runner, so this guards the fix by source: a timer in the
// default mode only stops while the menu is open, and a watcher killed then left the icon behind.
it("runs its liveness timer in the common run-loop modes (so it ticks while the menu is open)", () => {
  const src = readFileSync(HELPER, "utf8");
  assert.match(src, /addTimerForMode\(timer, \$\.NSRunLoopCommonModes\)/);
  assert.doesNotMatch(src, /scheduledTimerWithTimeInterval/);
});

describe("macOS tray helper", { skip: process.platform !== "darwin" && "macOS only" }, () => {
  it("--self-test prints ready and exits 0", () => {
    const r = spawnSync("osascript", ["-l", "JavaScript", HELPER, "--self-test"], { encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "ready\n");
  });

  it("exits by itself within 5 s once the watcher pid it was given is killed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tray-mac-"));
    const watcher = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    let helper;
    try {
      writePidFile(dir, watcher.pid);
      helper = spawn("osascript", ["-l", "JavaScript", HELPER, dir, String(watcher.pid), "0.0.0"], { stdio: ["ignore", "pipe", "pipe"] });
      assert.equal(await lineFrom(helper, /\S/), "ready");
      assert.ok(alive(helper.pid));
      watcher.kill("SIGKILL");
      await exited(watcher);
      await goneWithin(helper.pid);
      await exited(helper);
      assert.equal(helper.exitCode, 0);
    } finally {
      killQuietly(helper);
      killQuietly(watcher);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits within 5 s once a watcher that started it through the supervisor is killed", async () => {
    // A stand-in watcher: the real supervisor starts the real helper as its child, and nothing
    // kills the helper when this process dies (as with a watcher killed on Windows).
    const dir = mkdtempSync(path.join(tmpdir(), "tray-mac-"));
    const script = `
      import { startTray } from ${JSON.stringify(new URL(`file://${TRAY_INDEX}`).href)};
      import { writeFileSync } from "node:fs";
      import path from "node:path";
      const dir = ${JSON.stringify(dir)};
      writeFileSync(path.join(dir, "watch.pid.json"), JSON.stringify({ pid: process.pid, trackedThreads: 0 }));
      startTray({
        platform: "darwin",
        env: {},
        dataDir: dir,
        version: "0.0.0",
        log: (event, fields = {}) => process.stdout.write(JSON.stringify({ event, ...fields }) + "\\n"),
        onProcessExit: () => () => {},
      });
    `;
    const watcher = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let trayPid;
    try {
      const ready = JSON.parse(await lineFrom(watcher, /"tray-ready"|"tray-exit"/));
      assert.equal(ready.event, "tray-ready", JSON.stringify(ready));
      trayPid = ready.trayPid;
      assert.ok(Number.isInteger(trayPid) && alive(trayPid));
      watcher.kill("SIGKILL");
      await exited(watcher);
      await goneWithin(trayPid);
      trayPid = null;
    } finally {
      killQuietly(trayPid);
      killQuietly(watcher);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
