// A wake carries a turn's whole final report (and a question whole), so the bot needn't spend a `read` on text
// the wake cut; the caps left are runaway guards and a connector's size limit, and when one cuts, the text and the wake
// say so plainly (how much is missing) and that the bot must `read` for the rest. Never a silent cut.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLAUDE_SESSION_UUID, GROKBOT_WEBHOOK_KEY, GROKBOT_WEBHOOK_URL, OPENBOT_SECRET, OPENBOT_URL } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { RUN, T_DONE, projection, setup, shell } from "./wake-helpers.js";
import {
  buildWakeResult,
  OPTION_MAX,
  QUESTION_MAX,
  questionBlock,
} from "../lib/wake/result.js";
import { RESULT_TEXT_MAX, RESULT_TEXT_MAX_BYTES } from "../lib/text.js";
import { toWake } from "../lib/wake/format.js";
import { READ_REASONS } from "../lib/wake/hints.js";
import { cutMarker } from "../lib/wake/message.js";
import { deliverWake } from "../lib/notify-send.js";
import { buildBody, MAX_BODY_BYTES } from "../lib/notifiers/openbot.js";
import { claimHookEvents, HOOK_EVENT_MAX_BYTES, HOOK_MESSAGE_MAX, writeHookEvent } from "../lib/sessions/hook-events.js";
import { applyHookEvent, sessionProjection } from "../lib/sessions/session-feed.js";
import { buildCodexReadView, readEntries } from "../lib/backend/codex/read.js";

/** `chars` characters of prose, ending on a full stop (a message is trimmed). */
const report = (chars) => `${"The change, the tests and the PR. ".repeat(Math.ceil(chars / 34)).slice(0, chars - 1)}.`;
const resultFor = (text) =>
  buildWakeResult({ status: "completed", shellThread: {}, projection: { visibleTurnItems: [{ item: { type: "assistant_message", runId: RUN, text, completedAt: T_DONE } }] }, runId: RUN });
const wakeOf = (result) => toWake({ status: "completed", reason: "completed", result }).payload;

/** What each connector sends for `wake`: Grok Bot's body (the payload) and OpenBot's event data. */
async function sent(wake) {
  const bodies = [];
  const fetch = async (_url, init) => (bodies.push(init.body), { ok: true, status: 200, body: null });
  const grokbot = { url: GROKBOT_WEBHOOK_URL, key: GROKBOT_WEBHOOK_KEY, header: "Authorization" };
  const openbot = { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET };
  for (const entry of [grokbot, openbot]) assert.equal((await deliverWake(entry, wake, { fetch, retryDelaysMs: [] })).ok, true);
  return { grokbot: JSON.parse(bodies[0]), openbot: JSON.parse(bodies[1].toString("utf8")).data };
}

