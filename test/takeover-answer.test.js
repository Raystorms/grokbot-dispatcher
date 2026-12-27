import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { classifyNewUserMessages } from "../lib/takeover.js";
import { recordAnsweredRequest, recordSentMessage, sentByThread } from "../lib/state/sent-log.js";
import { readTakeovers, updateTakeover } from "../lib/state/takeover-store.js";
import { run as answer } from "../lib/cli/commands/answer.js";
import { run as approve } from "../lib/cli/commands/approve.js";
import { fakeBackend, withFakeBackend } from "./helpers/fake-backend.js";
import { BOT_ID } from "./fixtures.js";
import { coreHarness, isoAt, shellThread } from "./helpers/core-harness.js";
import { tempDir } from "./helpers/temp.js";

const at = isoAt("2026-10-21T08:00:00.000Z", 1000);
const ANSWERED = at(60);
/** T3 dates the message it posts with the answer a little after the answer itself. */
const POSTED = at(60.44);
const ANSWER_TEXT = "Which color?\nBlue";

const userMessage = (id, when, fields = {}) =>
  ({ id, role: "user", createdBy: "user", creationSource: "web", createdAt: when, updatedAt: when, text: "x", ...fields });
const LAUNCH = userMessage("launch", at(0), { creationSource: "mcp" });
const answerMessage = (fields) => userMessage("async-answer:rq", POSTED, { text: ANSWER_TEXT, ...fields });
const request = (fields = {}) => ({ id: "rq", kind: "user_input", status: "resolved", createdAt: at(30), resolvedAt: ANSWERED, ...fields });
const thread = shellThread({ id: "a", latestRunId: "run_1", latestRunCompletedAt: null, latestUserMessageAt: at(0) });

/** A watcher over one bot thread that waits on `kind`, with the bot's real sent log and takeover store in a temp folder. */
async function waitingThread(kind = "user_input") {
  const dir = tempDir("gd-takeover-answer-");
  const takeoverFile = path.join(dir, "takeover.json");
  const sentLog = { sentLogFile: path.join(dir, "CoreBot.sent.json") };
  recordSentMessage("CoreBot", "a", "launch", sentLog);
  let projection;
  let sequence = 0;
  const h = coreHarness({
    now: Date.parse(at(600)),
    createdAt: at(-3600),
    wakePolicy: "all",
    flushTurns: 1,
    extra: {
      baseline: false,
      fetchProjection: async () => projection,
      readSent: (threadId) => sentByThread(threadId, { sentLogsDir: dir }),
      readTakeovers: () => readTakeovers({ takeoverFile }),
      updateTakeover: (threadId, fn) => updateTakeover(threadId, fn, { takeoverFile }),
    },
  });
  const show = async (shell, messages, runtimeRequests) => {
    projection = { messages, visibleTurnItems: [], runtimeRequests };
    h.core.applyHttpSnapshot({ snapshotSequence: ++sequence, threads: [thread({ latestUserMessageAt: messages.at(-1).updatedAt, ...shell })] });
    await h.pass(5);
  };
  const pending = request({ kind, status: "pending", resolvedAt: null });
  await show({ status: "running", activeRunId: "run_1", pendingRuntimeRequest: { id: "rq", kind, createdAt: pending.createdAt } }, [LAUNCH], [pending]);
  return {
    show,
    running: (messages, requests) => show({ status: "running", activeRunId: "run_1" }, messages, requests),
    completed: (messages, requests) => show({ latestRunCompletedAt: at(120) }, messages, requests),
    recordAnswer: (how) => recordAnsweredRequest("CoreBot", "a", "rq", how, sentLog),
    wakes: () => h.posts.map((p) => p.status),
    steppedIn: () => h.logs.filter((l) => l.event === "user-stepped-in").length,
    takeover: () => readTakeovers({ takeoverFile }).threads.a,
  };
}

describe("watcher: a bot's answer is not the user stepping in", () => {
  for (const recorded of [true, false]) {
    it(`${recorded ? "with the answer recorded" : "before the answer is recorded"}, the thread's completion still wakes the bot`, async () => {
      const t = await waitingThread();
      if (recorded) t.recordAnswer("answer");
      await t.running([LAUNCH, answerMessage()], [request()]);
      assert.equal(t.takeover(), undefined);
      await t.completed([LAUNCH, answerMessage()], [request()]);
      assert.equal(t.takeover(), undefined);
      assert.equal(t.steppedIn(), 0);
      assert.deepEqual(t.wakes(), ["question-pending", "completed"]);
    });
  }

  it("an approval posts no message: the completion wakes the bot", async () => {
    const t = await waitingThread("command");
    t.recordAnswer("approve");
    await t.completed([LAUNCH], [request({ kind: "command" })]);
    assert.equal(t.takeover(), undefined);
    assert.deepEqual(t.wakes(), ["approval-pending", "completed"]);
  });

  it("the user typing right after the answer still steps in, seen together with it or later, even with the same words", async () => {
    const typed = userMessage("typed", at(61), { text: ANSWER_TEXT });
    for (const together of [true, false]) {
      const t = await waitingThread();
      t.recordAnswer("answer");
      if (!together) await t.running([LAUNCH, answerMessage()], [request()]);
      await t.running([LAUNCH, answerMessage(), typed], [request()]);
      assert.equal(t.takeover()?.state, "paused");
      assert.equal(t.takeover().messageId, "typed");
      await t.completed([LAUNCH, answerMessage(), typed], [request()]);
      assert.deepEqual(t.wakes(), ["question-pending"], "their turn's end wakes nobody");
    }
  });

  it("the user typing right after an approval steps in", async () => {
    const t = await waitingThread("command");
    t.recordAnswer("approve");
    await t.running([LAUNCH, userMessage("typed", POSTED)], [request({ kind: "command" })]);
    assert.equal(t.takeover()?.messageId, "typed");
  });
});

describe("classifyNewUserMessages: the message T3 posts with an answer", () => {
  it("is never stepping in, whoever answered and however T3 marks its source", () => {
    const sent = { messages: new Map(), requests: new Map() };
    for (const creationSource of ["web", "mobile", "mcp", "server"]) {
      const result = classifyNewUserMessages({ messages: [answerMessage({ creationSource })], runtimeRequests: [request()] }, null, sent);
      assert.equal(result.steppedIn, null, creationSource);
      assert.equal(result.seenUpTo, POSTED);
    }
  });
});

describe("answer and approve record the request on the thread that asked it", () => {
  const commands = [["answer", answer, { answer: "Blue" }], ["approve", approve, { decision: "accept" }]];
  for (const [name, run, values] of commands) {
    for (const helperThreadId of [undefined, "th_helper"]) {
      it(`${name}: ${helperThreadId ? "a delegated helper's" : "the thread's own"}`, async () => {
        const respond = async () => ({ requestId: "rq", ...(helperThreadId ? { helperThreadId } : {}) });
        const backend = fakeBackend({ name: "answers", threads: { get: async (_s, id) => ({ id }) }, requests: { answer: respond, approve: respond } });
        await withFakeBackend(backend, { home: tempDir("gd-answer-record-"), threads: [{ threadId: "th_1", title: "CoreBot · Fix" }] }, async () => {
          await run({ values: { bot: BOT_ID, thread: "th_1", ...values }, flags: {}, positional: [name], lists: {} }, name);
          assert.equal(sentByThread(helperThreadId ?? "th_1").requests.get("rq"), BOT_ID);
          if (helperThreadId) assert.equal(sentByThread("th_1").requests.has("rq"), false);
        });
      });
    }
  }
});
