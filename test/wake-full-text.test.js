// A wake carries a turn's whole final report (and a question whole), so the bot needn't spend a `read` on it. A
// message has no length cap of its own and is never sent cut: one that can't go whole (OpenBot's 64 KiB request) is
// left out, everything else in the wake stays, and the wake names the threads to `read` with the one command that
// gets them. One wake per event, never parts.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLAUDE_SESSION_UUID, GROKBOT_WEBHOOK_KEY, GROKBOT_WEBHOOK_URL, OPENBOT_SECRET, OPENBOT_URL } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { RUN, T_DONE, projection, setup, shell } from "./wake-helpers.js";
import { buildWakeResult, foldedMessage, OPTION_MAX, QUESTION_MAX, questionBlock } from "../lib/wake/result.js";
import { toWake } from "../lib/wake/format.js";
import { leftOutMessages, READ_REASONS } from "../lib/wake/hints.js";
import { messageFields, WAKE_MAX_BYTES, WAKE_MESSAGE_MAX_BYTES } from "../lib/wake/message.js";
import { deliverWake } from "../lib/notify-send.js";
import { buildBody, MAX_BODY_BYTES } from "../lib/notifiers/openbot.js";
import { claimHookEvents, HOOK_EVENT_MAX_BYTES, writeHookEvent } from "../lib/sessions/hook-events.js";
import { applyHookEvent, sessionProjection } from "../lib/sessions/session-feed.js";
import { buildCodexReadView, readEntries } from "../lib/backend/codex/read.js";
import { MAX_THREADS } from "../lib/thread-batch.js";

/** `chars` characters of prose, ending on a full stop (a message is trimmed). */
const report = (chars) => `${"The change, the tests and the PR. ".repeat(Math.ceil(chars / 34)).slice(0, chars - 1)}.`;
const resultFor = (text) =>
  buildWakeResult({ status: "completed", shellThread: {}, projection: { visibleTurnItems: [{ item: { type: "assistant_message", runId: RUN, text, completedAt: T_DONE } }] }, runId: RUN });
const wakeOf = (result) => toWake({ status: "completed", reason: "completed", result }).payload;

/** Every request each connector sends for `wake`: how many, Grok Bot's first body (the payload), OpenBot's (event data). */
async function sent(wake) {
  const bodies = { grokbot: [], openbot: [] };
  let into = null;
  const fetch = async (_url, init) => (bodies[into].push(init.body), { ok: true, status: 200, body: null });
  const entries = { grokbot: { url: GROKBOT_WEBHOOK_URL, key: GROKBOT_WEBHOOK_KEY, header: "Authorization" }, openbot: { type: "openbot", url: OPENBOT_URL, secret: OPENBOT_SECRET } };
  for (const [name, entry] of Object.entries(entries)) {
    into = name;
    assert.equal((await deliverWake(entry, wake, { fetch, retryDelaysMs: [] })).ok, true);
  }
  return {
    requests: { grokbot: bodies.grokbot.length, openbot: bodies.openbot.length },
    grokbot: JSON.parse(bodies.grokbot[0]),
    openbot: JSON.parse(bodies.openbot[0].toString("utf8")).data,
    openbotBytes: bodies.openbot[0].length,
  };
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
    assert.deepEqual([m.truncated, m.chars], [false, 20_000]);
    // What the routine receives, over each connector: one request, the same whole text, and a plain word that no read is needed.
    const out = await sent(toWake(posts[0]));
    assert.deepEqual(out.requests, { grokbot: 1, openbot: 1 });
    for (const body of [out.grokbot, out.openbot]) {
      assert.equal(body.result.lastMessage.text, text);
      assert.equal(body.readNeeded, false);
      assert.equal(Object.keys(body)[0], "readNote", "said first, so even a body cut at its end still shows it");
      assert.equal(body.readNote, "Complete: result.lastMessage.text is the thread's whole final message (20,000 characters), and this wake holds everything needed to act. No read is needed.");
    }
  });

  it("a message has no length cap of its own: 200,000 characters are whole in the wake and in Grok Bot's request", async () => {
    const text = report(200_000);
    const r = resultFor(text);
    assert.deepEqual([r.lastMessage.text, r.lastMessage.chars], [text, 200_000]);
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", at: T_DONE, result: r });
    assert.equal(wake.payload.readNeeded, false);
    const out = await sent(wake);
    assert.equal(out.grokbot.result.lastMessage.text, text, "Grok Bot's connector sets no limit: all of it");
    assert.deepEqual(out.requests, { grokbot: 1, openbot: 1 }, "one wake per event, never parts");
  });

  it("a secret near the end of a long report is still redacted", () => {
    const r = resultFor(`${report(100_000)} token=abcdefghijklmnopqrstuvwxyz0123456789`);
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

  it("an earlier turn's 100,000-character report folded into a later wake goes out whole too", () => {
    const text = report(100_000);
    const { lastMessage } = foldedMessage({ visibleTurnItems: [{ item: { type: "assistant_message", runId: "r1", text, completedAt: T_DONE } }] }, { status: "completed", runId: "r1" });
    assert.equal(lastMessage.text, text);
    const wake = toWake({ status: "completed", reason: "completed", result: resultFor("Done."), foldedEnds: [{ status: "completed", runId: "r1", at: T_DONE, lastMessage }] }).payload;
    assert.equal(wake.readNeeded, false);
  });
});

