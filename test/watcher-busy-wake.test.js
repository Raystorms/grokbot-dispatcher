// A busy thread is never woken: a follow-up T3 queued and cancelled before it started is no wake of its own,
// and a run end the thread moved past before the POST is dropped. Real ends, questions and approvals still wake.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { deriveNotifyState, isUnstartedEnd } from "../lib/wake/derive.js";
import { messageAfter, planNotifications } from "../lib/watcher/core/planning.js";
import { isBusy } from "../lib/wake/run-status.js";
import { THREAD_ID } from "./fixtures.js";

const run = (n) => `run:${THREAD_ID}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "review", childThreadId: "thread:delegated-task:x" };

const shell = (o = {}) => ({
  id: THREAD_ID,
  projectId: "proj_1",
  title: "T",
  status: "completed",
  latestRunId: run(1),
  activeRunId: null,
  latestRunRequestedAt: "2026-10-23T08:59:00.000Z",
  latestRunStartedAt: "2026-10-23T09:00:00.000Z",
  latestRunCompletedAt: "2026-10-23T09:01:00.000Z",
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...o,
});

/** Core with fakes on a fake clock. `env.runs` is the projection's run list; `env.resultGate` holds the result read. */
function setup({ now = "2026-10-23T09:00:00.000Z", wakePolicy = "all" } = {}) {
  const clock = { now: Date.parse(now) };
  const posts = [];
  const logs = [];
  const timers = [];
  const env = { runs: [], resultGate: null, fetchFails: 0 };
  const state = { createdAt: "2026-10-23T06:00:00.000Z", threads: {} };
  const core = createWatcherCore({
    // `all` by default here: every end at once, every unread wake re-sent (as before wake policies).
    wakeDefaults: { wakePolicy },
    state,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: THREAD_ID }],
    readConfig: () => ({ bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" } } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchProjection: async () => {
      if (env.fetchFails > 0) {
        env.fetchFails--;
        throw new Error("ws down");
      }
      return { runs: env.runs, messages: [] };
    },
    fetchResultProjection: async () => {
      if (env.resultGate) await env.resultGate;
      return { runs: env.runs, visibleTurnItems: [] };
    },
    readSent: () => ({ messages: new Map(), requests: new Map() }),
    readTakeovers: () => ({ threads: {} }),
    updateTakeover: () => null,
  });
  let seq = 1;
  const nextSeq = () => ++seq;
  /** The shell as T3 shows it at `iso`, then a pass (and any timers due). */
  const show = async (iso, thread) => {
    clock.now = Date.parse(iso);
    core.applyStreamValues([{ kind: "thread.updated", sequence: nextSeq(), thread }]);
    for (let i = 0; i < 3; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= clock.now) t.fn();
        else timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  return { core, posts, logs, env, state, clock, show, nextSeq };
}

describe("busy thread: the planner", () => {
  const busyCancel = shell({ status: "cancelled", latestRunId: run(3), activeRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:19:18.699Z" });

  it("a latest run that ended while an earlier one still runs is no state of its own", () => {
    assert.equal(deriveNotifyState(busyCancel, Date.parse("2026-10-23T09:19:20Z")), null);
    // A question in the run still going gets through.
    const asking = { ...busyCancel, pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: "2026-10-23T09:20:00Z" } };
    assert.equal(deriveNotifyState(asking, Date.parse("2026-10-23T09:20:01Z"))?.status, "question-pending");
    const approving = { ...busyCancel, pendingRuntimeRequest: { id: "a1", kind: "command", createdAt: "2026-10-23T09:20:00Z" } };
    assert.equal(deriveNotifyState(approving, Date.parse("2026-10-23T09:20:01Z"))?.status, "approval-pending");
  });

  const plan = (live, prev, extra = {}) =>
    planNotifications({
      tracked: [{ bot: "CoreBot", threadId: THREAD_ID }],
      liveById: new Map([[THREAD_ID, live]]),
      state: { threads: prev ? { [THREAD_ID]: prev } : {} },
      baseline: false,
      notBefore: "2026-10-23T00:00:00Z",
      isConfigured: () => true,
      nowIso: "2026-10-23T09:30:00.000Z",
      ...extra,
    });
  const idleCancel = shell({ status: "cancelled", latestRunId: run(3), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:29:00.000Z" });
  const woken = { bot: "CoreBot", key: `completed:${run(2)}`, status: "completed", at: "2026-10-23T09:20:00.000Z", outcome: "notified" };

  it("a run still working behind the latest one (T3's activityRunStatus) is busy, though the latest ended", () => {
    assert.equal(isBusy(shell()), false);
    for (const s of ["preparing", "starting", "running", "waiting"]) assert.equal(isBusy(shell({ activityRunStatus: s })), true, s);
    for (const s of ["completed", "failed", null]) assert.equal(isBusy(shell({ activityRunStatus: s })), false, String(s));
    // The planner agrees: no wake for the latest end while that run goes on (it isn't planned and dropped on every pass).
    const now = Date.parse("2026-10-23T09:30:00.000Z");
    assert.equal(deriveNotifyState(shell({ activityRunStatus: "running" }), now), null);
    assert.equal(deriveNotifyState(shell(), now)?.status, "completed");
  });

  it("a run T3 started from a background wake is no message written after a wake (messageAfter)", () => {
    const prev = { at: "2026-10-23T09:20:00.000Z" };
    const bumped = { latestUserAuthoredMessageAt: "2026-10-23T09:00:00.000Z", latestUserMessageAt: "2026-10-23T09:25:00.000Z" };
    assert.equal(messageAfter(bumped, prev), false);
    assert.equal(messageAfter({ ...bumped, latestUserAuthoredMessageAt: "2026-10-23T09:24:00.000Z" }, prev), true);
    assert.equal(messageAfter({ latestUserMessageAt: "2026-10-23T09:25:00.000Z" }, prev), true, "a shell without the field: as before");
  });

  it("the busy shape plans nothing", () => {
    const { send, record } = plan(busyCancel, null);
    assert.deepEqual([send, record], [[], {}]);
  });

  it("an unstarted cancel after the bot was woken for the run before it is folded into that record, not sent", () => {
    assert.equal(isUnstartedEnd(idleCancel), true);
    const sent = { ...woken, payload: { status: "completed" }, sentAt: woken.at };
    const { send, record } = plan(idleCancel, sent);
    assert.deepEqual(send, []);
    // The completion's record stands for the cancel too, and keeps what its re-sends need.
    assert.deepEqual(record[THREAD_ID], { ...sent, covers: `cancelled:${run(3)}` });
    // An interrupted one the same.
    assert.equal(plan({ ...idleCancel, status: "interrupted" }, woken).send.length, 0);
  });

  it("also while an earlier run's end is still to be looked up (that end is the wake)", () => {
    const { send, record } = plan(idleCancel, null, { endPending: () => "started" });
    assert.deepEqual(send, []);
    assert.equal(record[THREAD_ID].outcome, "unstarted");
    // Only queued runs before it, start unknown: nothing is decided yet.
    assert.deepEqual(plan(idleCancel, null, { endPending: () => "unknown" }), { send: [], record: {} });
  });

  it("still sent when nothing told the bot the turn before it ended (its only sign)", () => {
    // The run before (2) has no decided wake: the record is an older run's, or a held one.
    assert.equal(plan(idleCancel, { ...woken, key: `completed:${run(1)}` }).send.length, 1);
    assert.equal(plan(idleCancel, { ...woken, outcome: "delegated-pending" }).send.length, 1);
    assert.equal(plan(idleCancel, null).send.length, 1);
  });

  it("a run that failed before it started, or one cancelled after it started, still wakes", () => {
    assert.equal(plan({ ...idleCancel, status: "failed" }, woken).send.length, 1);
    assert.equal(plan({ ...idleCancel, latestRunStartedAt: "2026-10-23T09:28:00.000Z" }, woken).send.length, 1);
  });
});

describe("busy thread: replay of a long run with delegated tasks (trace of 10-23 09:14-09:42)", () => {
  // Run 2 ran 09:02-09:41. Three delegated tasks ended while it ran (09:17, 09:25, 09:30); each time T3 queued a
  // delegated-completion run (3, 4, 5) and cancelled it before it started, as run 2 took the result itself. The
  // shells showed the task only while run 2 was also the latest run. Before the fix the bot got three
  // `cancelled` wakes while run 2 still had 10-25 minutes to go, then the completion: four wakes.
  const running = (o) => shell({ status: "running", latestRunId: run(2), activeRunId: run(2), latestRunRequestedAt: "2026-10-23T09:02:03.543Z", latestRunStartedAt: "2026-10-23T09:02:03.556Z", latestRunCompletedAt: null, ...o });
  const queued = (n, requestedAt) => ({ status: "queued", latestRunId: run(n), activeRunId: run(2), latestRunRequestedAt: requestedAt, latestRunStartedAt: null, latestRunCompletedAt: null, pendingBackgroundTasks: [] });
  const cancelled = (n, requestedAt, completedAt) => ({ status: "cancelled", latestRunId: run(n), activeRunId: run(2), latestRunRequestedAt: requestedAt, latestRunStartedAt: null, latestRunCompletedAt: completedAt });
  const cancelledRuns = [
    { id: run(3), status: "cancelled", startedAt: null, completedAt: "2026-10-23T09:19:18.699Z" },
    { id: run(4), status: "cancelled", startedAt: null, completedAt: "2026-10-23T09:26:40.973Z" },
    { id: run(5), status: "cancelled", startedAt: null, completedAt: "2026-10-23T09:32:18.512Z" },
  ];

  async function replay(s, { question = false } = {}) {
    s.env.runs = [{ id: run(2), status: "running", startedAt: "2026-10-23T09:02:03.556Z", completedAt: null }];
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [running()] });
    await s.core.evaluate();
    await s.show("2026-10-23T09:14:28.601Z", running({ pendingBackgroundTasks: [SUBAGENT] }));
    await s.show("2026-10-23T09:17:52.837Z", running(queued(3, "2026-10-23T09:17:52.837Z")));
    await s.show("2026-10-23T09:19:18.699Z", running(cancelled(3, "2026-10-23T09:17:52.837Z", "2026-10-23T09:19:18.699Z")));
    if (question) {
      const ask = { id: "q1", kind: "user_input", createdAt: "2026-10-23T09:24:00.000Z" };
      const asking = running({ ...cancelled(3, "2026-10-23T09:17:52.837Z", "2026-10-23T09:19:18.699Z"), pendingRuntimeRequest: ask });
      await s.show("2026-10-23T09:24:00.000Z", asking);
      await s.show("2026-10-23T09:24:30.000Z", { ...asking, pendingRuntimeRequest: null });
    }
    await s.show("2026-10-23T09:25:48.970Z", running(queued(4, "2026-10-23T09:25:48.970Z")));
    await s.show("2026-10-23T09:26:40.973Z", running(cancelled(4, "2026-10-23T09:25:48.970Z", "2026-10-23T09:26:40.973Z")));
    await s.show("2026-10-23T09:30:55.729Z", running(queued(5, "2026-10-23T09:30:55.729Z")));
    await s.show("2026-10-23T09:32:18.512Z", running(cancelled(5, "2026-10-23T09:30:55.729Z", "2026-10-23T09:32:18.512Z")));
    assert.deepEqual(
      s.posts.filter((p) => p.status !== "question-pending"),
      [],
      "nothing while run 2 runs",
    );
    // Run 2 completes: nothing shows as running, and the latest run is still cancelled 5.
    s.env.runs = [{ id: run(2), status: "completed", startedAt: "2026-10-23T09:02:03.556Z", completedAt: "2026-10-23T09:41:35.812Z" }, ...cancelledRuns];
    await s.show("2026-10-23T09:41:35.812Z", { ...running(cancelled(5, "2026-10-23T09:30:55.729Z", "2026-10-23T09:32:18.512Z")), activeRunId: null });
    await s.show("2026-10-23T09:42:00.000Z", { ...running(cancelled(5, "2026-10-23T09:30:55.729Z", "2026-10-23T09:32:18.512Z")), activeRunId: null });
  }

  it("wakes the bot once, for run 2's completion, instead of four times", async () => {
    const s = setup();
    await replay(s);
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.at]),
      [["completed", "2026-10-23T09:41:35.812Z"]],
    );
    assert.equal(s.state.threads[THREAD_ID].key, `completed:${run(2)}`);
    assert.equal(s.state.threads[THREAD_ID].covers, `cancelled:${run(5)}`);
    // Nothing more goes out later (no stall, no unwoken stall, no cancel).
    await s.show("2026-10-23T10:30:00.000Z", { ...running(cancelled(5, "2026-10-23T09:30:55.729Z", "2026-10-23T09:32:18.512Z")), activeRunId: null });
    assert.equal(s.posts.filter((p) => !p.resend).length, 1);
  });

  it("under the act policy too, once run 2's end has settled", async () => {
    const s = setup({ wakePolicy: "act" });
    await replay(s);
    assert.deepEqual(s.posts, [], "run 2's end waits out the settle window");
    await s.show("2026-10-23T09:42:30.000Z", { ...running(cancelled(5, "2026-10-23T09:30:55.729Z", "2026-10-23T09:32:18.512Z")), activeRunId: null });
    assert.deepEqual(s.posts.map((p) => [p.status, p.at]), [["completed", "2026-10-23T09:41:35.812Z"]]);
  });

  it("a question asked in run 2 meanwhile still wakes", async () => {
    const s = setup();
    await replay(s, { question: true });
    assert.deepEqual(s.posts.map((p) => p.status), ["question-pending", "completed"]);
  });
});

describe("busy thread: delivery", () => {
  it("a completion whose thread starts its next run before the POST is dropped (skip-moved-on); the next end wakes", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", activeRunId: run(1), latestRunCompletedAt: null })] });
    await s.core.evaluate();
    let release;
    s.env.resultGate = new Promise((r) => (release = r));
    // Run 1 completes; its wake reads the result block while T3 starts the queued run 2 about 1 s later.
    s.clock.now = Date.parse("2026-10-23T09:01:00.000Z");
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: s.nextSeq(), thread: shell() }]);
    await flush();
    s.core.applyStreamValues([
      { kind: "thread.updated", sequence: s.nextSeq(), thread: shell({ status: "running", latestRunId: run(2), activeRunId: run(2), latestRunStartedAt: "2026-10-23T09:01:01.000Z", latestRunCompletedAt: null }) },
    ]);
    s.env.resultGate = null;
    release();
    await flush();
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "skip-moved-on" && l.status === "completed" && l.now === "running"));
    await s.show("2026-10-23T09:05:00.000Z", shell({ latestRunId: run(2), latestRunStartedAt: "2026-10-23T09:01:01.000Z", latestRunCompletedAt: "2026-10-23T09:05:00.000Z" }));
    assert.deepEqual(s.posts.map((p) => [p.status, p.at]), [["completed", "2026-10-23T09:05:00.000Z"]]);
  });

  it("a completion the thread is still at goes out as before", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", activeRunId: run(1), latestRunCompletedAt: null })] });
    await s.core.evaluate();
    await s.show("2026-10-23T09:01:00.000Z", shell());
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
  });
});

describe("busy thread: review regressions", () => {
  it("a completion whose follow-ups are only queued (then cancelled unstarted) still wakes, once", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", activeRunId: run(1), latestRunCompletedAt: null })] });
    await s.core.evaluate();
    s.env.runs = [{ id: run(1), status: "running", startedAt: "2026-10-23T09:00:00.000Z" }];
    let release;
    s.env.resultGate = new Promise((r) => (release = r));
    // Run 1 completes; while its wake reads the result block, follow-up 2 is queued (not started).
    s.clock.now = Date.parse("2026-10-23T09:01:00.000Z");
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: s.nextSeq(), thread: shell() }]);
    await flush();
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: s.nextSeq(), thread: shell({ status: "queued", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: null }) }]);
    s.env.resultGate = null;
    release();
    await flush();
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"], "a queued follow-up is not moving on");
    // Follow-up 3 is queued behind 2 (2 drops out of view, still queued), then 3 and 2 are cancelled unstarted.
    s.env.runs = [
      { id: run(1), status: "completed", startedAt: "2026-10-23T09:00:00.000Z", completedAt: "2026-10-23T09:01:00.000Z" },
      { id: run(2), status: "queued", startedAt: null },
    ];
    await s.show("2026-10-23T09:01:10.000Z", shell({ status: "queued", latestRunId: run(3), latestRunStartedAt: null, latestRunCompletedAt: null }));
    await s.show("2026-10-23T09:02:00.000Z", shell({ status: "cancelled", latestRunId: run(3), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:02:00.000Z" }));
    s.env.runs[1] = { id: run(2), status: "cancelled", startedAt: null, completedAt: "2026-10-23T09:02:00.000Z" };
    await s.show("2026-10-23T09:10:00.000Z", shell({ status: "cancelled", latestRunId: run(3), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:02:00.000Z" }));
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
  });

  it("an unread completion is still re-sent after a follow-up is cancelled unstarted", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", activeRunId: run(1), latestRunCompletedAt: null })] });
    await s.core.evaluate();
    await s.show("2026-10-23T09:01:00.000Z", shell());
    await s.show("2026-10-23T09:05:00.000Z", shell({ status: "cancelled", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:05:00.000Z" }));
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
    await s.show(new Date(Date.parse("2026-10-23T09:01:00.000Z") + RESEND_FIRST_MS + 1000).toISOString(), shell({ status: "cancelled", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:05:00.000Z" }));
    assert.deepEqual(s.posts.map((p) => [p.status, p.resend ?? 0]), [["completed", 0], ["completed", 1]]);
  });
});

describe("busy thread: review regressions (round 2)", () => {
  it("a run's failure found after an unstarted cancel was recorded still wakes (the record never went out)", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: run(1), activeRunId: run(1), latestRunCompletedAt: null })] });
    await s.core.evaluate();
    s.env.runs = [{ id: run(1), status: "running", startedAt: "2026-10-23T09:00:00.000Z" }];
    // Follow-up 2 is cancelled unstarted and the shell no longer shows run 1 active; the projection lags behind.
    await s.show("2026-10-23T09:05:00.000Z", shell({ status: "cancelled", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:05:00.000Z" }));
    assert.deepEqual(s.posts, []);
    assert.equal(s.state.threads[THREAD_ID].outcome, "unstarted");
    // The projection catches up: run 1 failed at 09:04, before the cancel was recorded.
    s.env.runs = [{ id: run(1), status: "failed", startedAt: "2026-10-23T09:00:00.000Z", completedAt: "2026-10-23T09:04:00.000Z" }];
    await s.show("2026-10-23T09:10:00.000Z", shell({ status: "cancelled", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:05:00.000Z" }));
    assert.deepEqual(s.posts.map((p) => [p.status, p.at]), [["failed", "2026-10-23T09:04:00.000Z"]]);
    // Recorded over the unstarted record: sent once (then only re-sent while unread), and no stall later.
    assert.equal(s.state.threads[THREAD_ID].key, `failed:${run(1)}`);
    assert.equal(s.state.threads[THREAD_ID].covers, `cancelled:${run(2)}`);
    await s.show("2026-10-23T10:00:00.000Z", shell({ status: "cancelled", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:05:00.000Z" }));
    assert.deepEqual(s.posts.map((p) => [p.status, p.resend ?? 0]), [["failed", 0], ["failed", 1]]);
  });

  it("when that run's end is never found, the unwoken stall still wakes the bot (round 3)", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: run(1), activeRunId: run(1), latestRunCompletedAt: null })] });
    await s.core.evaluate();
    s.env.runs = [{ id: run(1), status: "running", startedAt: "2026-10-23T09:00:00.000Z" }];
    const cancelled = shell({ status: "cancelled", latestRunId: run(2), latestRunStartedAt: null, latestRunCompletedAt: "2026-10-23T09:05:00.000Z" });
    await s.show("2026-10-23T09:05:00.000Z", cancelled);
    assert.equal(s.state.threads[THREAD_ID].outcome, "unstarted");
    // Every later lookup of run 1 fails, so it is given up on.
    s.env.fetchFails = Infinity;
    for (let m = 6; m <= 60; m++) await s.show(new Date(Date.parse("2026-10-23T09:00:00.000Z") + m * 60_000).toISOString(), cancelled);
    assert.ok(s.logs.some((l) => l.event === "run-end-unknown" && l.reason === "lookup-failed"));
    assert.deepEqual(s.posts.map((p) => [p.status, p.unwoken]), [["stalled", true]]);
  });
});

describe("busy thread: runs looked up behind a newer one", () => {
  it("a hidden run cancelled before it started is never sent; the runs around it are", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: run(7), activeRunId: run(7), latestRunCompletedAt: null })] });
    await s.core.evaluate();
    s.env.runs = [{ id: run(7), status: "running", startedAt: "2026-10-23T09:00:00.000Z" }];
    // Follow-up 8 is queued behind run 7; the watcher misses its cancel and next sees follow-up 9 queued.
    await s.show("2026-10-23T09:02:00.000Z", shell({ status: "queued", latestRunId: run(8), activeRunId: run(7), latestRunStartedAt: null, latestRunCompletedAt: null }));
    await s.show("2026-10-23T09:03:00.000Z", shell({ status: "queued", latestRunId: run(9), activeRunId: run(7), latestRunStartedAt: null, latestRunCompletedAt: null }));
    // Run 7 completes, run 9 starts.
    s.env.runs = [
      { id: run(7), status: "completed", startedAt: "2026-10-23T09:00:00.000Z", completedAt: "2026-10-23T09:04:00.000Z" },
      { id: run(8), status: "cancelled", startedAt: null, completedAt: "2026-10-23T09:02:30.000Z" },
      { id: run(9), status: "running", startedAt: "2026-10-23T09:04:01.000Z" },
    ];
    await s.show("2026-10-23T09:04:01.000Z", shell({ status: "running", latestRunId: run(9), activeRunId: run(9), latestRunStartedAt: "2026-10-23T09:04:01.000Z", latestRunCompletedAt: null }));
    await s.show("2026-10-23T09:06:00.000Z", shell({ latestRunId: run(9), latestRunStartedAt: "2026-10-23T09:04:01.000Z", latestRunCompletedAt: "2026-10-23T09:06:00.000Z" }));
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.at]),
      [
        ["completed", "2026-10-23T09:04:00.000Z"],
        ["completed", "2026-10-23T09:06:00.000Z"],
      ],
    );
    assert.ok(s.logs.some((l) => l.event === "skip-unstarted" && l.runId === run(8)));
  });
});
