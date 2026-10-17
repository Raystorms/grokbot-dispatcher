import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isThreadTurnRunning,
  lastAssistantMessage,
  summarizeThreadTurn,
  trimAssistantText,
} from "../lib/thread-wait.js";

describe("thread wait helpers", () => {
  it("detects running thread from status", () => {
    assert.equal(isThreadTurnRunning({ status: "running" }), true);
    assert.equal(isThreadTurnRunning({ status: "idle" }), false);
    assert.equal(isThreadTurnRunning({ activeRunId: "run-1", status: "idle" }), true);
  });

  it("trims assistant text", () => {
    const long = "a".repeat(500);
    assert.equal(trimAssistantText(long, 100).length, 100);
    assert.equal(trimAssistantText("  hello\nworld  "), "hello world");
  });

  it("picks last assistant message", () => {
    const text = lastAssistantMessage({
      messages: [
        { role: "user", text: "hi" },
        { role: "assistant", text: "done" },
      ],
    });
    assert.equal(text, "done");
  });

  it("summarizes turn with pending approval", () => {
    const summary = summarizeThreadTurn({
      projection: {
        thread: {
          status: "waiting",
          activeRunId: "run-1",
          pendingRuntimeRequest: { id: "req-1", kind: "approval" },
        },
        messages: [{ role: "assistant", text: "Please approve" }],
      },
    });
    assert.equal(summary.running, true);
    assert.equal(summary.lastAssistantMessage, "Please approve");
    assert.deepEqual(summary.pendingApproval, { id: "req-1", kind: "approval" });
  });
});
