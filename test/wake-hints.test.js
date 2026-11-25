// Fewer wakes and fewer reads per wake: the hints every wake carries (readNeeded, next), the notices folded into the
// next wake (a compaction's end, a limit stop T3 resumes), the approval only the user can answer, and the question block.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWatcherCore, RESEND_EVERY_MS, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { NOTICE_GRACE_MS } from "../lib/watcher/core/constants.js";
import { toWake } from "../lib/wake/format.js";
import { nextHint, READ_REASONS, wakeHints, withHints } from "../lib/wake/hints.js";
import { approvalBlock, buildWakeResult, isCompactionRun, QUESTION_MAX, questionBlock } from "../lib/wake/result.js";
import { applyHookEvent, sessionProjection } from "../lib/sessions/session-feed.js";
import { claimHookEvents, HOOK_EVENT_MAX_BYTES, writeHookEvent } from "../lib/sessions/hook-events.js";
import { CLAUDE_SESSION_UUID } from "./fixtures.js";
import { withHome } from "./cli-env.js";

const T0 = "2026-10-21T07:00:00.000Z";
const T1 = "2026-10-21T08:00:00.000Z";
const MIN = 60_000;
const at = (ms) => new Date(Date.parse(T1) + ms).toISOString();
const R = (n) => `run:thread:a:ordinal:${n}`;
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
const ACT = { wakePolicy: "act", settleSeconds: 0 };
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** What a payload looks like once it goes out (lib/wake/format.js adds the hints). */
const sent = (payload) => toWake(payload).payload;

const done = (runId, endMs, extra = {}) => ({
  id: "a",
  projectId: "p",
  title: "CoreBot · work",
  status: "completed",
  latestRunId: runId,
  activeRunId: null,
  latestRunStartedAt: at(endMs - MIN),
  latestRunCompletedAt: at(endMs),
  pendingRuntimeRequest: null,
  pullRequests: [],
  ...extra,
});

/** A watcher core on a fake clock, one tracked thread; `extra` adds or replaces deps. */
function setup({ wake = ACT, projection = () => ({}), extra = {} } = {}) {
  const clock = { now: Date.parse(T1) + MIN };
  const posts = [];
  const logs = [];
  const state = { createdAt: T0, threads: {} };
  const core = createWatcherCore({
    state,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: { CoreBot: ENTRY }, wake: { CoreBot: wake } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: () => {},
    fetchResultProjection: async () => projection(),
    lastReadAt: () => null,
    ...extra,
  });
  const show = async (thread) => {
    core.applyHttpSnapshot({ threads: [thread] });
    await core.evaluate();
    await flush();
  };
  return { core, posts, logs, state, clock, show };
}

