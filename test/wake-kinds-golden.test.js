// Characterization (golden) tests for the wake kinds: what each status gives as its routing `reason`, its `next` hint
// and `readNeeded`, whether the per-thread wake cap exempts it, and whether each `resend` mode re-sends it while unread.
// Written against the code as it was before the wake-kind registry (lib/wake/kinds/) and kept unchanged through that
// refactor, so the registry provably changes none of it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { wakeReason } from "../lib/wake/statuses.js";
import { nextHint, wakeHints } from "../lib/wake/hints.js";
import { CAP_EXEMPT_STATUSES, createCap } from "../lib/watcher/core/cap.js";
import { createResends } from "../lib/watcher/core/resends.js";

/** Every wake status there is, the retired `user-stepped-in`, and one the code has never heard of. */
const STATUSES = [
  "completed",
  "stalled",
  "failed",
  "interrupted",
  "cancelled",
  "rolled_back",
  "question-pending",
  "approval-pending",
  "idle-unsettled",
  "job-running",
  "limit",
  "paused-low-usage",
  "auth-failing",
  "merge-result",
  "held-launch",
  "update",
  "overlap",
  "user-stepped-in",
  "not-a-status",
];

describe("wake kinds (golden): reason", () => {
  it("gives each status the same routing reason", () => {
    assert.deepEqual(Object.fromEntries(STATUSES.map((s) => [s, wakeReason(s)])), {
      completed: "completed",
      stalled: "stalled",
      failed: "error",
      interrupted: "interrupted",
      cancelled: "interrupted",
      rolled_back: "rolled-back",
      "question-pending": "question",
      "approval-pending": "approval",
      "idle-unsettled": "idle",
      "job-running": "job-running",
      limit: "limit",
      "paused-low-usage": "paused-low-usage",
      "auth-failing": "auth",
      "merge-result": "merge",
      "held-launch": "held-launch",
      "update": "update",
      overlap: "overlap",
      "user-stepped-in": "user-stepped-in",
      "not-a-status": "not-a-status",
    });
    assert.equal(wakeReason(undefined), "undefined");
    assert.equal(wakeReason(null), "null");
  });
});