describe("whole final reports in wakes", () => {
  it("a thread whose final message is 20,000 characters wakes its bot with all of it, through either connector", async () => {
    const text = report(20_000);
    const { core, posts } = setup({
      fetchResultProjection: async () => projection({ visibleTurnItems: [{ position: 1, item: { id: "m", type: "assistant_message", runId: RUN, text, completedAt: T_DONE } }] }),
    });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    const m = posts[0].result.lastMessage;
    assert.equal(m.text, text, "the whole message, not a character cut");
    assert.deepEqual([m.truncated, m.complete, m.chars, "missingChars" in m], [false, true, 20_000, false]);
    // What the routine receives, over each connector: the same whole text, and a plain word that no read is needed.
    for (const body of Object.values(await sent(toWake(posts[0])))) {
      assert.equal(body.result.lastMessage.text, text);
      assert.equal(body.readNeeded, false);
      assert.equal(Object.keys(body)[0], "readNote", "said first, so even a body cut at its end still shows it");
      assert.equal(body.readNote, "Complete: result.lastMessage.text is the thread's whole final message (20,000 characters), and this wake holds everything needed to act. No read is needed.");
    }
  });

  it("a 30,000-character report goes out whole and needs no read", () => {
    const r = resultFor(report(30_000));
    assert.equal(r.lastMessage.text.length, 30_000);
    assert.equal(r.lastMessage.truncated, false);
    assert.equal(wakeOf(r).readNeeded, false);
  });

  it("a runaway message trips the guard, and the text and the wake say it was cut and how much is missing", () => {
    const whole = report(RESULT_TEXT_MAX + 5000);
    const long = resultFor(whole);
    assert.equal(long.lastMessage.text, `${whole.slice(0, RESULT_TEXT_MAX)}${cutMarker(5000)}`, "cut cleanly, then a plain line saying so");
    assert.match(long.lastMessage.text, /\[Cut: the last 5,000 characters of this message are missing\. Read the thread for the rest\.\]$/);
    assert.deepEqual([long.lastMessage.truncated, long.lastMessage.complete, long.lastMessage.missingChars], [true, false, 5000]);
    assert.equal(long.lastMessage.chars, RESULT_TEXT_MAX + 5000);
    const wake = wakeOf(long);
    assert.equal(wake.readNeeded, true);
    assert.equal(wake.readReason, READ_REASONS.truncated);
    assert.equal(wake.readNote, "Cut: result.lastMessage.text is missing its last 5,000 characters (of 37,000 characters). Read the thread for the rest.");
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

describe("a cut the receiving side forces is clean and said plainly", () => {
  it("over OpenBot's 64 KiB, the message is cut to fit, ends saying how much is missing, and the wake says to read", () => {
    // 32,000 characters of CJK is 96 KB: the whole message can't go, so it is cut, and only it (usage and the rest stay).
    const cjk = "測試報告".repeat(RESULT_TEXT_MAX / 4);
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", at: T_DONE, usage: { left: 80 }, result: resultFor(cjk) });
    assert.equal(wake.payload.readNeeded, false, "whole as built: only the connector's limit cuts it");
    const built = buildBody(wake);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    const data = JSON.parse(built.body.toString("utf8")).data;
    assert.deepEqual(data.omitted, ["result.lastMessage"]);
    assert.deepEqual(data.usage, { left: 80 });
    const m = data.result.lastMessage;
    assert.deepEqual([m.truncated, m.complete, m.chars], [true, false, cjk.length]);
    const kept = m.text.slice(0, m.text.length - cutMarker(m.missingChars).length);
    assert.ok(cjk.startsWith(kept) && kept.length > 15_000, "cut cleanly at a character, as much as fits");
    assert.equal(m.missingChars, cjk.length - kept.length);
    assert.ok(m.text.endsWith(cutMarker(m.missingChars)));
    assert.equal(data.readNeeded, true);
    assert.equal(data.readReason, READ_REASONS.truncated);
    assert.equal(Object.keys(data)[0], "readNote");
    assert.equal(data.readNote, `Cut: result.lastMessage.text is missing its last ${m.missingChars.toLocaleString("en-US")} characters (of 32,000 characters). Read the thread for the rest.`);
  });

  it("a message already cut, cut again to fit, still counts what is missing from the whole", () => {
    const whole = "測".repeat(RESULT_TEXT_MAX + 1000);
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", at: T_DONE, result: resultFor(whole) });
    const m = JSON.parse(buildBody(wake).body.toString("utf8")).data.result.lastMessage;
    const kept = m.text.slice(0, m.text.length - cutMarker(m.missingChars).length);
    assert.equal(m.missingChars, whole.length - kept.length);
    assert.equal(m.chars, whole.length);
  });

  it("an earlier turn's 20,000-character report folded into a later wake goes out whole too", async () => {
    const { foldedMessage } = await import("../lib/wake/result.js");
    const text = report(20_000);
    const msg = foldedMessage({ visibleTurnItems: [{ item: { type: "assistant_message", runId: "r1", text, completedAt: T_DONE } }] }, { status: "completed", runId: "r1" });
    assert.equal(msg.text, text);
    const wake = toWake({ status: "completed", reason: "completed", result: resultFor("Done."), foldedEnds: [{ status: "completed", runId: "r1", at: T_DONE, lastMessage: msg }] }).payload;
    assert.equal(wake.readNeeded, false);
  });

  it("a CLI session's hook that cut a message says how long it was, so the wake says how much is missing", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-fulltext-"));
    await withHome(home, () => {
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: report(HOOK_MESSAGE_MAX + 5000) });
      const [ev] = claimHookEvents("claude").events;
      assert.deepEqual([ev.messageTruncated, ev.messageChars], [true, HOOK_MESSAGE_MAX + 5000]);
      let rec = { threadId: "th_1", backend: "claude", state: "busy", activity: { turn: 1, runStatus: "running", runStartedAt: T_DONE } };
      rec = applyHookEvent(rec, { ...ev, id: "e1" });
      const r = buildWakeResult({ status: "completed", shellThread: {}, projection: sessionProjection(rec), runId: "th_1:turn:1" });
      assert.equal(r.lastMessage.chars, HOOK_MESSAGE_MAX + 5000);
      assert.equal(r.lastMessage.missingChars, HOOK_MESSAGE_MAX + 5000 - ev.message.length);
      assert.ok(r.lastMessage.text.endsWith(cutMarker(r.lastMessage.missingChars)));
      assert.match(wakeOf(r).readNote, /^Cut: result\.lastMessage\.text is missing its last [\d,]+ characters \(of 37,000 characters\)/);
    });
  });
});