describe("wake hints: readNeeded and next", () => {
  const result = (o = {}) => ({ reason: "completed", runId: "r", lastMessage: { text: "Done.", truncated: false, chars: 5, at: T1 }, prUrls: [], branch: null, commit: null, ...o });

  it("needs no read when the run's whole final message is in the wake", () => {
    const whole = "Complete: result.lastMessage.text is the thread's whole final message (5 characters), and this wake holds everything needed to act. No read is needed.";
    assert.deepEqual(wakeHints({ status: "completed", result: result() }), { readNeeded: false, readNote: whole, next: "completed: review the result" });
    assert.deepEqual(wakeHints({ status: "completed", result: result({ prUrls: ["https://github.com/o/r/pull/9"] }) }), { readNeeded: false, readNote: whole, next: "pr-ready: review and merge" });
    assert.deepEqual(wakeHints({ status: "completed", awaiting: "asked-you", result: result() }), { readNeeded: false, readNote: whole, next: "asked-you: reply" });
    assert.equal(wakeHints({ status: "failed", result: result({ lastMessage: null, error: "boom" }) }).readNeeded, false, "a failure says why in its error");
    assert.equal(wakeHints({ status: "cancelled", unstarted: true, result: result({ lastMessage: null }) }).readNeeded, false, "a run that never started did nothing");
  });

  it("says why a read is needed, from the payload alone", () => {
    const reason = (p) => wakeHints(p).readReason;
    assert.equal(reason({ status: "completed", result: result({ lastMessage: { text: "x", truncated: true, chars: 9000 } }) }), READ_REASONS.truncated);
    assert.equal(reason({ status: "completed", result: result({ partial: true }) }), READ_REASONS.noResult);
    assert.equal(reason({ status: "completed" }), READ_REASONS.noResult);
    assert.equal(reason({ status: "completed", result: result({ lastMessage: null }) }), READ_REASONS.noMessage);
    assert.equal(reason({ status: "interrupted", result: result({ lastMessage: null }) }), READ_REASONS.noMessage);
    assert.equal(reason({ status: "completed", awaiting: "plan-ready", result: result() }), READ_REASONS.plan);
    assert.equal(reason({ status: "completed", awaiting: "plan-ready", result: result({ plan: { text: "1. do it", truncated: true } }) }), READ_REASONS.plan);
    // The plan in the result, whole: approve or revise it from the wake.
    assert.equal(reason({ status: "completed", awaiting: "plan-ready", result: result({ plan: { text: "1. do it", truncated: false } }) }), undefined);
    // A stall says what it waits on (`pendingTasks`); with the last message whole there is nothing to read.
    assert.equal(reason({ status: "stalled", result: result(), pendingTasks: [{ kind: "command", description: "npm test" }] }), undefined);
    assert.equal(reason({ status: "stalled", result: result({ lastMessage: { text: "x", truncated: true, chars: 9000 } }) }), READ_REASONS.stalled);
    assert.equal(reason({ status: "stalled", result: result({ partial: true }) }), READ_REASONS.stalled);
    assert.equal(reason({ status: "stalled" }), READ_REASONS.stalled);
    assert.equal(reason({ status: "idle-unsettled" }), READ_REASONS.idle);
    assert.equal(reason({ status: "question-pending" }), READ_REASONS.question, "no question block");
    assert.equal(reason({ status: "approval-pending", approval: { kind: "command", partial: true } }), READ_REASONS.approval);
    assert.equal(reason({ status: "approval-pending", approval: { kind: "command", detail: "rm", truncated: true } }), READ_REASONS.approval);
    for (const p of Object.values({ q: { status: "question-pending", question: { questions: [{ question: "A or B?" }] } }, a: { status: "approval-pending", approval: { kind: "command", detail: "npm test" } } })) {
      assert.equal(wakeHints(p).readNeeded, false, p.status);
    }
  });

  it("counts an earlier turn folded in as unread, but not a notice, a compaction or a run that never started", () => {
    const quiet = [
      { status: "cancelled", runId: "r1", at: T1, unstarted: true },
      { status: "completed", runId: "r2", at: T1, compaction: true },
      { status: "limit", runId: "r3", at: T1, resetAt: T1, resumeAt: T1, autoResume: true },
      { status: "paused-low-usage", runId: "r4", at: T1, resumeAt: T1 },
    ];
    assert.equal(wakeHints({ status: "completed", result: result(), foldedEnds: quiet }).readNeeded, false);
    const turn = { status: "completed", runId: "r5", at: T1 };
    assert.equal(wakeHints({ status: "completed", result: result(), foldedEnds: [...quiet, turn] }).readReason, READ_REASONS.folded);
  });

  it("counts a folded turn as unread on a question or approval wake too", () => {
    const turn = { status: "completed", runId: "r5", at: T1 };
    assert.equal(wakeHints({ status: "question-pending", question: { questions: [{ question: "A or B?" }] }, foldedEnds: [turn] }).readReason, READ_REASONS.folded);
    assert.equal(wakeHints({ status: "approval-pending", approval: { kind: "command", detail: "npm test" }, foldedEnds: [turn] }).readReason, READ_REASONS.folded);
  });

  it("derives next from the state, never from the agent's text", () => {
    assert.equal(nextHint({ status: "limit", autoResume: true, resumeAt: "2026-10-21T13:00:00.000Z" }), "limit: wait until 2026-10-21T13:00:00.000Z");
    assert.equal(nextHint({ status: "limit", autoResume: false, resetAt: "2026-10-21T13:00:00.000Z" }), "limit: resume after 2026-10-21T13:00:00.000Z");
    assert.equal(nextHint({ status: "limit", resumeMissed: true, autoResume: true, resumeAt: T1 }), "limit: auto-resume missed, resume the thread");
    assert.equal(nextHint({ status: "question-pending" }), "question: answer");
    assert.equal(nextHint({ status: "approval-pending", approval: { needs: "bot" } }), "approval: decide");
    assert.equal(nextHint({ status: "approval-pending", approval: { needs: "user" } }), "approval: the user decides in the session");
    assert.equal(nextHint({ status: "failed" }), "failed: inspect");
    assert.equal(nextHint({ status: "paused-low-usage", resumeAt: T1 }), `paused: resumes at ${T1}`);
    assert.equal(nextHint({ status: "completed", awaiting: "plan-ready", result: result({ lastMessage: { text: "Shall I go on?" } }) }), "plan-ready: approve or revise the plan");
    assert.equal(nextHint({ status: "auth-failing" }), "auth: fix the credentials");
  });

  it("is on every wake that goes out, recomputed for a payload carried over from an earlier one", () => {
    const stale = { status: "completed", result: result({ lastMessage: { text: "x", truncated: true } }), readNeeded: false, next: "old" };
    assert.deepEqual(withHints(stale).readNeeded, true);
    assert.equal(withHints(stale).next, "completed: review the result");
    assert.equal(sent({ status: "question-pending" }).next, "question: answer");
  });

  it("starts a wake that carries pooled wakes with every thread it covers, and drops the list once none is carried", () => {
    const own = { threadId: "th_b", title: "Part B", status: "completed", result: result({ lastMessage: { text: "B done" } }) };
    const pooled = [
      { threadId: "th_a", title: "Part A", status: "failed", result: result({ error: "boom" }) },
      { threadId: "th_c", title: "Part C", status: "question-pending", question: { questions: [{ question: "Which?" }] } },
    ];
    const wake = toWake({ ...own, pooled }).payload;
    assert.deepEqual(Object.keys(wake).slice(0, 2), ["threads", "next"], "the list and what to do with it come first");
    assert.equal(wake.next, "This wake covers 3 threads: report each one (see threads). This thread: completed: review the result");
    assert.deepEqual(wake.threads, [
      { threadId: "th_b", title: "Part B", status: "completed", next: "completed: review the result" },
      { threadId: "th_a", title: "Part A", status: "failed", next: "failed: inspect" },
      { threadId: "th_c", title: "Part C", status: "question-pending", next: "question: answer" },
    ]);
    assert.deepEqual(wake.pooled.map((p) => p.threadId), ["th_a", "th_c"], "pooled is unchanged, each whole with its hints");
    assert.equal(wake.pooled[1].next, "question: answer");
    // A re-send carries no pooled wakes (the record drops them): the stale list goes too.
    const { pooled: _p, ...resent } = wake;
    const again = withHints(resent);
    assert.equal(again.threads, undefined);
    assert.equal(again.next, "completed: review the result");
    assert.equal(withHints(own).threads, undefined, "a wake about one thread has no list");
  });
});