describe("wake kinds (golden): next hint", () => {
  const MSG = { text: "done", truncated: false };
  /** [payload, the `next` it gives] for every branch of the hint. */
  const CASES = [
    [{ status: "completed" }, "completed: review the result"],
    [{ status: "completed", earlyEnd: true, nudged: { at: "x", runId: "r" } }, "ended-early-again: the thread stopped mid-step after a nudge; check it"],
    [{ status: "completed", earlyEnd: true }, "ended-early: the thread stopped mid-step; continue it"],
    [{ status: "completed", awaiting: "plan-ready" }, "plan-ready: approve or revise the plan"],
    [{ status: "completed", awaiting: "asked-you" }, "asked-you: reply"],
    [{ status: "completed", result: { compaction: true } }, "compacted: send the next step"],
    [{ status: "completed", merge: { outcome: "merged" } }, "merged: tell the user, launch the next task"],
    [{ status: "completed", merge: { outcome: "not-merged" } }, "completed: review the result"],
    [{ status: "completed", result: { pr: { state: "MERGED" } } }, "pr-merged: settle the thread"],
    [{ status: "completed", result: { pr: { state: "OPEN", checks: { failed: 2 } } } }, "pr-checks-failed: have the thread fix them"],
    [{ status: "completed", result: { prUrls: ["https://github.example/pr/1"] } }, "pr-ready: review and merge"],
    [{ status: "completed", result: { prUrls: [] } }, "completed: review the result"],
    [{ status: "completed", group: { name: "g" }, groupTimeout: true }, "group-timeout: act on what is done, the rest still works"],
    [{ status: "failed", group: { name: "g" }, groupTimeout: true }, "group-timeout: act on what is done, the rest still works"],
    [{ status: "completed", group: { complete: true } }, "group-done: act on every member's result"],
    [{ status: "completed", group: { complete: true }, merges: [{}] }, "group-done: act on every member's result and merge"],
    [{ status: "completed", group: { complete: true }, merges: [] }, "group-done: act on every member's result"],
    [{ status: "failed", group: { complete: true } }, "failed: inspect"],
    [{ status: "failed", stoppedOnPurpose: { by: "settle", at: "x" } }, "stopped-on-purpose: you settled this thread while the run was going; don't resend, report the outcome if it matters"],
    [{ status: "interrupted", stoppedOnPurpose: { by: "stop", at: "x" } }, "stopped-on-purpose: you stopped this thread while the run was going; don't resend"],
    [{ status: "failed" }, "failed: inspect"],
    [{ status: "interrupted" }, "interrupted: decide whether to continue"],
    [{ status: "cancelled" }, "cancelled: decide whether to continue"],
    [{ status: "interrupted", unstarted: true }, "cancelled-unstarted: resend if still wanted"],
    [{ status: "cancelled", unstarted: true }, "cancelled-unstarted: resend if still wanted"],
    [{ status: "rolled_back" }, "rolled-back: inspect"],
    [{ status: "limit", resumeMissed: true, autoResume: true, resumeAt: "R" }, "limit: auto-resume missed, resume the thread"],
    [{ status: "limit", autoResume: true, resumeAt: "R", resetAt: "S" }, "limit: wait until R"],
    [{ status: "limit", autoResume: true, resetAt: "S" }, "limit: resume after S"],
    [{ status: "limit", resetAt: "S" }, "limit: resume after S"],
    [{ status: "limit" }, "limit: decide when to resume"],
    [{ status: "paused-low-usage", resumeMissed: true, resumeAt: "R" }, "paused: resume missed, resume the thread"],
    [{ status: "paused-low-usage", resumeAt: "R", pauseWindow: "weekly", pauseAt: 2 }, "paused (weekly under 2%): resumes at R"],
    [{ status: "paused-low-usage", pauseWindow: "5-hour", pauseAt: 10 }, "paused (5-hour under 10%): resumes when usage recovers"],
    [{ status: "paused-low-usage", pauseWindow: "weekly", pauseAt: "2" }, "paused: resumes when usage recovers"],
    [{ status: "paused-low-usage", resumeAt: "R" }, "paused: resumes at R"],
    [{ status: "question-pending" }, "question: answer"],
    [{ status: "approval-pending" }, "approval: decide"],
    [{ status: "approval-pending", approval: { needs: "user" }, approvals: [{}, {}] }, "approval: the user decides in the session"],
    [{ status: "approval-pending", approvals: [{}, {}, {}] }, "approvals: decide all 3 now (approve --all --decision <d>, or approve --request <id> for each)"],
    [{ status: "approval-pending", approvals: [{}] }, "approval: decide"],
    [{ status: "stalled" }, "stalled: check the pending work"],
    [{ status: "idle-unsettled" }, "idle: settle or follow up"],
    [{ status: "job-running" }, "jobs-running: wait for the jobs"],
    [{ status: "auth-failing" }, "auth: fix the credentials"],
    [{ status: "merge-result", merges: [{}, {}], group: { name: "g1" } }, "merged: 2 PRs of group g1; tell the user, launch the next task"],
    [{ status: "merge-result", merges: [{}, {}] }, "merged: 2 PRs of group ?; tell the user, launch the next task"],
    [{ status: "merge-result", merges: [{}], merge: { outcome: "queued" } }, "merge-queued: GitHub's merge queue has it"],
    [{ status: "merge-result", merge: { outcome: "merged" } }, "merged: tell the user, launch the next task"],
    [{ status: "merge-result", merge: { outcome: "unknown" } }, "merge-unknown: check the PR with pr-status"],
    [{ status: "merge-result", merge: { outcome: "not-merged", reason: "conflict" } }, "not-merged (conflict): tell the user, fix or retry"],
    [{ status: "merge-result" }, "not-merged (unknown): tell the user, fix or retry"],
    [{ status: "held-launch", heldLaunch: { outcome: "started" } }, "held-launch-started: thread is running, wait for its completion wake"],
    [{ status: "held-launch", heldLaunch: { outcome: "failed" } }, "held-launch-failed: inspect the error and relaunch if needed"],
    [{ status: "held-launch" }, "held-launch-failed: inspect the error and relaunch if needed"],
    [{ status: "overlap" }, "overlap: give the shared lines to one of the threads and tell the other to leave them, or to build on its branch"],
    [{ status: "user-stepped-in" }, "user-stepped-in: inspect"],
    [{ status: "not-a-status" }, "not-a-status: inspect"],
    [{}, "unknown: inspect"],
    [null, "unknown: inspect"],
    [{ status: "completed", result: { lastMessage: MSG } }, "completed: review the result"],
  ];

  it("gives every branch the same hint", () => {
    for (const [payload, want] of CASES) assert.equal(nextHint(payload), want, JSON.stringify(payload));
  });

  it("puts a pooled wake's count first", () => {
    const p = { status: "failed", pooled: [{ status: "completed", threadId: "th_2" }] };
    assert.equal(wakeHints(p).next, "This wake covers 2 threads: report each one (see threads). This thread: failed: inspect");
  });
});

