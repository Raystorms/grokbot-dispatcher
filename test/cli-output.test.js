import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { KNOWN_ERROR_CODES } from "../lib/cli/output.js";
import { watchReport } from "../lib/watcher/supervisor.js";
import { cliEnv, runCliSync } from "./cli-env.js";

/** Run `watch <args>` against an isolated, empty watcher dir (no watcher is running there, none is started). */
function watch(...args) {
  const home = mkdtempSync(path.join(tmpdir(), "gd-out-"));
  const env = cliEnv(home, { GROKBOT_DISPATCHER_WATCH_DIR: path.join(home, "w") });
  const r = runCliSync(["watch", ...args], { env, timeoutMs: 0 });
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

  it("a start report is the status plus `ensure`, with nothing spawned", () => {
    const pidFile = path.join(mkdtempSync(path.join(tmpdir(), "gd-out-")), "watch.pid.json");
    const ensure = { started: true, pid: 4242, reason: "no-pid-file", dryRun: false };
    const out = watchReport({ ensure }, { pidFile });
    assert.equal(out.ok, true);
    assert.equal(out.running, false);
    assert.ok("pid" in out);
    assert.deepEqual(out.ensure, ensure);
    assert.equal("stopped" in out, false);
  });
});

describe("failure codes", () => {
  it("KNOWN_ERROR_CODES lists the codes callers may branch on", () => {
    assert.deepEqual([...KNOWN_ERROR_CODES].sort(), [
      "already-answered",
      "args-cut-by-cmd",
      "auth-renew-failed",
      "auth-required",
      "awaiting-input",
      "bad-base",
      "bad-hook-event",
      "bot-id-invalid",
      "bot-migrate-conflict",
      "bot-name-invalid",
      "bot-name-missing",
      "codex-not-installed",
      "codex-rejected",
      "codex-timeout",
      "codex-unreachable",
      "codex-unsupported-platform",
      "command-key-reused",
      "command-key-running",
      "command-key-unfinished",
      "compute-command-failed",
      "compute-disk-low",
      "compute-memory-stopped",
      "compute-not-started",
      "compute-unknown-kind",
      "compute-wait-timeout",
      "context-cold-large",
      "dry-run-ancestry-unverified",
      "gate-failed",
      "harness-action-unknown",
      "harness-from-worktree",
      "harness-home-unknown",
      "harness-settings-unreadable",
      "head-moved",
      "hook-inbox-full",
      "invalid-branch",
      "launch-invalid",
      "login-start-failed",
      "login-start-unsupported",
      "merge-already-pending",
      "merge-failed",
      "merge-in-thread",
      "merge-method-not-allowed",
      "no-eligible-candidate",
      "no-reset-time",
      "no-verify-policy",
      "not-installed",
      "not-limited",
      "pause-at-ambiguous",
      "pr-not-found",
      "pr-not-open",
      "prompt-empty",
      "prompt-not-utf8",
      "provider-session-gone",
      "session-archived",
      "session-busy",
      "session-in-use",
      "session-taken-over",
      "sync-branch-missing",
      "sync-detached",
      "sync-dirty",
      "sync-diverged",
      "sync-held",
      "thread-archived",
      "thread-gone",
      "thread-owned",
      "unknown-backend",
      "unsupported-capability",
      "upstream-unreachable",
      "verify-failed",
      "verify-no-base",
      "verify-no-commit",
      "verify-policy-invalid",
      "watcher-starting",
      "workspace-not-trusted",
      "worktree-branch-busy",
      "worktree-branch-checked-out",
      "worktree-branch-gone",
      "worktree-branch-mismatch",
      "worktree-dirty",
      "worktree-held",
      "worktree-missing",
      "worktree-not-fast-forward",
      "worktree-not-on-pr",
    ]);
  });
});
