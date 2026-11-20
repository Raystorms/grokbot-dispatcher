import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildLaunchPayload, fitRuntimeMode, workspaceStrategyFromFlags } from "../lib/backend/t3/launch.js";
import { resolveRuntimeMode } from "../lib/cli/flag-values.js";

describe("launch payload", () => {
  it("defaults runtime to full access; --runtime narrows it; full access needs no --allow-full-access", () => {
    assert.equal(resolveRuntimeMode({}), "full-access");
    assert.equal(resolveRuntimeMode({ runtime: "full-access" }), "full-access");
    for (const mode of ["auto", "auto-accept-edits", "approval-required"]) assert.equal(resolveRuntimeMode({ runtime: mode }), mode);
    assert.throws(() => resolveRuntimeMode({ runtime: "everything" }), /Invalid --runtime "everything"/);
  });

  it("sends full access to a T3 provider that offers it, unchanged", () => {
    // Antigravity offers approval-required, auto-accept-edits and full-access; Grok approval-required, auto, full-access.
    assert.deepEqual(fitRuntimeMode("full-access", ["approval-required", "auto-accept-edits", "full-access"], "antigravity"), { runtimeMode: "full-access" });
    assert.deepEqual(fitRuntimeMode("full-access", ["approval-required", "auto", "full-access"], "grok"), { runtimeMode: "full-access" });
    // A provider that lists no modes takes every one.
    assert.deepEqual(fitRuntimeMode("full-access", null, "claudeAgent"), { runtimeMode: "full-access" });
  });

  it("falls back to the widest mode a T3 provider offers below the one asked for, and says so", () => {
    const fx = fitRuntimeMode("full-access", ["approval-required", "auto"], "fx");
    assert.equal(fx.runtimeMode, "auto");
    assert.match(fx.warning, /fx does not offer runtime "full-access" .*runs in "auto"/);
    // Never wider than asked: auto on Antigravity is auto-accept-edits, not full-access.
    assert.equal(fitRuntimeMode("auto", ["approval-required", "auto-accept-edits", "full-access"], "antigravity").runtimeMode, "auto-accept-edits");
    assert.equal(fitRuntimeMode("auto-accept-edits", ["approval-required", "full-access"], "kiro").runtimeMode, "approval-required");
  });

  it("builds orchestration v2 shape", () => {
    const payload = buildLaunchPayload({
      projectId: "proj-1",
      title: "Review PR",
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
      runtimeMode: "auto",
      workspaceStrategy: { type: "root" },
      promptText: "I want a PR review of #12.",
    });
    assert.equal(payload.runtimeMode, "auto");
    assert.equal(payload.interactionMode, "default");
    assert.equal(payload.workspaceStrategy.type, "root");
    assert.equal(payload.initialMessage.text, "I want a PR review of #12.");
  });

  it("uses existing_worktree strategy", () => {
    const ws = workspaceStrategyFromFlags(
      { worktree: true },
      { path: "C:\\wt\\repo-wt-grok-1", branch: "feature/x" },
    );
    assert.equal(ws.type, "existing_worktree");
    assert.equal(ws.branch, "feature/x");
  });

  it("includes branch on root strategy for local launch", () => {
    const ws = workspaceStrategyFromFlags({}, null, "feature/x");
    assert.deepEqual(ws, { type: "root", branch: "feature/x" });
    const payload = buildLaunchPayload({
      projectId: "proj-1",
      title: "On branch",
      modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5-5" },
      runtimeMode: "auto",
      workspaceStrategy: ws,
      promptText: "hello",
    });
    assert.equal(payload.workspaceStrategy.type, "root");
    assert.equal(payload.workspaceStrategy.branch, "feature/x");
  });

  it("omits branch on root when not launching on a branch", () => {
    const ws = workspaceStrategyFromFlags({}, null, null);
    assert.deepEqual(ws, { type: "root" });
    assert.equal("branch" in ws, false);
  });
});
