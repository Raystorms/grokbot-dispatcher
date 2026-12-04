import assert from "node:assert/strict";
import { it } from "node:test";
import { settleWithSchedules } from "../lib/backend/t3/settle-schedules.js";
import { OTHER_THREAD_ID, SESSION_TOKEN, THREAD_ID, THREAD_UUID } from "./fixtures.js";

function fakeT3({ listError, settleError } = {}) {
  const calls = [];
  class Socket {
    constructor() {
      queueMicrotask(() => this.onopen());
    }
    send(raw) {
      const { tag, payload, id: requestId } = JSON.parse(raw);
      calls.push({ tag, payload });
      const exit = (value) => ({ _tag: "Exit", exit: { _tag: "Success", value } });
      const failure = (message) => ({ _tag: "Exit", exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { message } }] } });
      let response;
      if (tag === "orchestration.dispatchCommand") response = settleError ? failure(settleError) : exit({ sequence: 1 });
      if (tag === "scheduledTasks.subscribe") {
        response = listError ? failure(listError) : {
          _tag: "Chunk", values: [{ tasks: [
            { id: "task_lead", boundThreadId: THREAD_ID },
            { id: "task_disabled", boundThreadId: THREAD_UUID, enabled: false },
            { id: "task_fails", boundThreadId: THREAD_ID },
            { id: "task_other", boundThreadId: OTHER_THREAD_ID },
            { id: "task_unbound", boundThreadId: null },
          ] }],
        };
      }
      if (tag === "scheduledTasks.delete") response = payload.id === "task_fails" ? failure("Cannot delete") : exit({ id: payload.id });
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ ...response, requestId }) }));
    }
    close() {}
  }
  return {
    calls,
    settle: () => settleWithSchedules(SESSION_TOKEN, THREAD_ID, {
      WebSocket: Socket,
      serverRuntime: { baseUrl: "http://127.0.0.1:3773" },
      fetch: async () => ({ ok: true, json: async () => ({ ticket: "t" }) }),
    }),
  };
}

it("settles before deleting only tasks bound to the thread and reports partial cleanup", async () => {
  const { calls, settle } = fakeT3();
  const result = await settle();
  assert.equal(result.sequence, 1);
  assert.deepEqual(result.deletedScheduledTasks, ["task_lead", "task_disabled"]);
  assert.match(result.warnings[0], /task_fails/);
  assert.equal(calls[0].payload.type, "thread.settle");
  assert.equal(calls[1].tag, "scheduledTasks.subscribe");
  assert.deepEqual(calls.slice(2).map(({ tag, payload }) => [tag, payload.id]), [
    ["scheduledTasks.delete", "task_lead"],
    ["scheduledTasks.delete", "task_disabled"],
    ["scheduledTasks.delete", "task_fails"],
  ]);
});

it("returns a warning when schedule discovery fails after a successful settle", async () => {
  const { calls, settle } = fakeT3({ listError: "Subscription unavailable" });
  const result = await settle();
  assert.equal(result.sequence, 1);
  assert.match(result.warnings[0], /Could not list T3 scheduled tasks/);
  assert.equal(calls.length, 2);
});

it("skips schedule cleanup on a T3 server that does not implement the list RPC", async () => {
  const { calls, settle } = fakeT3({ listError: "Unknown request tag: scheduledTasks.subscribe" });
  const result = await settle();
  assert.equal(result.sequence, 1);
  assert.equal(result.warnings, undefined);
  assert.equal(calls.length, 2);
});

it("leaves scheduled tasks alone when T3 refuses a settle for a live thread", async () => {
  const { calls, settle } = fakeT3({ settleError: "Thread is still running" });
  await assert.rejects(settle(), /still running/);
  assert.equal(calls.length, 1);
});

it("also cleans up schedules for a thread T3 already archived", async () => {
  const { settle } = fakeT3({ settleError: `Thread ${THREAD_ID} is archived.` });
  await assert.rejects(settle(), (err) => {
    assert.equal(err.code, "thread-archived");
    assert.deepEqual(err.scheduleCleanup.deletedScheduledTasks, ["task_lead", "task_disabled"]);
    return true;
  });
});
