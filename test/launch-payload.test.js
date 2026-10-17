import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildLaunchPayload,
  resolveRuntimeMode,
  workspaceStrategyFromFlags,
} from "../lib/launch.js";

describe("launch payload", () => {
  it("defaults runtime to auto in resolver", () => {
    assert.equal(resolveRuntimeMode({}, {}), "auto");
  });

  it("refuses full-access without flag", () => {
    assert.throws(() => resolveRuntimeMode({ runtime: "full-access" }, {}), /allow-full-access/);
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
});