describe("OpenBot's 64 KiB request: one wake, each message whole or left out, never cut", () => {
  // A wake with every other kind of block, so leaving a message out can be shown to leave all of it as it was.
  const full = (text, extra = {}) =>
    toWake({
      bot: "CoreBot",
      threadId: "th_1",
      title: "Fix login",
      projectId: "proj_1",
      status: "completed",
      reason: "completed",
      at: T_DONE,
      usage: { left: 80, resetsAt: T_DONE },
      jobs: [{ id: "j1", cmd: "npm test", startedAt: T_DONE }],
      foldedEnds: [{ status: "completed", runId: "r0", at: T_DONE, ...messageFields({ text: "Earlier: done.", completedAt: T_DONE }) }],
      pooled: [{ threadId: "th_2", title: "Docs", status: "completed", at: T_DONE, result: resultFor("Docs done.") }],
      result: { ...resultFor(text), prUrls: ["https://github.com/o/r/pull/7"], branch: "fix/login", commit: "a".repeat(40), pr: { number: 7, state: "OPEN", line: "PR #7 OPEN" } },
      ...extra,
    });
  const data = (wake) => JSON.parse(buildBody(wake).body.toString("utf8")).data;
  /** The wake with its read hints and its own message (or the mark of it left out) taken away: what must stay exactly as it was. */
  const rest = (p) => {
    const { readNote: _n, readNeeded: _r, readReason: _x, ...out } = p;
    const { lastMessage: _m, lastMessageOmitted: _o, ...result } = p.result;
    return { ...out, result };
  };
  /** The message length that brings the wake to exactly MAX_BODY_BYTES (ASCII text: a byte a character). */
  const exactFit = () => 60_000 + MAX_BODY_BYTES - buildBody(full("x".repeat(60_000))).body.length;
  const command = (threads) => `grokbot-dispatcher read --bot CoreBot ${threads.map((t) => `--thread ${t}`).join(" ")}`;

  it("a message that brings the wake to exactly 64 KiB goes out whole, in one request", async () => {
    const n = exactFit();
    const wake = full("x".repeat(n));
    assert.equal(buildBody(wake).body.length, MAX_BODY_BYTES, "right at the limit");
    const out = await sent(wake);
    assert.equal(out.requests.openbot, 1);
    assert.deepEqual(out.openbot, JSON.parse(JSON.stringify(wake.payload)), "the wake exactly as built");
    assert.equal(out.openbot.result.lastMessage.text.length, n);
    assert.match(out.openbot.readNote, /^Complete: result\.lastMessage\.text is the thread's whole final message/);
  });

  it("one character over and the message is left out whole, everything else stays, and the wake says what to read", () => {
    const n = exactFit() + 1;
    const wake = full("x".repeat(n));
    const built = buildBody(wake);
    assert.ok(built.body.length <= MAX_BODY_BYTES);
    const d = JSON.parse(built.body.toString("utf8")).data;
    assert.equal("lastMessage" in d.result, false, "not one character of it: never a cut message");
    assert.deepEqual(d.result.lastMessageOmitted, { chars: n, at: T_DONE });
    assert.deepEqual(rest(d), rest(wake.payload), "status, PR, sha, counts and every other block as they were");
    assert.deepEqual([d.readNeeded, d.readReason], [true, READ_REASONS.omitted]);
    assert.equal(d.readNote, `Message left out (too big to send whole): result.lastMessage (${n.toLocaleString("en-US")} characters, thread th_1). Everything else in this wake is whole. To read it, run: ${command(["th_1"])}`);
  });

  it("one message far bigger than 64 KiB is left out, in one request, and nothing else is lost", async () => {
    for (const text of [report(200_000), "測試報告".repeat(20_000)]) {
      const wake = full(text);
      const out = await sent(wake);
      assert.equal(out.requests.openbot, 1, "one wake, never parts");
      assert.ok(out.openbotBytes <= MAX_BODY_BYTES);
      const d = out.openbot;
      assert.equal(JSON.stringify(d).includes(text.slice(0, 50)), false, "no part of it goes");
      assert.deepEqual(d.result.lastMessageOmitted, { chars: text.length, at: T_DONE });
      assert.deepEqual(rest(d), rest(wake.payload));
      assert.equal("omitted" in d, false, "no block left out");
      assert.deepEqual(Object.keys(d).slice(0, 3), ["threads", "next", "readNote"], "said first, after the threads a pooled wake covers");
      assert.match(d.readNote, new RegExp(`^Message left out \\(too big to send whole\\): result\\.lastMessage \\(${text.length.toLocaleString("en-US")} characters, thread th_1\\)`));
      assert.equal(out.grokbot.result.lastMessage.text, text, "Grok Bot still gets it whole");
    }
  });

  it("of several messages, as many go whole as fit, the wake's own first, and one read names every thread left out", () => {
    const pooled = [{ threadId: "th_2", title: "Docs", status: "completed", at: T_DONE, result: resultFor(report(40_000)) }];
    // Its own (30,000) goes; the other thread's (40,000) does not fit beside it, and is left out.
    const d = data(full(report(30_000), { pooled }));
    assert.equal(d.result.lastMessage.text.length, 30_000);
    assert.deepEqual(d.pooled[0].result.lastMessageOmitted, { chars: 40_000, at: T_DONE });
    assert.equal(d.pooled[0].readReason, READ_REASONS.omitted, "the carried wake says so too");
    assert.equal(d.readReason, READ_REASONS.pooled);
    assert.match(d.readNote, /^Message left out \(too big to send whole\): pooled\[0\]\.result\.lastMessage \(40,000 characters, thread th_2\)/);
    // Both too big: both left out, one read for both threads, and an earlier turn's message with them.
    const both = data(full(report(70_000), { pooled: [{ ...pooled[0], result: resultFor(report(70_000)) }], foldedEnds: [{ status: "completed", runId: "r0", at: T_DONE, ...messageFields({ text: report(70_000) }) }] }));
    assert.deepEqual([both.result.lastMessageOmitted?.chars, both.pooled[0].result.lastMessageOmitted?.chars, both.foldedEnds[0].lastMessageOmitted?.chars], [70_000, 70_000, 70_000]);
    assert.ok(both.readNote.endsWith(`To read them, run: ${command(["th_1", "th_2"])}`), both.readNote);
  });

  it("a plan too big for the request goes, and only it: the message stays whole", () => {
    const d = data(full("Done.", { result: { ...resultFor("Done."), plan: { text: "測".repeat(30_000) } } }));
    assert.deepEqual(d.omitted, ["result.plan"]);
    assert.equal(d.result.lastMessage.text, "Done.");
    assert.deepEqual([d.usage, d.jobs.length, d.pooled.length], [{ left: 80, resetsAt: T_DONE }, 1, 1]);
  });

  it("a wake over the limit even without its messages loses what it must, and its own message goes whole if it then fits", () => {
    const pooled = Array.from({ length: 30 }, (_, i) => ({ threadId: `th_p${i}`, status: "completed", at: T_DONE, detail: "q".repeat(3_000) }));
    const fits = data(full(report(20_000), { pooled }));
    assert.deepEqual(fits.omitted, ["pooled"]);
    assert.equal(fits.result.lastMessage.text.length, 20_000);
    const big = data(full(report(70_000), { pooled }));
    assert.deepEqual(big.omitted, ["pooled"]);
    assert.deepEqual(big.result.lastMessageOmitted, { chars: 70_000, at: T_DONE });
    assert.equal(big.readNote, `Cut to fit the connector's size limit: omitted names what was left out; also left out (too big to send whole): result.lastMessage (70,000 characters, thread th_1). Read the thread for the rest: ${command(["th_1"])} (readReason: pooled-end-incomplete).`);
  });
});

describe("whole final reports from a CLI session's hook", () => {
  it("has no length cap of its own: 100,000 characters, and 80,000 of CJK, reach the wake whole", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-fulltext-"));
    await withHome(home, () => {
      const cjk = "測試報告".repeat(20_000);
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: report(100_000) });
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: cjk });
      const { events } = claimHookEvents("claude");
      assert.deepEqual(events.map((e) => [e.message.length, e.messageTruncated ?? false]), [[100_000, false], [80_000, false]]);
      let rec = { threadId: "th_1", backend: "claude", state: "busy", activity: { turn: 1, runStatus: "running", runStartedAt: T_DONE } };
      rec = applyHookEvent(rec, { ...events[1], id: "e1" });
      const r = buildWakeResult({ status: "completed", shellThread: {}, projection: sessionProjection(rec), runId: "th_1:turn:1" });
      assert.equal(r.lastMessage.text, cjk);
      assert.equal(wakeOf(r).readNeeded, false);
    });
  });

  it("a message too big for the event file is never sent cut: the wake leaves it out and says to read it", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-fulltext-"));
    await withHome(home, () => {
      // Control characters escape to six bytes each: 200,002 characters are 1.2 MB as JSON, past the file's 264 KiB.
      const whole = `a${String.fromCharCode(1).repeat(200_000)}b`;
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: whole });
      const [ev] = claimHookEvents("claude").events;
      assert.ok(Buffer.byteLength(JSON.stringify(ev)) <= HOOK_EVENT_MAX_BYTES);
      assert.deepEqual([ev.messageTruncated, ev.messageChars], [true, whole.length]);
      let rec = { threadId: "th_1", backend: "claude", state: "busy", activity: { turn: 1, runStatus: "running", runStartedAt: T_DONE } };
      rec = applyHookEvent(rec, { ...ev, id: "e1" });
      const r = buildWakeResult({ status: "completed", shellThread: {}, projection: sessionProjection(rec), runId: "th_1:turn:1" });
      assert.equal("lastMessage" in r, false);
      assert.equal(r.lastMessageOmitted.chars, whole.length);
      const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", result: r }).payload;
      assert.equal(wake.readReason, READ_REASONS.omitted);
      assert.equal(wake.readNote, "Message left out (too big to send whole): result.lastMessage (200,002 characters, thread th_1). Everything else in this wake is whole. To read it, run: grokbot-dispatcher read --bot CoreBot --thread th_1");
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

describe("what a wake says of a message", () => {
  it("a stalled wake's whole message is called the thread's last, not its final one", () => {
    const stalled = toWake({ status: "stalled", reason: "stalled", result: resultFor("Running the test suite now.") }).payload;
    assert.match(stalled.readNote, /^Complete: result\.lastMessage\.text is the thread's whole last message \(27 characters\)/);
  });

  it("a wake that needs no read still names a message it left out, and a message of unknown length says so", () => {
    const r = { ...resultFor("x"), lastMessage: undefined, lastMessageOmitted: { at: T_DONE } };
    const stopped = toWake({ bot: "CoreBot", threadId: "th_1", status: "interrupted", reason: "interrupted", stoppedOnPurpose: { by: "stop" }, result: r }).payload;
    assert.equal(stopped.readNeeded, false);
    assert.equal(stopped.readNote, "No read is needed: this wake holds what is needed to act, though it left out (too big to send whole): result.lastMessage (thread th_1). To read it, run: grokbot-dispatcher read --bot CoreBot --thread th_1");
    assert.deepEqual(messageFields({ text: "x".repeat(10), truncated: true }), { lastMessageOmitted: { at: null } }, "a cut that arrived is never passed on");
  });
});

describe("a run's message is carried once, and the wake still needs no read (review fixes)", () => {
  const done = (text, runId = RUN) => ({ ...resultFor(text), runId });

  it("a folded end of the wake's own run has its message in the wake's result: no second copy, no read", () => {
    const wake = toWake({ status: "idle-unsettled", reason: "idle", result: done("All done."), foldedEnds: [{ status: "completed", runId: RUN, at: T_DONE }] }).payload;
    assert.equal(wake.readNeeded, false, wake.readReason);
    const other = toWake({ status: "idle-unsettled", reason: "idle", result: done("All done."), foldedEnds: [{ status: "completed", runId: "r-other", at: T_DONE }] }).payload;
    assert.equal(other.readReason, READ_REASONS.folded, "another run's end without its message still needs one");
  });

  it("a run that completed and then paused carries its message once, on the completed end, and needs no read", async () => {
    const { lastMessage } = foldedMessage({ visibleTurnItems: [{ item: { type: "assistant_message", runId: "r1", text: "Committed.", completedAt: T_DONE } }] }, { status: "completed", runId: "r1" });
    const ends = [{ status: "completed", runId: "r1", at: T_DONE, lastMessage }, { status: "paused-low-usage", runId: "r1", at: T_DONE }];
    assert.equal(toWake({ status: "completed", reason: "completed", result: resultFor("Next."), foldedEnds: ends }).payload.readNeeded, false);
    // Carried on a later completed end of its run instead: the earlier one is told too.
    const twice = [{ status: "completed", runId: "r1", at: T_DONE }, { status: "completed", runId: "r1", at: T_DONE, lastMessage }];
    assert.equal(toWake({ status: "completed", reason: "completed", result: resultFor("Next."), foldedEnds: twice }).payload.readNeeded, false);
  });

  it("a wake whose read is another thread's names that thread, not its own", () => {
    const pooled = [{ threadId: "th_2", status: "completed", at: T_DONE, result: { reason: "completed", partial: true } }];
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", at: T_DONE, result: resultFor("Done."), pooled }).payload;
    assert.equal(wake.readNote, "Read this thread before acting: th_2 (readReason: pooled-end-incomplete).");
  });

  it("over OpenBot's limit, a plan the wake waits on approval for that goes says the plan is missing", () => {
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", awaiting: "plan-ready", at: T_DONE, result: { ...resultFor("Plan ready."), plan: { text: "測".repeat(30_000), truncated: false } } });
    assert.equal(wake.payload.readNeeded, false, "whole as built");
    const d = JSON.parse(buildBody(wake).body.toString("utf8")).data;
    assert.deepEqual([d.omitted, d.readReason], [["result.plan"], READ_REASONS.plan]);
  });
});

describe("the read a wake names (review fixes)", () => {
  it("a message over the runaway guard is left out on every connector, Grok Bot's too, never cut", async () => {
    const text = report(300_000);
    assert.ok(Buffer.byteLength(JSON.stringify(text)) > WAKE_MESSAGE_MAX_BYTES);
    const r = resultFor(text);
    assert.deepEqual(r.lastMessageOmitted, { chars: 300_000, at: T_DONE });
    const out = await sent(toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", at: T_DONE, result: r }));
    assert.equal(out.grokbot.result.lastMessageOmitted.chars, 300_000);
    assert.equal(out.grokbot.readReason, READ_REASONS.omitted);
  });

  it("more threads than one read takes get one command per that many; a pooled entry's names the carrying wake's bot", () => {
    const pooled = Array.from({ length: 60 }, (_, i) => ({ threadId: `th_${i}`, status: "completed", result: { lastMessageOmitted: { chars: 10, at: null } } }));
    const left = leftOutMessages({ bot: "CoreBot", pooled });
    const commands = left.command.split(", then ");
    assert.deepEqual(commands.map((c) => c.split("--thread").length - 1), [MAX_THREADS, 60 - MAX_THREADS]);
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", result: resultFor("Done."), pooled: pooled.slice(0, 1) }).payload;
    assert.match(wake.pooled[0].readNote, /run: grokbot-dispatcher read --bot CoreBot --thread th_0$/);
  });

  it("the wake's own message left out, with a folded end of its run, says message-omitted", () => {
    const r = { ...resultFor("x"), lastMessage: undefined, lastMessageOmitted: { chars: 90_000, at: T_DONE } };
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", result: r, foldedEnds: [{ status: "completed", runId: RUN, at: T_DONE }] }).payload;
    assert.equal(wake.readReason, READ_REASONS.omitted);
  });
});

describe("round 3 review fixes", () => {
  it("a wake over 1 MiB on any connector leaves out whole messages until it fits, its own put back first", () => {
    const pooled = Array.from({ length: 6 }, (_, i) => ({ threadId: `th_${i + 2}`, status: "completed", at: T_DONE, result: resultFor(report(200_000)) }));
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", at: T_DONE, result: resultFor(report(200_000)), pooled }).payload;
    assert.ok(Buffer.byteLength(JSON.stringify(wake)) <= WAKE_MAX_BYTES);
    assert.equal(wake.result.lastMessage.text.length, 200_000, "its own whole");
    const left = wake.pooled.filter((m) => m.result.lastMessageOmitted);
    assert.ok(left.length >= 2 && left.length < 6, String(left.length));
    assert.ok(wake.pooled.every((m) => m.result.lastMessageOmitted || m.result.lastMessage.text.length === 200_000), "never one cut");
  });

  it("a left-out message with another reason to read names that reason and its threads in the one command", () => {
    const pooled = [
      { threadId: "th_2", status: "completed", at: T_DONE, result: { reason: "completed", lastMessageOmitted: { chars: 90_000, at: T_DONE } } },
      { threadId: "th_3", status: "completed", at: T_DONE, result: { reason: "completed", partial: true } },
    ];
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", at: T_DONE, result: resultFor("Done."), pooled }).payload;
    assert.equal(wake.readNote, "Message left out (too big to send whole): pooled[0].result.lastMessage (90,000 characters, thread th_2). Read before acting (readReason: pooled-end-incomplete): run: grokbot-dispatcher read --bot CoreBot --thread th_2 --thread th_3");
  });

  it("a carried group member whose message was left out needs a read, compaction or not", () => {
    const member = { threadId: "th_2", state: "carried", status: "completed", result: { reason: "completed", compaction: true, lastMessageOmitted: { at: T_DONE } } };
    const wake = toWake({ status: "completed", reason: "completed", result: resultFor("Done."), group: { name: "g", complete: true, members: [member] } }).payload;
    assert.equal(wake.readReason, READ_REASONS.group);
  });

  it("over OpenBot's limit even without messages, a small block goes and other threads' messages are left out, not their wakes", () => {
    const pooled = Array.from({ length: 3 }, (_, i) => ({ threadId: `th_${i + 2}`, status: "completed", at: T_DONE, result: resultFor(report(25_000)) }));
    const wake = toWake({ bot: "CoreBot", threadId: "th_1", status: "completed", reason: "completed", at: T_DONE, result: resultFor("Done."), pooled, usage: { detail: "u".repeat(66_000) } });
    const d = JSON.parse(buildBody(wake).body.toString("utf8")).data;
    assert.deepEqual(d.omitted, ["usage"]);
    assert.ok(d.pooled.every((m) => m.result.reason === "completed" && m.at === T_DONE), "each pooled wake whole but for its message");
    const left = d.pooled.filter((m) => m.result.lastMessageOmitted);
    assert.equal(left.length, 1);
    assert.equal(left[0].readReason, READ_REASONS.omitted, "its own hints say so");
  });

  it("the session registry keeps a session's newest message whole, an older long one marked cut (a wake leaves it out)", () => {
    let rec = { threadId: "th_1", backend: "claude", state: "busy", activity: { turn: 1, runStatus: "running", runStartedAt: T_DONE } };
    rec = applyHookEvent(rec, { id: "e1", event: "turn-ended", at: T_DONE, message: report(40_000) });
    rec = applyHookEvent(rec, { id: "e2", event: "prompt-submitted", at: T_DONE });
    rec = applyHookEvent(rec, { id: "e3", event: "turn-ended", at: T_DONE, message: report(50_000) });
    const [older, newest] = rec.activity.messages;
    assert.deepEqual([older.truncated, older.chars, newest.text.length, newest.truncated], [true, 40_000, 50_000, undefined]);
  });
});
