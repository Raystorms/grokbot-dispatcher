import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beginWait, endWait, readSentLog, seenKeysFromTurn, sentByThread } from "../lib/state/sent-log.js";
import { TERMINAL_RUN_STATUSES } from "../lib/wake/run-status.js";
import { ensureWatcherRunning, lazyStartDryRun } from "../lib/watcher/supervisor.js";
import { failureFields } from "../lib/cli/failure.js";
import { redactSecrets } from "../lib/redact.js";
import { rpcFailureError } from "../lib/backend/t3/ws-rpc.js";
import { getShellSnapshot } from "../lib/backend/t3/client.js";
import { summarizeThreadTurn } from "../lib/backend/t3/thread-wait.js";
import { COMMAND_UUID, THREAD_ID } from "./fixtures.js";

describe("--wait marks in the sent log", () => {
  it("shows a live wait, forgets it after endWait, and keeps what the wait saw", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-wait-"));
    const deps = { sentLogFile: path.join(dir, "CoreBot.sent.json"), pid: 4242 };
    const read = (extra = {}) => sentByThread("t1", { sentLogsDir: dir, isAlive: (pid) => pid === 4242, ...extra });
    beginWait("CoreBot", "t1", Date.now() + 60_000, deps);
    assert.deepEqual([...read().waiting], ["corebot"]);
    assert.equal(read({ isAlive: () => false }).waiting.size, 0, "dead process: not waiting");
    assert.equal(read({ now: Date.now() + 120_000 }).waiting.size, 0, "expired: not waiting");
    endWait("CoreBot", "t1", ["completed:r1"], deps);
    assert.equal(read().waiting.size, 0);
    assert.deepEqual([...read().seen.get("corebot")], ["completed:r1"]);
    assert.equal(readSentLog("CoreBot", deps).threads.t1.waits, undefined);
  });

  it("derives the notify key the wait's result showed", () => {
    const turn = summarizeThreadTurn({ runs: [{ id: "r1", ordinal: 1, status: "completed" }, { id: "r2", ordinal: 2, status: "failed" }] });
    assert.deepEqual(seenKeysFromTurn(turn, TERMINAL_RUN_STATUSES), ["failed:r2"]);
    assert.deepEqual(seenKeysFromTurn({ pendingApproval: { id: "q1", type: "question" } }, TERMINAL_RUN_STATUSES), ["question:q1"]);
    assert.deepEqual(seenKeysFromTurn({ running: true, lastRunId: "r3", lastRunStatus: "running" }, TERMINAL_RUN_STATUSES), []);
    assert.deepEqual(seenKeysFromTurn(null, TERMINAL_RUN_STATUSES), [], "timed out: saw nothing");
  });
});

