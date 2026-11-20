// `settle` on T3 past an approval whose provider session died while it waited (lib/backend/t3/settle-orphaned.js):
// T3 refuses the settle while the request is pending and refuses every answer to it ("Provider session … was not
// found"), so the settle interrupts the request's run (T3 then ends it itself and cancels the request) and settles; when
// T3 won't, the error says the session is gone and to archive the thread (code `provider-session-gone`).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { blockingRequests, orphanedRequests, settleThread } from "../lib/backend/t3/settle-orphaned.js";
import { respondToApproval } from "../lib/backend/t3/thread-manage.js";
import { KNOWN_ERROR_CODES } from "../lib/cli/output.js";

/** T3's own failure exits, as its server sends them (the shape rpcFailureError reads). */
const failure = (message) => ({ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "OrchestratorDispatchError", message } }] });
const SETTLE_BLOCKED = (id) => `Thread ${id} is waiting on an approval or question. Answer it before settling.`;

/**
 * T3 over a fake WebSocket: projection reads answer from `projections` (the last repeats); `answer(cmd, log)` returns a
 * failure message for a dispatch it refuses, else the dispatch succeeds.
 */
function fakeT3({ projections, answer = () => null }) {
  const log = { dispatched: [] };
  const queue = [...projections];
  class FakeWs {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let exit = { _tag: "Success", value: undefined };
      if (msg.tag === "orchestration.getThreadProjection") exit.value = queue.length > 1 ? queue.shift() : queue[0];
      else if (msg.tag === "orchestration.dispatchCommand") {
        log.dispatched.push(msg.payload);
        const refused = answer(msg.payload, log);
        exit = refused ? failure(refused) : { _tag: "Success", value: { sequence: 9 } };
      } else throw new Error(`unexpected rpc ${msg.tag}`);
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: msg.id, exit }) }), 0);
    }
    close() {}
  }
  const deps = { WebSocket: FakeWs, serverRuntime: { baseUrl: "http://127.0.0.1:3773" }, fetch: async () => ({ ok: true, json: async () => ({ ticket: "t" }) }) };
  return { log, deps };
}

/** A thread whose run r2 waits on approval rq_1, asked by provider session ps_dead; `sessions` are the ones T3 still lists. */
const stuck = (sessions = [{ id: "ps_new", status: "ready" }]) => ({
  runs: [{ id: "r1", status: "completed" }, { id: "r2", status: "waiting" }],
  nodes: [{ id: "n2", runId: "r2" }],
  providerSessions: sessions,
  runtimeRequests: [
    { id: "rq_0", nodeId: "n1", kind: "command", status: "resolved", responseCapability: { type: "live", providerSessionId: "ps_dead" } },
    { id: "rq_1", nodeId: "n2", kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "ps_dead" } },
  ],
});

describe("which pending requests are orphaned", () => {
  it("a live request whose provider session T3 no longer lists, or one T3 marked not resumable; a live one with its session is not", () => {
    const projection = {
      providerSessions: [{ id: "ps_live" }],
      runtimeRequests: [
        { id: "a", kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "ps_dead" } },
        { id: "b", kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "ps_live" } },
        { id: "c", kind: "file_change", status: "pending", responseCapability: { type: "not_resumable", reason: "gone" } },
        { id: "d", kind: "user_input", status: "pending", responseCapability: { type: "message" } },
        { id: "e", kind: "command", status: "cancelled", responseCapability: { type: "live", providerSessionId: "ps_dead" } },
      ],
    };
    assert.deepEqual(orphanedRequests(projection).map((r) => r.id), ["a", "c"]);
    // A question answered by a plain message doesn't stop a settle (T3's rule).
    assert.deepEqual(blockingRequests(projection).map((r) => r.id), ["a", "b", "c"]);
  });
});