describe("wake hints: the result and request blocks", () => {
  it("marks a run that only compacted the thread, not one the provider compacted mid-turn", () => {
    const projection = {
      turnItems: [
        { type: "compaction", runId: R(2) },
        { type: "compaction", runId: R(3) },
        { type: "assistant_message", runId: R(3), text: "Went on after compacting." },
      ],
    };
    assert.equal(isCompactionRun(projection, R(2)), true);
    assert.equal(isCompactionRun(projection, R(3)), false);
    assert.equal(isCompactionRun(null, R(2)), false);
    assert.equal(buildWakeResult({ status: "completed", shellThread: {}, projection, runId: R(2) }).compaction, true);
  });

  it("leaves out a message a session backend cut before it reached the watcher, never sending it cut", () => {
    let rec = { threadId: "th_1", backend: "claude", state: "busy", activity: { turn: 1, runStatus: "running", runStartedAt: T0 } };
    rec = applyHookEvent(rec, { id: "e1", event: "turn-ended", at: T1, message: "a".repeat(100), messageTruncated: true, messageChars: 5000 });
    const r = buildWakeResult({ status: "completed", shellThread: {}, projection: sessionProjection(rec), runId: "th_1:turn:1" });
    assert.equal("lastMessage" in r, false);
    assert.deepEqual(r.lastMessageOmitted, { chars: 5000, at: T1 });
    assert.equal(sent({ status: "completed", result: r }).readReason, READ_REASONS.omitted);
  });

  it("the hook command keeps a long message whole and marks only one too big for its file", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-hints-"));
    await withHome(home, () => {
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: "Done." });
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: "word ".repeat(40_000) });
      writeHookEvent({ backend: "claude", event: "turn-ended", sessionId: CLAUDE_SESSION_UUID, message: "w".repeat(HOOK_EVENT_MAX_BYTES) });
      const events = claimHookEvents("claude").events;
      assert.deepEqual(events.map((e) => e.messageTruncated ?? false), [false, false, true]);
    });
  });

  it("says who decides an approval, and where the user answers it", () => {
    const projection = {
      runtimeRequests: [{ id: "req_1", kind: "command", status: "pending", answerIn: "claude attach 1a2b" }],
      turnItems: [{ type: "approval_request", requestId: "req_1", prompt: "npm test" }],
    };
    const bot = approvalBlock({ projection, requestId: "req_1" });
    assert.equal(bot.needs, "bot");
    assert.deepEqual(bot.decisions, ["accept", "acceptForSession", "decline", "cancel"], "as read lists them");
    const offered = { ...projection, turnItems: [{ ...projection.turnItems[0], options: [{ decision: "accept" }, { decision: "decline" }] }] };
    assert.deepEqual(approvalBlock({ projection: offered, requestId: "req_1" }).decisions, ["accept", "decline"]);
    assert.equal(bot.answerable, true);
    assert.equal("answerIn" in bot, false, "only for an approval the user answers");
    const user = approvalBlock({ projection, requestId: "req_1", answerable: false });
    assert.deepEqual([user.needs, user.answerable, user.answerIn], ["user", false, "claude attach 1a2b"]);
    assert.equal("decisions" in user, false, "the bot gives none");
    const notResumable = { ...projection, runtimeRequests: [{ ...projection.runtimeRequests[0], responseCapability: { type: "not_resumable" } }] };
    assert.equal(approvalBlock({ projection: notResumable, requestId: "req_1" }).needs, "user");
    const long = { ...projection, turnItems: [{ type: "approval_request", requestId: "req_1", prompt: "x ".repeat(400) }] };
    assert.equal(approvalBlock({ projection: long, requestId: "req_1" }).truncated, true);
  });

  it("keeps what each question option means, not only its label", () => {
    const projection = {
      turnItems: [{ type: "user_input_request", requestId: "q1", questions: [{ question: "Which deployment?", options: [{ label: "A", description: "Production" }, { label: "B", description: "Staging" }] }] }],
    };
    assert.deepEqual(questionBlock({ projection, requestId: "q1" }).questions[0].options, [
      { label: "A", description: "Production" },
      { label: "B", description: "Staging" },
    ]);
  });

  it("shows the command an approval is about when its prompt is generic", () => {
    const projection = {
      runtimeRequests: [{ id: "req_1", kind: "command", status: "pending", nativeRequestRef: { nativeId: "toolu_1" } }],
      turnItems: [
        { type: "command_execution", nativeItemRef: { nativeId: "toolu_1" }, input: "rm -rf build" },
        { type: "approval_request", requestId: "req_1", prompt: "Allow this command?" },
      ],
    };
    const block = approvalBlock({ projection, requestId: "req_1" });
    assert.equal(block.detail, "Allow this command? | rm -rf build");
    assert.equal(sent({ status: "approval-pending", approval: block }).readNeeded, false);
    const same = { ...projection, turnItems: [projection.turnItems[0], { type: "approval_request", requestId: "req_1", prompt: "Run rm -rf build" }] };
    assert.equal(approvalBlock({ projection: same, requestId: "req_1" }).detail, "Run rm -rf build", "not repeated when the prompt says it");
  });

  it("carries the questions a question wake asks, redacted and bounded", () => {
    const projection = {
      runtimeRequests: [{ id: "q1", kind: "user_input", status: "pending" }],
      turnItems: [
        {
          type: "user_input_request",
          requestId: "q1",
          questions: [{ id: "pick", header: "Branch", question: "Which base, token=abcdefghijklmnopqrstuvwxyz0123456789?", options: [{ label: "main" }, { label: "next" }], multiSelect: false }],
        },
      ],
    };
    const block = questionBlock({ projection, requestId: "q1" });
    assert.deepEqual(block.questions[0].options, [{ label: "main" }, { label: "next" }]);
    assert.equal(block.questions[0].id, "pick");
    assert.equal(block.questions[0].question.includes("abcdefghijklmnopqrstuvwxyz0123456789"), false, "no secret in the wake");
    assert.equal(block.partial, undefined);
    assert.deepEqual(questionBlock({ projection: null, requestId: "q1" }), { questions: [], partial: true });
    const many = { ...projection, turnItems: [{ ...projection.turnItems[0], questions: Array.from({ length: QUESTION_MAX + 2 }, (_, i) => ({ question: `Q${i}?` })) }] };
    assert.equal(questionBlock({ projection: many, requestId: "q1" }).truncated, true);
  });

  it("a question wake goes out with its questions and needs no read", async () => {
    const projection = () => ({
      runtimeRequests: [{ id: "q1", kind: "user_input", status: "pending" }],
      turnItems: [{ type: "user_input_request", requestId: "q1", questions: [{ id: "go", question: "Merge now?", options: [{ label: "yes" }, { label: "no" }] }] }],
    });
    const t = setup({ projection });
    await t.show(done(R(1), 0, { status: "running", activeRunId: R(1), latestRunCompletedAt: null, pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: at(0) } }));
    assert.equal(t.posts.length, 1);
    const wake = sent(t.posts[0]);
    assert.deepEqual(wake.question.questions, [{ id: "go", question: "Merge now?", options: [{ label: "yes" }, { label: "no" }] }]);
    assert.equal(wake.readNeeded, false);
    assert.equal(wake.next, "question: answer");
  });
});