describe("lazy watcher start", () => {
  it("is a dry run in an isolated GROKBOT_DISPATCHER_WATCH_DIR, like watch --dry-run", () => {
    const env = { GROKBOT_DISPATCHER_WATCH_DIR: "C:/tmp/iso" };
    assert.equal(lazyStartDryRun({ env }), true);
    assert.equal(lazyStartDryRun({ env: {} }), false, "default dir: the real watcher");
    assert.equal(lazyStartDryRun({ env, running: true, info: { dryRun: false } }), false, "replacing an outdated real one keeps its mode");
    assert.equal(lazyStartDryRun({ env, force: true, dryRun: false }), false, "watch decides explicitly");
  });

  it("spawns `watch --run --dry-run` when a thread command starts it under GROKBOT_DISPATCHER_WATCH_DIR", () => {
    const prev = { dir: process.env.GROKBOT_DISPATCHER_WATCH_DIR, no: process.env.GROKBOT_DISPATCHER_NO_WATCH };
    process.env.GROKBOT_DISPATCHER_WATCH_DIR = mkdtempSync(path.join(tmpdir(), "gd-iso-"));
    delete process.env.GROKBOT_DISPATCHER_NO_WATCH;
    try {
      let args = null;
      const res = ensureWatcherRunning({
        tryTakeSpawnLock: () => true,
        spawn: (_exe, a) => {
          args = a;
          return { pid: 1, unref() {} };
        },
      });
      assert.equal(res.started, true);
      assert.equal(res.dryRun, true);
      assert.ok(args.includes("--dry-run"), args.join(" "));
    } finally {
      for (const [k, v] of [["GROKBOT_DISPATCHER_WATCH_DIR", prev.dir], ["GROKBOT_DISPATCHER_NO_WATCH", prev.no]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("error text", () => {
  it("never repeats a login a URL has in it, and leaves the rest of the URL", () => {
    assert.equal(redactSecrets("cannot fetch https://alex:hunter2@lfs.example.com/app: 403"), "cannot fetch https://[redacted]@lfs.example.com/app: 403");
    assert.equal(redactSecrets("https://x-access-token:abc@example.com/a.git"), "https://[redacted]@example.com/a.git");
    for (const plain of ["http://localhost:4173/?a=1", "git@example.com:app.git", "https://example.com/@alex"]) assert.equal(redactSecrets(plain), plain);
  });

  it("redacts tokens and keys but keeps ids, instance names and error tags readable", () => {
    const id = THREAD_ID;
    const text = redactSecrets(
      `OrchestrationCommandRejectedError OrchestrationV2DispatchCommandError on ${id} (instance codex_secondary, command ${COMMAND_UUID}): ` +
        "Bearer abc.def key=sk-ant-api03-AbCdEfGh1234567890XyZ token eyJhbGciOiJIUzI1NiJ9abc.eyJzdWIiOiIxMjM0NTY3ODkwIn0x " +
        "raw AbCdEfGhIjKlMnOpQrStUvWxYz0123456789",
    );
    for (const keep of ["OrchestrationCommandRejectedError", "OrchestrationV2DispatchCommandError", id, "codex_secondary", COMMAND_UUID]) {
      assert.ok(text.includes(keep), `${keep} kept: ${text}`);
    }
    for (const secret of ["abc.def", "sk-ant-api03", "eyJhbGciOiJIUzI1NiJ9abc", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"]) {
      assert.ok(!text.includes(secret), `${secret} hidden: ${text}`);
    }
  });

  it("turns a T3 rejection into a readable message instead of nested JSON", () => {
    const exit = {
      _tag: "Failure",
      cause: [{ _tag: "Fail", error: { _tag: "OrchestrationCommandRejectedError", commandType: "message.dispatch", message: "No running provider turn found for active run r2." } }],
    };
    const err = rpcFailureError("orchestration.dispatchCommand", exit, { type: "message.dispatch" });
    assert.equal(err.message, "T3 rejected message.dispatch: OrchestrationCommandRejectedError: No running provider turn found for active run r2.");
    assert.equal(err.errorTag, "OrchestrationCommandRejectedError");
    const nested = rpcFailureError("x", { cause: { _tag: "Sequential", left: { _tag: "Die", defect: { name: "TypeError", message: "boom" } }, right: { _tag: "Interrupt" } } });
    assert.equal(nested.message, "T3 rejected x: defect TypeError: boom; interrupted");
  });

  it("marks a T3 rejection that says the thread is deleted or gone with the code thread-gone, and no other", () => {
    const rejected = (message) => rpcFailureError("orchestration.dispatchCommand", { cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message } }] }, { type: "thread.settle" });
    for (const message of ["Thread th_1 is deleted.", "Thread thread:project:p1:th_1 is deleted.", "Thread th_1 does not exist.", "Thread th_1 was not found", "Thread not found: th_1"]) {
      assert.equal(rejected(message).code, "thread-gone", message);
    }
    assert.equal(rejected("Thread th_1 is deleted.").message, "T3 rejected thread.settle: OrchestrationV2DispatchCommandError: Thread th_1 is deleted.", "the message is unchanged");
    // The next step rides along as the error's hint (and so as the CLI's `hint`), only on the coded rejections.
    assert.equal(rejected("Thread th_1 is deleted.").hint, "The thread no longer exists: `settle --bot <id> --thread <id>` stops tracking it; `launch` a new thread to continue.");
    assert.equal(failureFields(rejected("Thread th_1 is deleted.")).hint, rejected("Thread th_1 is deleted.").hint);
    assert.equal(rejected("Permission denied").hint, undefined);
    for (const message of ["Project p1 is deleted.", "Project p1 is archived.", "Thread th_1 is not archived.", "No running provider turn found for active run r2.", "Permission denied"]) {
      assert.equal(rejected(message).code, undefined, message);
    }
  });

  it("marks a T3 rejection that says the thread is archived with the code thread-archived, and no other", () => {
    const rejected = (message) => rpcFailureError("orchestration.dispatchCommand", { cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message } }] }, { type: "thread.settle" });
    for (const message of ["Thread th_1 is archived.", "Thread thread:project:p1:th_1 is archived.", "Thread th_1 is already archived.", "Thread th_1 was archived", "Thread th_1 has been archived"]) {
      assert.equal(rejected(message).code, "thread-archived", message);
    }
    assert.equal(rejected("Thread th_1 is archived.").message, "T3 rejected thread.settle: OrchestrationV2DispatchCommandError: Thread th_1 is archived.", "the message is unchanged");
    assert.equal(rejected("Thread th_1 is archived.").hint, "The thread is archived: `unarchive --bot <id> --thread <id>` to use it again, or `settle` it to stop tracking it.");
    assert.equal(failureFields(rejected("Thread th_1 is archived.")).hint, rejected("Thread th_1 is archived.").hint);
    assert.equal(rejected("Thread th_1 is deleted.").code, "thread-gone", "deleted stays deleted");
  });

  it("counts an archived refusal only when it is about the thread the command named", () => {
    const rejected = (message, threadId) => rpcFailureError("orchestration.dispatchCommand", { cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message } }] }, { type: "thread.settle", threadId });
    const id = "thread:project:p1:th_1";
    assert.equal(rejected(`Thread ${id} is archived.`, id).code, "thread-archived");
    assert.equal(rejected(`Thread ${id} is already archived.`, id).code, "thread-archived");
    for (const message of ["Project Thread is archived.", `Cannot settle: message "Thread th_other is archived." failed validation.`, `Thread th_other is archived.`, "Thread th_1.x is archived."]) {
      assert.equal(rejected(message, id).code, undefined, message);
    }
    assert.equal(rejected("Project Thread is archived.").code, undefined, "without a thread id in the command too");
    assert.equal(rejected("x Thread-th_1 is archived.", "th_1").code, undefined);
  });

  it("says to re-run auth on a 401", async () => {
    const fetch = async () => new Response(JSON.stringify({ _tag: "AuthError", code: "auth_invalid", reason: "invalid_credential" }), { status: 401 });
    await assert.rejects(
      getShellSnapshot("tok", { fetch, serverRuntime: { baseUrl: "http://x" } }),
      (e) => e.code === "t3-auth" && /^T3 refused the shared T3 API key \(401: AuthError, auth_invalid, invalid_credential\)\. Re-run auth: grokbot-dispatcher auth$/.test(e.message),
    );
  });
});
