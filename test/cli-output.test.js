import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_ERROR_CODES } from "../lib/output.js";
import { cliEnv } from "./cli-env.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "grokbot-dispatcher.mjs");

/** Run `watch <args>` against an isolated, empty watcher dir (no watcher is running there, none is started). */
function watch(...args) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-out-"));
  const env = cliEnv(home, { GROKBOT_DISPATCHER_WATCH_DIR: path.join(home, "w") });
  const r = spawnSync(process.execPath, [BIN, "watch", ...args], { encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

describe("watch output shape", () => {
  it("status and stop print the same status object; stop adds `stopped`", () => {
    const status = watch("--status");
    const stop = watch("--stop");
    for (const out of [status, stop]) {
      assert.equal(out.ok, true);
      assert.equal(out.running, false);
      assert.equal(out.pid, null);
    }
    assert.deepEqual(Object.keys(stop).filter((k) => k !== "stopped").sort(), Object.keys(status).sort());
    assert.deepEqual(stop.stopped, { stopped: false, pid: null, wasRunning: false });
    assert.equal("stopped" in status, false);
    assert.equal("ensure" in status, false);
  });

  it("a start prints the status plus `ensure`", () => {
    // NO_WATCH only stops lazy starts; the explicit `watch` would spawn one, so stop it again straight after.
    const home = mkdtempSync(path.join(tmpdir(), "gd-out-"));
    const env = cliEnv(home, { GROKBOT_DISPATCHER_WATCH_DIR: path.join(home, "w") });
    const run = (...a) => JSON.parse(spawnSync(process.execPath, [BIN, "watch", "--dry-run", ...a], { encoding: "utf8", env }).stdout);
    try {
      const out = run();
      assert.equal(out.ok, true);
      assert.equal(typeof out.running, "boolean");
      assert.ok("pid" in out);
      assert.equal(typeof out.ensure.started, "boolean");
      assert.equal("stopped" in out, false);
    } finally {
      run("--stop");
    }
  });
});

describe("failure codes", () => {
  it("KNOWN_ERROR_CODES lists the codes callers may branch on", () => {
    assert.deepEqual([...KNOWN_ERROR_CODES].sort(), [
      "already-answered",
      "auth-required",
      "no-reset-time",
      "not-limited",
      "unknown-backend",
      "unsupported-capability",
    ]);
  });
});