describe("wake folding: a compaction's end", () => {
  /** Run 1 and run 3 say something; run 2 only compacted (a `/compact` the bot sent). */
  const projection = () => ({
    visibleTurnItems: [
      { item: { type: "assistant_message", runId: R(1), text: "Opened the PR.", completedAt: at(0) } },
      { item: { type: "assistant_message", runId: R(3), text: "Rebased it.", completedAt: at(20 * MIN) } },
    ],
    turnItems: [{ type: "compaction", runId: R(2), status: "completed" }],
  });

  it("wakes nobody, and the thread's next wake lists it", async () => {
    const t = setup({ projection });
    await t.show(done(R(1), 0));
    await t.show(done(R(2), 10 * MIN));
    assert.deepEqual(t.posts.map((p) => p.result.runId), [R(1)], "no wake for the compaction");
    assert.equal(t.state.threads.a.outcome, "folded");
    assert.equal(t.logs.find((l) => l.event === "wake-folded")?.reason, "compaction");
    // Nothing else sends it later either (no unwoken stall, no re-send).
    t.clock.now += 3 * 60 * MIN;
    await t.show(done(R(2), 10 * MIN));
    assert.equal(t.posts.length, 1);
    await t.show(done(R(3), 20 * MIN));
    assert.equal(t.posts.length, 2);
    const wake = sent(t.posts[1]);
    assert.equal(wake.result.runId, R(3));
    assert.deepEqual(wake.foldedEnds, [{ status: "completed", runId: R(2), at: at(10 * MIN), compaction: true }]);
    assert.equal(wake.readNeeded, false, "a compaction carries nothing to read");
  });

  it("still wakes a bot whose policy is `all`", async () => {
    const t = setup({ projection, wake: { wakePolicy: "all" } });
    await t.show(done(R(1), 0));
    await t.show(done(R(2), 10 * MIN));
    assert.deepEqual(t.posts.map((p) => p.result.runId), [R(1), R(2)]);
    assert.equal(sent(t.posts[1]).next, "compacted: send the next step");
  });
});