describe("wake kinds (golden): readNeeded", () => {
  const WHOLE = { result: { lastMessage: { text: "done", truncated: false } } };
  it("asks for the same read on each status, bare and with its last message whole", () => {
    const bare = Object.fromEntries(STATUSES.map((s) => [s, wakeHints({ status: s }).readReason ?? null]));
    assert.deepEqual(bare, {
      completed: "result-unavailable",
      stalled: "pending-work",
      failed: "result-unavailable",
      interrupted: "result-unavailable",
      cancelled: "result-unavailable",
      rolled_back: "result-unavailable",
      "question-pending": "question-incomplete",
      "approval-pending": "approval-incomplete",
      "idle-unsettled": "thread-idle",
      "job-running": "result-unavailable",
      limit: "result-unavailable",
      "paused-low-usage": "result-unavailable",
      "auth-failing": null,
      "merge-result": null,
      "held-launch": null,
      "update": null,
      overlap: null,
      "user-stepped-in": "result-unavailable",
      "not-a-status": "result-unavailable",
    });
    const whole = Object.fromEntries(STATUSES.map((s) => [s, wakeHints({ status: s, ...WHOLE }).readNeeded]));
    assert.deepEqual(whole, {
      completed: false,
      stalled: false,
      failed: false,
      interrupted: false,
      cancelled: false,
      rolled_back: false,
      "question-pending": true,
      "approval-pending": true,
      "idle-unsettled": false,
      "job-running": false,
      limit: false,
      "paused-low-usage": false,
      "auth-failing": false,
      "merge-result": false,
      "held-launch": false,
      "update": false,
      overlap: false,
      "user-stepped-in": false,
      "not-a-status": false,
    });
  });
});

describe("wake kinds (golden): cap", () => {
  it("exempts the same statuses from the per-thread wake cap", () => {
    assert.deepEqual([...CAP_EXEMPT_STATUSES].sort(), ["auth-failing", "merge-result", "update", "user-stepped-in"]);
    assert.deepEqual(
      STATUSES.filter((s) => CAP_EXEMPT_STATUSES.has(s)),
      ["auth-failing", "merge-result", "update", "user-stepped-in"],
    );
    assert.ok(Object.isFrozen(CAP_EXEMPT_STATUSES));
  });

  it("holds every other status once the thread's window is full", () => {
    const now = Date.parse("2026-10-21T07:00:00.000Z");
    const sent = [1, 2, 3].map((m) => new Date(now - m * 60_000).toISOString());
    const ctx = {
      state: { threads: {}, wakeCap: { th_1: sent } },
      log: () => {},
      liveById: new Map(),
      inFlight: new Set(),
      nowMs: () => now,
      isoNow: () => new Date(now).toISOString(),
      schedulePersist: () => {},
      wakePolicyFor: () => ({ capWakes: 3, capWindowMs: 300_000, capWindowSeconds: 300 }),
    };
    const cap = createCap(ctx);
    const held = STATUSES.filter((s) => cap.holds({ bot: "CoreBot", threadId: "th_1", key: `${s}:run_1` }, { status: s }));
    assert.deepEqual(held, STATUSES.filter((s) => !["auth-failing", "merge-result", "update", "user-stepped-in"].includes(s)));
  });
});

describe("wake kinds (golden): re-sent while unread", () => {
  const T0 = "2026-10-21T07:00:00.000Z";

  /** Whether the bot's `resend` mode plans a re-send of an unread wake of `status`, all else allowing it. */
  function resent(status, resend, payloadExtra = {}) {
    const key = `${status}:run_1`;
    const rec = { key, at: T0, sentAt: T0, outcome: "notified", status, payload: { status, at: T0, ...payloadExtra } };
    const live = { id: "th_1", status: "completed", latestRunId: "run_1" };
    const ctx = {
      deps: { post: () => Promise.resolve({ ok: true }), readConfig: () => ({}), readTracked: () => [{ bot: "CoreBot", threadId: "th_1" }], lastReadAt: () => null },
      state: { threads: { th_1: rec } },
      log: () => {},
      liveById: new Map([["th_1", live]]),
      inFlight: new Set(),
      stats: { notified: 0 },
      nowMs: () => Date.parse(T0) + 24 * 3600_000,
      isoNow: () => T0,
      takeoverOn: false,
      dryRun: false,
      limits: { limitChangeHolds: () => false },
      wakePolicyFor: () => ({ resend }),
      wakesHeld: () => false,
      stepIn: { checking: () => false },
      botMarks: new Map(),
      derive: () => ({ key }),
      cap: { holds: () => false },
    };
    return createResends(ctx).planResends([{ bot: "CoreBot", threadId: "th_1" }], {}).length === 1;
  }

  it("re-sends the same statuses under each mode", () => {
    const by = (mode) => STATUSES.filter((s) => resent(s, mode));
    assert.deepEqual(by("input-only"), ["question-pending", "approval-pending"]);
    assert.deepEqual(by("all"), STATUSES);
    assert.deepEqual(by("off"), []);
  });

  it("never re-sends an approval only the user can answer", () => {
    for (const mode of ["input-only", "all"]) assert.equal(resent("approval-pending", mode, { approval: { answerable: false } }), false, mode);
  });
});
