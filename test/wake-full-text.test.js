// A wake carries a turn's whole final report (and a question whole), so the bot needn't spend a `read` on text
// the wake cut; the caps left are runaway guards, and when one trips the wake still says to `read`.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLAUDE_SESSION_UUID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { RUN, T_DONE } from "./wake-helpers.js";
import {
  buildWakeResult,
  OPTION_MAX,
  QUESTION_MAX,
  questionBlock,
} from "../lib/wake/result.js";
import { RESULT_TEXT_MAX, RESULT_TEXT_MAX_BYTES } from "../lib/text.js";
import { toWake } from "../lib/wake/format.js";
import { READ_REASONS } from "../lib/wake/hints.js";
import { claimHookEvents, HOOK_EVENT_MAX_BYTES, HOOK_MESSAGE_MAX, writeHookEvent } from "../lib/sessions/hook-events.js";
import { applyHookEvent, sessionProjection } from "../lib/sessions/session-feed.js";
import { buildCodexReadView, readEntries } from "../lib/backend/codex/read.js";

/** `chars` characters of prose, ending on a full stop (a message is trimmed). */
const report = (chars) => `${"The change, the tests and the PR. ".repeat(Math.ceil(chars / 34)).slice(0, chars - 1)}.`;
const resultFor = (text) =>
  buildWakeResult({ status: "completed", shellThread: {}, projection: { visibleTurnItems: [{ item: { type: "assistant_message", runId: RUN, text, completedAt: T_DONE } }] }, runId: RUN });
const wakeOf = (result) => toWake({ status: "completed", reason: "completed", result }).payload;

describe("whole final reports in wakes", () => {
  it("a 30,000-character report goes out whole and needs no read", () => {
    const r = resultFor(report(30_000));
    assert.equal(r.lastMessage.text.length, 30_000);
    assert.equal(r.lastMessage.truncated, false);
    assert.equal(wakeOf(r).readNeeded, false);
  });

  it("a runaway message trips the guard, and the wake says to read for the rest", () => {
    const long = resultFor(report(RESULT_TEXT_MAX + 5000));
    assert.equal(long.lastMessage.text.length, RESULT_TEXT_MAX);
    assert.equal(long.lastMessage.truncated, true);
    assert.equal(long.lastMessage.chars, RESULT_TEXT_MAX + 5000);
    const wake = wakeOf(long);
    assert.equal(wake.readNeeded, true);
    assert.equal(wake.readReason, READ_REASONS.truncated);
    // Control characters escape to six bytes each: the byte guard cuts these before the character cap would.
    const escaped = resultFor(String.fromCharCode(1).repeat(RESULT_TEXT_MAX - 1));
    assert.equal(escaped.lastMessage.truncated, true);
    assert.ok(JSON.stringify(escaped.lastMessage.text).length - 2 <= RESULT_TEXT_MAX_BYTES);
  });

  it("a secret near the end of a long report is still redacted", () => {
    const r = resultFor(`${report(RESULT_TEXT_MAX - 200)} token=abcdefghijklmnopqrstuvwxyz0123456789`);
    assert.equal(r.lastMessage.text.includes("abcdefghijklmnopqrstuvwxyz0123456789"), false);
  });

  it("a long question, many questions and many options go out uncut", () => {
    const questions = Array.from({ length: QUESTION_MAX }, (_, i) => ({
      id: `q${i}`,
      header: `Step ${i}`,
      question: `${report(1500)}?`,
      options: Array.from({ length: OPTION_MAX }, (_, j) => ({ label: `Option ${j} ${"x".repeat(200)}`, description: report(500) })),
    }));
    const block = questionBlock({ projection: { turnItems: [{ type: "user_input_request", requestId: "q", questions }] }, requestId: "q" });
    assert.equal(block.truncated, undefined);
    assert.equal(block.questions.length, QUESTION_MAX);
    assert.equal(block.questions[0].question.length, 1501);
    assert.equal(block.questions[0].options.length, OPTION_MAX);
    assert.equal(block.questions[0].options[0].description.length, 500);
  });
});

describe("whole final reports from a CLI session's hook", () => {
  it("the hook keeps as much as the wake does", () => {
    assert.equal(HOOK_MESSAGE_MAX, RESULT_TEXT_MAX);
  });

  it("a 30,000-character report, or 32,000 characters of CJK, reaches the wake whole", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-fulltext-"));
    await withHome(home, () => {
      const cjk = "測試報告".repeat(HOOK_MESSAGE_MAX / 4);
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: report(30_000) });
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: cjk });
      const { events } = claimHookEvents("claude");
      assert.deepEqual(events.map((e) => [e.message.length, e.messageTruncated ?? false]), [[30_000, false], [HOOK_MESSAGE_MAX, false]]);
      let rec = { threadId: "th_1", backend: "claude", state: "busy", activity: { turn: 1, runStatus: "running", runStartedAt: T_DONE } };
      rec = applyHookEvent(rec, { ...events[1], id: "e1" });
      const r = buildWakeResult({ status: "completed", shellThread: {}, projection: sessionProjection(rec), runId: "th_1:turn:1" });
      assert.equal(r.lastMessage.text, cjk);
      assert.equal(wakeOf(r).readNeeded, false);
    });
  });

  it("a message that escapes past the event file's cap is cut to fit and flagged, so the wake says to read", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-fulltext-"));
    await withHome(home, () => {
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: `a${String.fromCharCode(1).repeat(HOOK_MESSAGE_MAX - 2)}b` });
      const [ev] = claimHookEvents("claude").events;
      assert.equal(ev.messageTruncated, true);
      assert.ok(Buffer.byteLength(JSON.stringify(ev)) <= HOOK_EVENT_MAX_BYTES);
      let rec = { threadId: "th_1", backend: "claude", state: "busy", activity: { turn: 1, runStatus: "running", runStartedAt: T_DONE } };
      rec = applyHookEvent(rec, { ...ev, id: "e1" });
      const r = buildWakeResult({ status: "completed", shellThread: {}, projection: sessionProjection(rec), runId: "th_1:turn:1" });
      assert.equal(wakeOf(r).readReason, READ_REASONS.truncated);
    });
  });
});

describe("whole agent messages in a Codex read", () => {
  it("keeps a long agent message whole, as T3 and Claude Code do", () => {
    const text = report(50_000);
    const turns = [{ id: "t1", status: "completed", startedAt: 1, completedAt: 2, items: [{ id: "m1", type: "agentMessage", text }] }];
    const [entry] = readEntries(turns).map((e) => e.entry);
    assert.equal(entry.text, text);
    assert.equal(entry.truncated, undefined);
    const fallback = buildCodexReadView({ turns: null, rec: { activity: { messages: [{ text, at: T_DONE }] } }, status: {} });
    assert.equal(fallback.view.items[0].text, text);
  });
});