describe("wake folding: a limit stop T3 resumes by itself", () => {
  const RESET = at(3 * 60 * MIN);
  const limited = (extra = {}) =>
    done(R(1), 0, { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: RESET, lastError: "You've hit your limit", limitRecovery: { autoResume: true, runId: R(1), resetAt: RESET }, ...extra });
  const projection = () => ({ visibleTurnItems: [{ item: { type: "assistant_message", runId: R(2), text: "Carried on and finished.", completedAt: at(4 * 60 * MIN) } }] });

  it("is folded into the resumed run's wake", async () => {
    const t = setup({ projection });
    await t.show(limited());
    assert.equal(t.posts.length, 0, "no wake: T3 resumes it at the reset");
    assert.equal(t.state.threads.a.outcome, "folded");
    assert.equal(t.state.threads.a.wakeBy, new Date(Date.parse(RESET) + NOTICE_GRACE_MS).toISOString());
    t.clock.now = Date.parse(RESET) + MIN;
    await t.show(done(R(2), 4 * 60 * MIN));
    assert.equal(t.posts.length, 1);
    const wake = sent(t.posts[0]);
    assert.equal(wake.status, "completed");
    assert.deepEqual(wake.foldedEnds, [{ status: "limit", runId: R(1), at: at(0), resetAt: RESET, resumeAt: RESET, autoResume: true }]);
    assert.equal(wake.readNeeded, false);
  });

  it("goes out after all, once, when the resume never came", async () => {
    const t = setup({ projection });
    await t.show(limited());
    t.clock.now = Date.parse(RESET) + NOTICE_GRACE_MS - MIN;
    await t.show(limited());
    assert.equal(t.posts.length, 0, "not before the grace has passed");
    t.clock.now = Date.parse(RESET) + NOTICE_GRACE_MS + MIN;
    await t.show(limited());
    await t.show(limited());
    assert.equal(t.posts.length, 1);
    const wake = sent(t.posts[0]);
    assert.equal(wake.status, "limit");
    assert.equal(wake.resumeMissed, true);
    assert.equal(wake.next, "limit: auto-resume missed, resume the thread");
    assert.equal(t.state.threads.a.outcome, "notified");
  });

  it("goes out at once when its resume is turned off before the reset", async () => {
    const t = setup({ projection });
    await t.show(limited());
    assert.equal(t.posts.length, 0);
    t.clock.now += 30 * MIN;
    // The recovery is turned off (the bot's `auto-resume --off`, or the user in T3).
    await t.show(limited({ limitRecovery: { autoResume: false, runId: R(1), resetAt: RESET } }));
    assert.equal(t.posts.length, 1);
    const wake = sent(t.posts[0]);
    assert.equal(wake.status, "limit");
    assert.equal(wake.autoResume, false);
    assert.equal(wake.resumeMissed, undefined);
    assert.equal(wake.next, `limit: resume after ${RESET}`);
    await t.show(limited({ limitRecovery: { autoResume: false, runId: R(1), resetAt: RESET } }));
    assert.equal(t.posts.length, 1, "once");
  });

  it("wakes at once when nothing will resume it", async () => {
    const t = setup({ projection });
    await t.show(limited({ limitRecovery: null }));
    assert.equal(t.posts.length, 1);
    const wake = sent(t.posts[0]);
    assert.equal(wake.autoResume, false);
    assert.equal(wake.next, `limit: resume after ${RESET}`);
  });
});