describe("settle on T3", () => {
  it("settles straight away when T3 takes it, reading nothing", async () => {
    const { log, deps } = fakeT3({ projections: [stuck()] });
    const out = await settleThread("tok", "th_1", deps);
    assert.deepEqual(log.dispatched.map((c) => c.type), ["thread.settle"]);
    assert.equal(out.clearedRequests, undefined);
  });

  it("an approval whose provider session is gone: its run is interrupted, then the thread settles", async () => {
    let interrupted = false;
    const { log, deps } = fakeT3({
      projections: [stuck()],
      answer: (cmd) => {
        if (cmd.type === "run.interrupt") interrupted = true;
        return cmd.type === "thread.settle" && !interrupted ? SETTLE_BLOCKED(cmd.threadId) : null;
      },
    });
    const out = await settleThread("tok", "th_1", deps);
    assert.deepEqual(log.dispatched.map((c) => [c.type, c.runId ?? null]), [
      ["thread.settle", null],
      ["run.interrupt", "r2"],
      ["thread.settle", null],
    ]);
    assert.deepEqual(out.clearedRequests, ["rq_1"]);
    assert.deepEqual(out.interruptedRuns, ["r2"]);
    // Nothing tried to answer the dead approval.
    assert.equal(log.dispatched.some((c) => c.type === "runtime-request.respond"), false);
  });

  it("an approval whose session is still there is left for the bot to answer: the settle fails as T3 said, nothing interrupted", async () => {
    const { log, deps } = fakeT3({ projections: [stuck([{ id: "ps_dead", status: "waiting" }])], answer: (cmd) => (cmd.type === "thread.settle" ? SETTLE_BLOCKED(cmd.threadId) : null) });
    await assert.rejects(settleThread("tok", "th_1", deps), (e) => /waiting on an approval or question/.test(e.message) && e.code === undefined);
    assert.deepEqual(log.dispatched.map((c) => c.type), ["thread.settle"]);
  });

  it("T3 refusing the interrupt: provider-session-gone, pointing at archive", async () => {
    const { log, deps } = fakeT3({
      projections: [stuck()],
      answer: (cmd) => (cmd.type === "thread.settle" ? SETTLE_BLOCKED(cmd.threadId) : cmd.type === "run.interrupt" ? `Run ${cmd.runId} is not interruptible.` : null),
    });
    await assert.rejects(settleThread("tok", "th_1", deps), (e) => {
      assert.equal(e.code, "provider-session-gone");
      assert.match(e.message, /waiting on a request \(rq_1\) whose provider session is gone/);
      assert.match(e.message, /not interruptible/);
      assert.match(e.message, /archive --bot <id> --thread th_1/);
      assert.deepEqual(e.requestIds, ["rq_1"]);
      return true;
    });
    assert.deepEqual(log.dispatched.map((c) => c.type), ["thread.settle", "run.interrupt"]);
    assert.ok(KNOWN_ERROR_CODES.has("provider-session-gone"), "the code reaches the CLI output");
  });

  it("an orphan whose run can't be told interrupts nothing (never the healthy run going now): provider-session-gone (Codex review)", async () => {
    const projection = { ...stuck(), runs: [{ id: "r2", status: "failed" }, { id: "r3", status: "running" }], nodes: [] };
    const { log, deps } = fakeT3({ projections: [projection], answer: (cmd) => (cmd.type === "thread.settle" ? SETTLE_BLOCKED(cmd.threadId) : null) });
    await assert.rejects(settleThread("tok", "th_1", deps), (e) => e.code === "provider-session-gone" && /its run can't be told/.test(e.message));
    assert.deepEqual(log.dispatched.map((c) => c.type), ["thread.settle"], "no run.interrupt");
  });

  it("still refused after the interrupt: provider-session-gone", async () => {
    const { deps } = fakeT3({ projections: [stuck()], answer: (cmd) => (cmd.type === "thread.settle" ? SETTLE_BLOCKED(cmd.threadId) : null) });
    await assert.rejects(settleThread("tok", "th_1", deps), (e) => e.code === "provider-session-gone" && /still pending after its run was interrupted/.test(e.message));
  });

  it("any other refusal is T3's as it is", async () => {
    const { log, deps } = fakeT3({ projections: [stuck()], answer: (cmd) => `Thread ${cmd.threadId} is still running. Stop it before settling.` });
    await assert.rejects(settleThread("tok", "th_1", deps), (e) => /still running/.test(e.message) && e.code === undefined);
    assert.equal(log.dispatched.length, 1);
  });
});

describe("approve on a request whose provider session is gone", () => {
  it("says the agent is gone and that settle clears it, with code provider-session-gone", async () => {
    const projection = { ...stuck(), runtimeRequests: [stuck().runtimeRequests[1]] };
    const { deps } = fakeT3({ projections: [projection], answer: (cmd) => (cmd.type === "runtime-request.respond" ? "Provider session ps_dead was not found." : null) });
    await assert.rejects(respondToApproval("tok", { threadId: "th_1", decision: "accept" }, deps), (e) => {
      assert.equal(e.code, "provider-session-gone");
      assert.match(e.message, /Provider session ps_dead was not found/);
      assert.match(e.message, /settle the thread, which clears it, or archive it/);
      return true;
    });
  });
});
