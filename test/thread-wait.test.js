import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deriveThreadState, isProjectionTurnRunning, lastAssistantMessage, summarizeThreadTurn, trimAssistantText, waitForThreadSettled } from "../lib/backend/t3/thread-wait.js";
import { parseTimeoutSec } from "../lib/timeouts.js";

describe("thread wait helpers", () => {
  it("validates timeout", () => {
    assert.equal(parseTimeoutSec(undefined), 600);
    assert.equal(parseTimeoutSec("120"), 120);
    assert.throws(() => parseTimeoutSec("nope"), /Invalid --timeout/);
  });

  it("detects running turn from projection runs", () => {
    const projection = {
      runs: [{ id: "run-1", status: "running", providerThreadId: "pt-1" }],
      runtimeRequests: [],
      messages: [],
    };
    assert.equal(isProjectionTurnRunning(projection), true);
    assert.equal(deriveThreadState(projection), "running");
    projection.runs[0].status = "completed";
    assert.equal(isProjectionTurnRunning(projection), false);
    assert.equal(deriveThreadState(projection), "idle");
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

  it("summarizes turn with pending runtime request", () => {
    const summary = summarizeThreadTurn({
      projection: {
        runs: [{ id: "run-1", status: "waiting", providerThreadId: "pt-1" }],
        runtimeRequests: [{ id: "req-1", kind: "permission", status: "pending" }],
        messages: [{ role: "assistant", text: "Please approve" }],
      },
    });
    assert.equal(summary.running, true);
    assert.equal(summary.lastAssistantMessage, "Please approve");
    assert.deepEqual(summary.pendingApproval, { id: "req-1", kind: "permission", type: "approval" });
  });

  it("closes Windows poll sockets without changing the other platforms' requests", async () => {
    for (const platform of ["win32", "darwin"]) {
      const connections = [];
      await waitForThreadSettled("tok", "th_1", {
        platform, pollMs: 1, serverRuntime: { baseUrl: "http://t3.test" },
        fetch: async (_, { headers }) => {
          connections.push(new Headers(headers).get("connection"));
          return Response.json({ runs: [{ status: connections.length === 1 ? "running" : "completed" }] });
        },
      });
      assert.deepEqual(connections, platform === "win32" ? ["close", "close"] : [null, null]);
    }
  });

  it("--wait returns when the running turn is waiting on a question", async () => {
    let calls = 0;
    const summary = await waitForThreadSettled("tok", "t1", {
      timeoutSec: 5,
      pollMs: 1,
      getThreadSnapshot: async () => {
        calls++;
        return {
          projection: {
            runs: [{ id: "run-1", status: "running" }],
            runtimeRequests: calls < 2 ? [] : [{ id: "q", kind: "user_input", status: "pending" }],
            messages: [],
          },
        };
      },
    });
    assert.equal(calls, 2);
    assert.equal(summary.running, true);
    assert.deepEqual(summary.pendingApproval, { id: "q", kind: "user_input", type: "question" });
  });
});