describe("approvals only the user can answer", () => {
  const waiting = (id = "req_1") => done(R(1), 0, { status: "running", activeRunId: R(1), latestRunCompletedAt: null, pendingRuntimeRequest: { id, kind: "command", createdAt: at(0) } });
  const projection = () => ({
    runtimeRequests: [{ id: "req_1", kind: "command", status: "pending", answerIn: "claude attach 1a2b" }],
    turnItems: [{ type: "approval_request", requestId: "req_1", prompt: "npm install left-pad" }],
  });

  it("wakes once, marked for the user, and is never re-sent while it waits", async () => {
    const t = setup({ projection, wake: { wakePolicy: "all" }, extra: { answersRequests: false } });
    await t.show(waiting());
    assert.equal(t.posts.length, 1);
    const wake = sent(t.posts[0]);
    assert.deepEqual([wake.approval.needs, wake.approval.answerable, wake.approval.answerIn], ["user", false, "claude attach 1a2b"]);
    assert.equal(wake.next, "approval: the user decides in the session");
    for (let i = 0; i < 4; i++) {
      t.clock.now += RESEND_FIRST_MS + RESEND_EVERY_MS;
      await t.show(waiting());
    }
    assert.equal(t.posts.length, 1, "not re-sent, even under resend: all");
  });

  it("is not re-sent when it comes back as the thread's state after another request (a duplicate record)", async () => {
    const t = setup({
      projection: () => ({
        runtimeRequests: [{ id: "req_1", kind: "command", status: "pending", responseCapability: { type: "not_resumable" } }],
        turnItems: [{ type: "approval_request", requestId: "req_1", prompt: "npm install left-pad" }],
      }),
      wake: { wakePolicy: "all" },
    });
    await t.show(waiting("req_1"));
    assert.equal(t.posts[0].approval.needs, "user");
    await t.show(waiting("req_2"));
    await t.show(waiting("req_1"));
    assert.equal(t.state.threads.a.outcome, "duplicate");
    for (let i = 0; i < 3; i++) {
      t.clock.now += RESEND_FIRST_MS + RESEND_EVERY_MS;
      await t.show(waiting("req_1"));
    }
    assert.deepEqual(t.posts.map((p) => p.resend), [undefined, undefined], "req_1 once and req_2 once, no re-send of req_1");
  });

  it("one the bot can answer is still re-sent while unread", async () => {
    const t = setup({ projection, extra: { answersRequests: true } });
    await t.show(waiting());
    t.clock.now += RESEND_FIRST_MS + MIN;
    await t.show(waiting());
    assert.deepEqual(t.posts.map((p) => [p.approval.needs, p.resend]), [["bot", undefined], ["bot", 1]]);
  });

  it("a Claude Code session's approvals each get their own id, even with the same text, and carry where to answer", () => {
    let rec = { threadId: "th_1", backend: "claude", state: "busy", open: "claude attach 1a2b", activity: { turn: 1, runStatus: "running", runStartedAt: T0 } };
    const ask = (id, detail = "Edit src/app.js") => (rec = applyHookEvent(rec, { id, event: "approval-requested", at: T1, approval: { kind: "file-change", detail } }));
    ask("e1");
    const first = rec.activity.approval.id;
    ask("e1");
    assert.equal(rec.activity.approval.id, first, "one hook event applied twice is one request");
    // Approved in the session, then the same file edited again before anything saw the turn go on: a new request.
    ask("e2");
    assert.notEqual(rec.activity.approval.id, first);
    assert.equal(sessionProjection(rec).runtimeRequests[0].answerIn, "claude attach 1a2b");
  });
});
