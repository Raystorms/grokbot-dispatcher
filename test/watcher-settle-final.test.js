// A settle is never the thread moving on (lib/watcher/core/finals.js watchSettles): a run end the bot has not heard of
// yet goes out as the thread's final wake when T3 settles the thread at the same moment (its PR merged in the last
// turn) or while the end is held (settle window, wake pool, wake group, pending work, background jobs), and so do ends
// folded into a next wake that a settled thread never gets. A settled thread that was woken, or one the user runs a
// turn in after it moved to the Settled section, stays quiet. These run with `settledFinal: "send"` (the policy that
// sends a settled thread's final wake); the default `"drop"` is tested in watcher-wake-filters.test.js.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { wakeHints } from "../lib/wake/hints.js";
import { MIN, RUN as JOB_RUN, at as jobAt, flush as jobFlush, setup as jobSetup, shell as jobShell } from "./job-hold-helpers.js";

const run = (id, n) => `run:${id}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "review", childThreadId: "thread:delegated-task:x" };

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `T ${id}`,
  status: "completed",
  latestRunId: run(id, 1),
  activeRunId: null,
  latestRunRequestedAt: "2026-11-17T19:50:00.000Z",
  latestRunStartedAt: "2026-11-17T19:50:00.000Z",
  latestRunCompletedAt: "2026-11-17T19:55:00.000Z",
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  settledAt: null,
  ...o,
});
const running = (id, n, startedAt, o = {}) =>
  shell(id, { status: "running", latestRunId: run(id, n), activeRunId: run(id, n), latestRunStartedAt: startedAt, latestRunCompletedAt: null, ...o });
const completed = (id, n, startedAt, completedAt, o = {}) => shell(id, { latestRunId: run(id, n), latestRunStartedAt: startedAt, latestRunCompletedAt: completedAt, ...o });

/**
 * A core on a fake clock under the default wake policy (`act`: a 45 s settle window, a 30 s pool), with its Settled
 * section in memory. `show(iso, ...threads)`: T3's stream shows those threads at `iso`, then the passes (and timers due).
 */
function setup({ tracked = [{ bot: "CoreBot", threadId: "th_a" }], state: given, settled: givenSettled, previousSeenAt, baseline = false, now = "2026-11-17T19:50:00.000Z", wake = { settledFinal: "send" } } = {}) {
  const clock = { now: Date.parse(now) };
  const posts = [];
  const logs = [];
  const timers = [];
  const state = given ?? { createdAt: "2026-11-17T18:00:00.000Z", threads: {} };
  const settled = givenSettled ?? { threads: {} };
  /** `readAt`: when the bot last ran `read` on a thread; `refuse`: the bot's end refuses every POST (a 403). */
  const env = { readAt: null, refuse: false, seen: new Map() };
  const core = createWatcherCore({
    pendingWork,
    state,
    baseline,
    settled,
    persistSettled: () => true,
    persist: () => {},
    // The store marks a thread Settled once the watcher moved it there (no bot reopen mark: a later unsettle is the user's).
    readTracked: () => tracked.map((t) => (settled.threads[t.threadId] ? { ...t, settled: true, settledAt: settled.threads[t.threadId].settledAt } : t)),
    readConfig: () => ({ bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" } }, wake: { CoreBot: wake } }),
    post: async (_e, payload) => {
      if (env.refuse) return { ok: false, status: 403, attempts: 1, permanent: true, error: "forbidden" };
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    lastReadAt: () => env.readAt,
    // The bot's sent log: `seen`, the ends a `--wait` of its returned (by lower-case bot name).
    readSent: () => ({ messages: new Map(), requests: new Map(), seen: env.seen }),
    log: (event, fields) => logs.push({ event, at: new Date(clock.now).toISOString(), ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection: async () => ({ runs: [], visibleTurnItems: [] }),
    headCommit: async () => null,
    ...(previousSeenAt ? { previousSeenAt } : {}),
  });
  let seq = 1;
  const show = async (iso, ...threads) => {
    clock.now = Date.parse(iso);
    if (threads.length) core.applyStreamValues(threads.map((thread) => ({ kind: "thread.updated", sequence: ++seq, thread })));
    for (let i = 0; i < 3; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= clock.now) t.fn();
        else timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  /** The watcher's first look shows `threads` as they are (a restart, a catch-up). */
  const snapshot = async (...threads) => {
    core.applyHttpSnapshot({ snapshotSequence: 1, threads });
    await core.evaluate();
    await flush();
  };
  /**
   * A watcher already running: its first look shows each thread idle after a turn from before it started (recorded
   * as baseline), and only then `threads` (the turn the test is about starts under it, as on the night).
   */
  const start = async (...threads) => {
    await snapshot(...threads.map((t) => shell(t.id, { latestRunId: run(t.id, 0), latestRunStartedAt: "2026-11-17T17:00:00.000Z", latestRunCompletedAt: "2026-11-17T17:10:00.000Z" })));
    await show(new Date(clock.now).toISOString(), ...threads);
  };
  const events = (name) => logs.filter((l) => l.event === name);
  return { core, posts, logs, state, settled, clock, env, show, start, snapshot, events };
}

describe("settled at the end of the last turn (the 2026-11-17 replays)", () => {
  it("settled ~30 ms after the final message, while the end waits out its settle window: the end goes out as the final wake", async () => {
    const s = setup();
    await s.start(running("th_a", 1, "2026-11-17T19:50:00.000Z"));
    // The final assistant message at .608: the watcher sees the run completed and holds it for its 45 s window.
    await s.show("2026-11-17T20:03:30.805Z", completed("th_a", 1, "2026-11-17T19:50:00.000Z", "2026-11-17T20:03:30.608Z"));
    assert.deepEqual(
      s.events("hold-settle").map((l) => [l.status, l.settleSec]),
      [["completed", 45]],
    );
    assert.deepEqual(s.posts, []);
    // T3 settles the thread at .639 (the PR merged); the watcher sees it at .974.
    await s.show("2026-11-17T20:03:30.974Z", completed("th_a", 1, "2026-11-17T19:50:00.000Z", "2026-11-17T20:03:30.608Z", { settledAt: "2026-11-17T20:03:30.639Z" }));
    assert.deepEqual(s.events("skip-moved-on"), [], "a settle is not the thread moving on");
    assert.deepEqual(
      s.posts.map((p) => [p.threadId, p.status, p.final, p.foldedEnds]),
      [["th_a", "completed", true, undefined]],
    );
    assert.equal(s.events("notified").length, 1);
    // Then it moves to the Settled section, with that wake as its last one, and nothing more goes out.
    await s.show("2026-11-17T20:03:34.000Z");
    assert.equal(s.events("threads-settled").length, 1);
    assert.equal(s.settled.threads.th_a.record.key, `completed:${run("th_a", 1)}`);
    assert.equal(s.settled.threads.th_a.record.outcome, "notified");
    await s.show("2026-11-17T20:10:00.000Z");
    assert.equal(s.posts.length, 1);
  });

  it("completed and settled in one update, never held: the end goes out as the final wake before the thread moves", async () => {
    const s = setup();
    await s.start(running("th_a", 2, "2026-11-17T20:05:00.000Z"));
    await s.show("2026-11-17T20:12:55.050Z", completed("th_a", 2, "2026-11-17T20:05:00.000Z", "2026-11-17T20:12:55.000Z", { settledAt: "2026-11-17T20:12:55.030Z" }));
    assert.deepEqual(s.events("hold-settle"), [], "a final wake never waits");
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final]),
      [["completed", true]],
    );
    assert.equal(s.settled.threads.th_a?.record?.key, `completed:${run("th_a", 2)}`, "moved once the wake was decided");
    await s.show("2026-11-17T20:20:00.000Z");
    assert.equal(s.posts.length, 1);
  });

  it("the same across a restart: a held end kept in the state file goes out as the final wake when the thread shows settled", async () => {
    const first = setup();
    await first.start(running("th_a", 1, "2026-11-17T19:50:00.000Z"));
    await first.show("2026-11-17T20:03:30.805Z", completed("th_a", 1, "2026-11-17T19:50:00.000Z", "2026-11-17T20:03:30.608Z"));
    // A direct state read: that the held end is kept in the state file is what a restart relies on, and shows nowhere else.
    assert.ok(first.state.settling?.th_a, "kept while it waits");
    // The watcher restarts; T3 settled the thread meanwhile.
    const second = setup({ state: first.state, now: "2026-11-17T20:03:40.000Z" });
    await second.snapshot(completed("th_a", 1, "2026-11-17T19:50:00.000Z", "2026-11-17T20:03:30.608Z", { settledAt: "2026-11-17T20:03:30.639Z" }));
    await second.show("2026-11-17T20:03:41.000Z");
    assert.deepEqual(
      second.posts.map((p) => [p.status, p.final]),
      [["completed", true]],
    );
    assert.deepEqual(second.events("skip-moved-on"), []);
  });
});

describe("settled while the end is held", () => {
  it("held for pending work (a subagent still out): the completion goes out as the final wake", async () => {
    const s = setup();
    await s.start(running("th_a", 1, "2026-11-17T19:50:00.000Z"));
    await s.show("2026-11-17T20:00:00.000Z", completed("th_a", 1, "2026-11-17T19:50:00.000Z", "2026-11-17T20:00:00.000Z", { pendingBackgroundTasks: [SUBAGENT] }));
    assert.deepEqual(s.posts, [], "held for the subagent");
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, "2026-11-17T19:50:00.000Z", "2026-11-17T20:00:00.000Z", { pendingBackgroundTasks: [SUBAGENT], settledAt: "2026-11-17T20:00:59.000Z" }));
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final]),
      [["completed", true]],
    );
    assert.ok(s.settled.threads.th_a);
  });

  it("held in the bot's wake pool: the held end goes out as its own final wake at the settle, not in another thread's wake", async () => {
    const tracked = ["th_a", "th_b", "th_c"].map((threadId) => ({ bot: "CoreBot", threadId }));
    const s = setup({ tracked });
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0), running("th_b", 1, t0), running("th_c", 1, t0));
    await s.show("2026-11-17T20:00:10.000Z", completed("th_a", 1, t0, "2026-11-17T20:00:10.000Z"));
    await s.show("2026-11-17T20:00:30.000Z", completed("th_b", 1, t0, "2026-11-17T20:00:30.000Z"));
    await s.show("2026-11-17T20:00:56.000Z");
    // A direct state read: whether the end is held for the pool shows nowhere else before it goes out.
    assert.equal(s.state.threads.th_a?.outcome, "pool-held");
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:00:10.000Z", { settledAt: "2026-11-17T20:01:00.000Z" }));
    assert.deepEqual(
      s.posts.map((p) => [p.threadId, p.status, p.final]),
      [["th_a", "completed", true]],
    );
    await s.show("2026-11-17T20:01:16.000Z");
    assert.deepEqual(
      s.posts.map((p) => [p.threadId, p.final, p.pooled]),
      [
        ["th_a", true, undefined],
        ["th_b", undefined, undefined],
      ],
    );
  });

  it("with groupMerges off, held for its wake group: the held member's end goes out as its final wake when it settles", async () => {
    const tracked = ["th_a", "th_b"].map((threadId) => ({ bot: "CoreBot", threadId, group: "ship" }));
    const s = setup({ tracked, wake: { settledFinal: "send", groupMerges: false } });
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0), running("th_b", 1, t0));
    await s.show("2026-11-17T20:00:10.000Z", completed("th_a", 1, t0, "2026-11-17T20:00:10.000Z"));
    await s.show("2026-11-17T20:01:00.000Z");
    // A direct state read: whether the end is held for the group shows nowhere else before it goes out.
    assert.equal(s.state.threads.th_a?.outcome, "group-held", "B still works");
    await s.show("2026-11-17T20:02:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:00:10.000Z", { settledAt: "2026-11-17T20:02:00.000Z" }));
    assert.deepEqual(
      s.posts.map((p) => [p.threadId, p.status, p.final]),
      [["th_a", "completed", true]],
    );
  });

  it("held for background jobs: the completion goes out as the final wake, with the jobs", async () => {
    const { core, posts, logs } = jobSetup();
    core.applyHttpSnapshot({ threads: [jobShell()] });
    await core.evaluate();
    await jobFlush();
    assert.deepEqual(posts, [], "held");
    assert.ok(logs.some((l) => l.event === "hold-background-jobs"));
    core.applyHttpSnapshot({ threads: [jobShell({ settledAt: jobAt(MIN) })] });
    await core.evaluate();
    await jobFlush();
    assert.deepEqual(
      posts.map((p) => [p.status, p.final]),
      [["completed", true]],
    );
  });
});

describe("ends folded for a settled thread are sent, not dropped", () => {
  it("an end folded when the thread moved on rides in the final wake of the turn T3 settled it after", async () => {
    const s = setup();
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z"));
    // The agent carries on by itself within the window (a PR update starts the next run): run 1's end is folded.
    await s.show("2026-11-17T20:01:20.000Z", running("th_a", 2, "2026-11-17T20:01:20.000Z"));
    assert.equal(s.events("skip-moved-on").length, 1);
    await s.show("2026-11-17T20:03:00.000Z", completed("th_a", 2, "2026-11-17T20:01:20.000Z", "2026-11-17T20:03:00.000Z", { settledAt: "2026-11-17T20:03:00.020Z" }));
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final, p.foldedEnds?.map((e) => e.runId)]),
      [["completed", true, [run("th_a", 1)]]],
    );
  });

  it("folds left when the latest end already went out: the newest folded end goes out as the final wake, carrying the rest", async () => {
    const later = run("th_a", 3);
    // A restart's state (this file's layout is the point here): run 3's wake went out; runs 1 and 2 were folded after it
    // (a looked-up end, a held one let go) and are still owed.
    const state = {
      createdAt: "2026-11-17T18:00:00.000Z",
      lastSeenAt: "2026-11-17T20:05:00.000Z",
      threads: { th_a: { bot: "CoreBot", key: `completed:${later}`, status: "completed", at: "2026-11-17T20:04:00.000Z", outcome: "notified", sentAt: "2026-11-17T20:04:00.000Z" } },
      woken: { th_a: { [`${later}|completed`]: { sentAt: "2026-11-17T20:04:00.000Z", resends: 0 } } },
      foldedEnds: {
        th_a: [
          { key: `completed:${run("th_a", 1)}`, status: "completed", runId: run("th_a", 1), at: "2026-11-17T20:01:00.000Z" },
          { key: `failed:${run("th_a", 2)}`, status: "failed", runId: run("th_a", 2), at: "2026-11-17T20:02:00.000Z" },
        ],
      },
    };
    const s = setup({ state, now: "2026-11-17T20:06:00.000Z" });
    // The latest run still has a delegated task out: none of that is the earlier run's.
    const task = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "Codex review" };
    await s.snapshot(completed("th_a", 3, "2026-11-17T20:03:00.000Z", "2026-11-17T20:04:00.000Z", { settledAt: "2026-11-17T20:05:30.000Z", pendingBackgroundTasks: [task] }));
    await s.show("2026-11-17T20:06:01.000Z");
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final, p.foldedEnds?.map((e) => e.runId)]),
      [["failed", true, [run("th_a", 1)]]],
    );
    assert.equal(s.posts[0].earlierEnd, true, "about an earlier run than the latest, and says so");
    assert.equal(s.posts[0].pendingTasks, undefined, "the latest run's pending work isn't this end's");
    assert.equal(s.posts[0].pendingWork, undefined);
    assert.ok(s.settled.threads.th_a, "moved once they went out");
    await s.show("2026-11-17T20:10:00.000Z");
    assert.equal(s.posts.length, 1, "once");
  });
});

describe("settled threads that stay quiet", () => {
  it("one whose last end already went out", async () => {
    const s = setup();
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z"));
    await s.show("2026-11-17T20:02:00.000Z");
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["completed", undefined]]);
    await s.show("2026-11-17T20:05:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z", { settledAt: "2026-11-17T20:05:00.000Z" }));
    await s.show("2026-11-17T20:06:00.000Z");
    assert.equal(s.posts.length, 1);
    assert.deepEqual(s.events("final-wake-owed"), []);
    assert.ok(s.settled.threads.th_a);
  });

  it("a user's own turn in a thread already in the Settled section, settled again", async () => {
    const s = setup();
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z", { settledAt: "2026-11-17T20:01:00.030Z" }));
    assert.equal(s.posts.length, 1, "the bot's last turn: its final wake");
    assert.ok(s.settled.threads.th_a);
    // The user types in it (T3 unsettles it), the turn runs and T3 settles it again: the bot hears nothing of it.
    await s.show("2026-11-17T21:00:00.000Z", running("th_a", 2, "2026-11-17T21:00:00.000Z"));
    await s.show("2026-11-17T21:05:00.000Z", completed("th_a", 2, "2026-11-17T21:00:00.000Z", "2026-11-17T21:05:00.000Z", { settledAt: "2026-11-17T21:05:00.020Z" }));
    await s.show("2026-11-17T21:10:00.000Z");
    assert.equal(s.posts.length, 1);
  });

  it("one settled before the previous watcher last heard from T3 (it dealt with that settle)", async () => {
    const state = { createdAt: "2026-11-17T18:00:00.000Z", lastSeenAt: "2026-11-17T20:30:00.000Z", threads: {} };
    const s = setup({ state, now: "2026-11-17T21:00:00.000Z" });
    await s.snapshot(completed("th_a", 1, "2026-11-17T20:00:00.000Z", "2026-11-17T20:01:00.000Z", { settledAt: "2026-11-17T20:01:00.030Z" }));
    await s.show("2026-11-17T21:01:00.000Z");
    assert.deepEqual(s.posts, []);
    assert.ok(s.settled.threads.th_a);
  });
});

describe("review round 1", () => {
  it("a held end whose thread settles behind a queued follow-up: no pass loop, and the end rides in the final wake", async () => {
    const s = setup();
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z"));
    // A follow-up queued (not started): the end keeps waiting out its window. T3 settles the thread once that window is
    // due: the end is not sent as planned (skip-settled), once, not on a pass per skip.
    const queued = (o = {}) => shell("th_a", { status: "queued", latestRunId: run("th_a", 2), latestRunStartedAt: null, latestRunCompletedAt: null, ...o });
    await s.show("2026-11-17T20:01:10.000Z", queued());
    await s.show("2026-11-17T20:01:50.000Z", queued({ settledAt: "2026-11-17T20:01:48.000Z" }));
    assert.ok(s.logs.length < 200, "no runaway passes");
    assert.deepEqual(s.posts, [], "a run still to come: its end decides the wake");
    await s.show("2026-11-17T20:02:00.000Z", completed("th_a", 2, "2026-11-17T20:01:30.000Z", "2026-11-17T20:02:00.000Z", { settledAt: "2026-11-17T20:01:48.000Z" }));
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final, p.foldedEnds?.map((e) => e.runId)]),
      [["completed", true, [run("th_a", 1)]]],
    );
  });

  it("a final wake refused for good is not tried again, nor are the folded ends it carried", async () => {
    const s = setup();
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z"));
    await s.show("2026-11-17T20:01:20.000Z", running("th_a", 2, "2026-11-17T20:01:20.000Z"));
    s.env.refuse = true;
    await s.show("2026-11-17T20:03:00.000Z", completed("th_a", 2, "2026-11-17T20:01:20.000Z", "2026-11-17T20:03:00.000Z", { settledAt: "2026-11-17T20:03:00.020Z" }));
    await s.show("2026-11-17T20:04:00.000Z");
    await s.show("2026-11-17T20:05:00.000Z");
    assert.equal(s.events("notify-failed").length, 1, "one attempt, then decided");
    assert.ok(s.settled.threads.th_a, "moved");
  });

  it("a thread that ends and settles right after a first run's baseline pass still gets its final wake", async () => {
    const s = setup({ baseline: true, state: { createdAt: "2026-11-17T20:00:00.000Z", threads: {} }, now: "2026-11-17T20:00:00.000Z" });
    // The baseline pass (a new state file): the thread is running.
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [running("th_a", 1, "2026-11-17T19:59:00.000Z")] });
    await s.core.evaluate();
    await s.show("2026-11-17T20:02:00.000Z", completed("th_a", 1, "2026-11-17T19:59:00.000Z", "2026-11-17T20:01:59.000Z", { settledAt: "2026-11-17T20:01:59.030Z" }));
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("a thread the bot read after its end and then settled itself stays quiet", async () => {
    const s = setup();
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z"));
    s.env.readAt = "2026-11-17T20:01:05.000Z";
    await s.show("2026-11-17T20:01:10.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z", { settledAt: "2026-11-17T20:01:10.000Z" }));
    await s.show("2026-11-17T20:03:00.000Z");
    assert.deepEqual(s.posts, []);
    assert.ok(s.settled.threads.th_a);
  });

  it("a compaction folded as a notice, then settled: the final wake says it was a compaction", async () => {
    const s = setup();
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:01:00.000Z", completed("th_a", 1, t0, "2026-11-17T20:01:00.000Z"));
    await s.show("2026-11-17T20:02:00.000Z");
    // The bot's /compact: a run whose result is a compaction is folded as a notice, not sent.
    const compactRun = run("th_a", 2);
    s.state.foldedEnds = { th_a: [{ key: `completed:${compactRun}`, status: "completed", runId: compactRun, at: "2026-11-17T20:03:00.000Z", compaction: true }] };
    // A direct state write: the notice fold as notices.js records it, without driving a compaction result through the core.
    s.state.threads.th_a = { bot: "CoreBot", key: `completed:${compactRun}`, status: "completed", at: "2026-11-17T20:03:00.000Z", outcome: "folded" };
    await s.show("2026-11-17T20:04:00.000Z", completed("th_a", 2, "2026-11-17T20:02:30.000Z", "2026-11-17T20:03:00.000Z", { settledAt: "2026-11-17T20:04:00.000Z" }));
    assert.deepEqual(s.posts.slice(1).map((p) => [p.status, p.final, p.compaction, p.foldedEnds]), [["completed", true, true, undefined]]);
  });
});

describe("review round 2", () => {
  /** A restart's state (this file's layout is the point): `rec` is the latest run's record; run 1's end is folded. */
  const restartState = (rec, extra = {}) => ({
    createdAt: "2026-11-17T18:00:00.000Z",
    lastSeenAt: "2026-11-17T20:05:00.000Z",
    threads: { th_a: { bot: "CoreBot", key: `completed:${run("th_a", 3)}`, status: "completed", at: "2026-11-17T20:04:00.000Z", ...rec } },
    ...extra,
  });

  it("a turn the user ran and handed back stays quiet when T3 settles the thread", async () => {
    const s = setup({ state: restartState({ outcome: "handed-back" }), now: "2026-11-17T20:06:00.000Z" });
    await s.snapshot(completed("th_a", 3, "2026-11-17T20:03:00.000Z", "2026-11-17T20:04:00.000Z", { settledAt: "2026-11-17T20:05:30.000Z" }));
    await s.show("2026-11-17T20:07:00.000Z");
    assert.deepEqual(s.posts, []);
    assert.ok(s.settled.threads.th_a);
  });

  it("an earlier end's final wake leaves the latest run's record as it was: the latest end the bot saw in its --wait isn't sent after it", async () => {
    const fold = { key: `failed:${run("th_a", 1)}`, status: "failed", runId: run("th_a", 1), at: "2026-11-17T20:01:00.000Z" };
    const s = setup({ state: restartState({ outcome: "seen-by-bot" }, { foldedEnds: { th_a: [fold] } }), now: "2026-11-17T20:06:00.000Z" });
    await s.snapshot(completed("th_a", 3, "2026-11-17T20:03:00.000Z", "2026-11-17T20:04:00.000Z", { settledAt: "2026-11-17T20:05:30.000Z", lastError: "the latest run's error" }));
    await s.show("2026-11-17T20:07:00.000Z");
    await s.show("2026-11-17T20:08:00.000Z");
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.final, p.earlierEnd]),
      [["failed", true, true]],
    );
    assert.ok(!s.posts[0].result?.error, "the latest run's error is not the earlier run's");
    assert.equal(s.settled.threads.th_a?.record?.key, `completed:${run("th_a", 3)}`);
  });

  it("a completion held for background jobs, settled behind a queued follow-up: it rides in that run's final wake", async () => {
    const { core, posts } = jobSetup();
    core.applyHttpSnapshot({ threads: [jobShell()] });
    await core.evaluate();
    await jobFlush();
    assert.deepEqual(posts, [], "held");
    const next = JOB_RUN.replace(/:3$/, ":4");
    core.applyHttpSnapshot({ threads: [jobShell({ status: "queued", latestRunId: next, latestRunStartedAt: null, latestRunCompletedAt: null, settledAt: jobAt(MIN) })] });
    await core.evaluate();
    await jobFlush();
    core.applyHttpSnapshot({ threads: [jobShell({ status: "interrupted", latestRunId: next, latestRunStartedAt: jobAt(2 * MIN), latestRunCompletedAt: jobAt(3 * MIN), settledAt: jobAt(MIN) })] });
    await core.evaluate();
    await jobFlush();
    assert.deepEqual(
      posts.map((p) => [p.status, p.final, p.foldedEnds?.map((e) => [e.status, e.runId])]),
      [["interrupted", true, [["completed", JOB_RUN]]]],
    );
  });

  it("an end held in the wake pool, settled behind a follow-up: it rides in that run's final wake", async () => {
    const tracked = ["th_a", "th_b", "th_c"].map((threadId) => ({ bot: "CoreBot", threadId }));
    const s = setup({ tracked });
    const t0 = "2026-11-17T20:00:00.000Z";
    await s.start(running("th_a", 1, t0), running("th_b", 1, t0), running("th_c", 1, t0));
    await s.show("2026-11-17T20:00:10.000Z", completed("th_a", 1, t0, "2026-11-17T20:00:10.000Z"));
    await s.show("2026-11-17T20:00:30.000Z", completed("th_b", 1, t0, "2026-11-17T20:00:30.000Z"));
    await s.show("2026-11-17T20:00:56.000Z");
    // A direct state read: whether the end is held for the pool shows nowhere else before it goes out.
    assert.equal(s.state.threads.th_a?.outcome, "pool-held");
    const queued = shell("th_a", { status: "queued", latestRunId: run("th_a", 2), latestRunStartedAt: null, latestRunCompletedAt: null, settledAt: "2026-11-17T20:00:58.000Z" });
    await s.show("2026-11-17T20:00:58.000Z", queued);
    await s.show("2026-11-17T20:01:30.000Z", completed("th_a", 2, "2026-11-17T20:01:00.000Z", "2026-11-17T20:01:30.000Z", { settledAt: "2026-11-17T20:00:58.000Z" }));
    const a = s.posts.filter((p) => p.threadId === "th_a");
    assert.deepEqual(
      a.map((p) => [p.status, p.final, p.foldedEnds?.map((e) => e.runId)]),
      [["completed", true, [run("th_a", 1)]]],
    );
  });
});

describe("review round 3", () => {
  const restartState = (rec, extra = {}) => ({
    createdAt: "2026-11-17T18:00:00.000Z",
    lastSeenAt: "2026-11-17T20:05:00.000Z",
    threads: { th_a: { bot: "CoreBot", key: `completed:${run("th_a", 3)}`, status: "completed", at: "2026-11-17T20:04:00.000Z", ...rec } },
    ...extra,
  });
  const settledRun3 = () => completed("th_a", 3, "2026-11-17T20:03:00.000Z", "2026-11-17T20:04:00.000Z", { settledAt: "2026-11-17T20:05:30.000Z" });

  it("an earlier end's final wake the bot already saw in a --wait is decided once, not planned on every pass", async () => {
    const r1 = `failed:${run("th_a", 1)}`;
    const fold = { key: r1, status: "failed", runId: run("th_a", 1), at: "2026-11-17T20:01:00.000Z" };
    // A restart's state (this file's layout is the point): run 3's end and run 1's folded end both reached the bot's --wait.
    const s = setup({ state: restartState({ outcome: "seen-by-bot" }, { foldedEnds: { th_a: [fold] } }), now: "2026-11-17T20:06:00.000Z" });
    s.env.seen = new Map([["corebot", new Set([r1])]]);
    await s.snapshot(settledRun3());
    for (const t of ["20:07", "20:08", "20:09"]) await s.show(`2026-11-17T${t}:00.000Z`);
    assert.deepEqual(s.posts, []);
    assert.equal(s.events("skip-seen-by-bot").length, 1);
    assert.ok(s.settled.threads.th_a, "decided, so it moved");
  });

  it("a turn the low-usage pause took over, whose pause wake went out, stays quiet when T3 settles the thread", async () => {
    const r3 = run("th_a", 3);
    // A restart's state: the pause wake (about run 3) went out and stands for run 3's end, recorded pause-pending.
    const s = setup({ state: restartState({ outcome: "pause-pending" }, { woken: { th_a: { [`${r3}|paused-low-usage`]: { sentAt: "2026-11-17T20:04:30.000Z", resends: 0 } } } }), now: "2026-11-17T20:06:00.000Z" });
    await s.snapshot(settledRun3());
    await s.show("2026-11-17T20:07:00.000Z");
    assert.deepEqual(s.posts, []);
  });

  it("a latest end folded as a notice that the bot read is not sent as an earlier end", async () => {
    const r3 = `completed:${run("th_a", 3)}`;
    const fold = { key: r3, status: "completed", runId: run("th_a", 3), at: "2026-11-17T20:04:00.000Z", compaction: true };
    // A restart's state: run 3 (a compaction) folded as a notice.
    const s = setup({ state: restartState({ outcome: "folded" }, { foldedEnds: { th_a: [fold] } }), now: "2026-11-17T20:06:00.000Z" });
    s.env.readAt = "2026-11-17T20:04:30.000Z";
    await s.snapshot(settledRun3());
    await s.show("2026-11-17T20:07:00.000Z");
    assert.deepEqual(s.posts, []);
    assert.ok(s.settled.threads.th_a);
  });
});

describe("no idle reminder after a notice folded on purpose", () => {
  it("a compaction's end folded as a notice, then a day of quiet (across a restart): no idle-unsettled wake", async () => {
    const compactRun = run("th_a", 2);
    // After a restart: the thread's latest run only compacted it, and that end was folded as a notice (notices.js).
    // A direct state write: the fold as notices.js records it, without driving a compaction result through the core.
    const state = {
      createdAt: "2026-11-17T18:00:00.000Z",
      lastSeenAt: "2026-11-17T20:05:00.000Z",
      threads: { th_a: { bot: "CoreBot", key: `completed:${compactRun}`, status: "completed", at: "2026-11-17T20:03:00.000Z", outcome: "folded" } },
    };
    const s = setup({ state, now: "2026-11-17T20:06:00.000Z" });
    const idle = completed("th_a", 2, "2026-11-17T20:02:30.000Z", "2026-11-17T20:03:00.000Z");
    await s.snapshot(idle);
    await s.show("2026-11-18T21:00:00.000Z", idle);
    await s.show("2026-11-19T22:00:00.000Z", idle);
    assert.deepEqual(s.posts, [], "the bot asked for the compaction; nothing in it to act on");
    // A turn the bot was never told of (its wake given up on) still gets its reminder.
    const quiet = setup({ state: { ...state, threads: { th_a: { ...state.threads.th_a, outcome: "failed" } } }, now: "2026-11-17T20:06:00.000Z" });
    await quiet.snapshot(idle);
    await quiet.show("2026-11-18T21:00:00.000Z", idle);
    assert.ok(quiet.posts.some((p) => p.status === "idle-unsettled"));
    // An end still folded for the next wake that has something to read (run 1's, held and folded): that reminder is
    // the bot's only news of it, so it still goes out, carrying it.
    const run1 = { key: `completed:${run("th_a", 1)}`, status: "completed", runId: run("th_a", 1), at: "2026-11-17T20:01:00.000Z" };
    const fresh = {
      createdAt: "2026-11-17T18:00:00.000Z",
      lastSeenAt: "2026-11-17T20:05:00.000Z",
      threads: { th_a: { bot: "CoreBot", key: `completed:${compactRun}`, status: "completed", at: "2026-11-17T20:03:00.000Z", outcome: "folded" } },
      foldedEnds: { th_a: [run1] },
    };
    const owed = setup({ state: fresh, now: "2026-11-17T20:06:00.000Z" });
    await owed.snapshot(idle);
    await owed.show("2026-11-18T21:00:00.000Z", idle);
    const reminder = owed.posts.find((p) => p.status === "idle-unsettled");
    assert.deepEqual(reminder?.foldedEnds?.map((e) => e.runId), [run("th_a", 1)]);
  });
});

describe("the bot's own settle", () => {
  const t0 = "2026-11-17T19:50:00.000Z";
  const END = "2026-11-17T20:03:30.000Z";

  it("settled by the bot after its last end, before that end reached it: the end is stale and dropped, no final wake", async () => {
    const s = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", botSettledAt: "2026-11-17T20:03:40.000Z" }] });
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:03:31.000Z", completed("th_a", 1, t0, END));
    assert.deepEqual(s.posts, [], "waiting out its settle window");
    await s.show("2026-11-17T20:03:41.000Z", completed("th_a", 1, t0, END, { settledAt: "2026-11-17T20:03:40.100Z" }));
    await s.show("2026-11-17T20:10:00.000Z");
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "skip-stale-thread" && l.reason === "settled-after"));
    // Settled by T3 instead (a merge): the end still goes out as the final wake.
    const t3 = setup();
    await t3.start(running("th_a", 1, t0));
    await t3.show("2026-11-17T20:03:31.000Z", completed("th_a", 1, t0, END));
    await t3.show("2026-11-17T20:03:41.000Z", completed("th_a", 1, t0, END, { settledAt: "2026-11-17T20:03:40.100Z" }));
    assert.deepEqual(t3.posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("stopped and settled by the bot while its run went on: the run's later failure is the bot's doing, so no wake", async () => {
    // The bot ran `stop`, then `settle`, mid-run; the run went on and failed (a provider stream closed) after.
    const marks = { botStoppedAt: "2026-11-17T19:52:00.000Z", botSettledAt: "2026-11-17T19:52:10.000Z" };
    const s = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", ...marks }] });
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T19:52:11.000Z", running("th_a", 1, t0, { settledAt: "2026-11-17T19:52:10.100Z" }));
    await s.show("2026-11-17T20:03:31.000Z", completed("th_a", 1, t0, END, { status: "failed", settledAt: "2026-11-17T19:52:10.100Z" }));
    await s.show("2026-11-17T20:05:00.000Z");
    assert.deepEqual(s.posts, [], "no stopped-on-purpose wake");
    assert.ok(s.logs.some((l) => l.event === "skip-stale-thread" && l.reason === "stopped-on-purpose"));
    // Stopped only: the interrupted end is what the stop caused.
    const stopped = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", botStoppedAt: "2026-11-17T19:52:00.000Z" }] });
    await stopped.start(running("th_a", 1, t0));
    await stopped.show("2026-11-17T20:03:31.000Z", completed("th_a", 1, t0, END, { status: "interrupted" }));
    await stopped.show("2026-11-17T20:05:00.000Z");
    await stopped.show("2026-11-18T20:05:00.000Z");
    assert.deepEqual(stopped.posts, [], "nothing, not even a day-later idle reminder");
    // The same run without the bot's marks: the usual failure wake.
    const plain = setup();
    await plain.start(running("th_a", 1, t0));
    await plain.show("2026-11-17T19:52:11.000Z", running("th_a", 1, t0, { settledAt: "2026-11-17T19:52:10.100Z" }));
    await plain.show("2026-11-17T20:03:31.000Z", completed("th_a", 1, t0, END, { status: "failed", settledAt: "2026-11-17T19:52:10.100Z" }));
    await plain.show("2026-11-17T20:05:00.000Z");
    const usual = plain.posts.find((p) => p.status === "failed");
    assert.equal(usual?.stoppedOnPurpose, undefined);
    assert.equal(wakeHints(usual).next, "failed: inspect");
  });

  it("settled by the bot once it had its last turn: the ends folded behind it get no final wake of their own", async () => {
    // After a restart: run 2's wake reached the bot; run 1's end was folded for a next wake that never came.
    const run1 = { key: `completed:${run("th_a", 1)}`, status: "completed", runId: run("th_a", 1), at: "2026-11-17T20:01:00.000Z" };
    const told = () => ({
      createdAt: "2026-11-17T18:00:00.000Z",
      lastSeenAt: "2026-11-17T20:05:00.000Z",
      threads: { th_a: { bot: "CoreBot", key: `completed:${run("th_a", 2)}`, status: "completed", at: "2026-11-17T20:04:00.000Z", outcome: "notified", sentAt: "2026-11-17T20:04:00.000Z" } },
      woken: { th_a: { [`completed:${run("th_a", 2)}|completed`]: { sentAt: "2026-11-17T20:04:00.000Z", resends: 0, at: END } } },
      foldedEnds: { th_a: [run1] },
    });
    const shown = completed("th_a", 2, "2026-11-17T20:02:00.000Z", END, { settledAt: "2026-11-17T20:05:30.000Z" });
    const bot = setup({ state: told(), tracked: [{ bot: "CoreBot", threadId: "th_a", botSettledAt: "2026-11-17T20:05:20.000Z" }], now: "2026-11-17T20:06:00.000Z" });
    await bot.snapshot(shown);
    await bot.show("2026-11-17T20:07:00.000Z");
    assert.deepEqual(bot.posts, [], "the bot said it is done with that turn in view");
    // Settled by T3 instead: run 1's end goes out as the final wake (earlierEnd).
    const t3 = setup({ state: told(), now: "2026-11-17T20:06:00.000Z" });
    await t3.snapshot(shown);
    await t3.show("2026-11-17T20:07:00.000Z");
    assert.deepEqual(t3.posts.map((p) => [p.final, p.earlierEnd]), [[true, true]]);
  });

  it("a bot settle made after the end stands even when T3 settles the thread later (no final wake); one made before the end doesn't", async () => {
    const s = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", botSettledAt: "2026-11-17T20:03:40.000Z" }] });
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:03:31.000Z", completed("th_a", 1, t0, END));
    await s.show("2026-11-17T20:09:00.000Z", completed("th_a", 1, t0, END, { settledAt: "2026-11-17T20:09:00.000Z" }));
    assert.deepEqual(s.posts, []);
    // A settle mark from before this run started (an earlier turn's, never cleared): the end is news, sent as usual.
    const old = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", botSettledAt: "2026-11-17T19:40:00.000Z" }] });
    await old.start(running("th_a", 1, t0));
    await old.show("2026-11-17T20:03:31.000Z", completed("th_a", 1, t0, END));
    await old.show("2026-11-17T20:09:00.000Z", completed("th_a", 1, t0, END, { settledAt: "2026-11-17T20:09:00.000Z" }));
    assert.deepEqual(old.posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("read --settle before the last end's wake went out: the bot read that turn, so the ends folded behind it get no final wake", async () => {
    const run1 = { key: `completed:${run("th_a", 1)}`, status: "completed", runId: run("th_a", 1), at: "2026-11-17T20:01:00.000Z" };
    const s = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", botSettledAt: "2026-11-17T20:03:36.000Z" }] });
    await s.start(running("th_a", 2, t0));
    // Run 1's end was folded for a next wake (as a hidden end the thread moved on from leaves it). A direct state write:
    // the fold as folds.js keeps it, without driving a hidden run through the core.
    s.state.foldedEnds = { th_a: [run1] };
    await s.show("2026-11-17T20:03:31.000Z", completed("th_a", 2, t0, END));
    assert.deepEqual(s.posts, [], "waiting out its settle window");
    s.env.readAt = "2026-11-17T20:03:35.000Z";
    await s.show("2026-11-17T20:03:37.000Z", completed("th_a", 2, t0, END, { settledAt: "2026-11-17T20:03:36.100Z" }));
    await s.show("2026-11-17T20:05:00.000Z");
    assert.deepEqual(s.posts, []);
    // Settled by T3 instead (no read): the latest end goes out as the final wake, carrying run 1's.
    const t3 = setup();
    await t3.start(running("th_a", 2, t0));
    t3.state.foldedEnds = { th_a: [run1] };
    await t3.show("2026-11-17T20:03:31.000Z", completed("th_a", 2, t0, END));
    await t3.show("2026-11-17T20:03:37.000Z", completed("th_a", 2, t0, END, { settledAt: "2026-11-17T20:03:36.100Z" }));
    assert.deepEqual(t3.posts.map((p) => [p.final, p.foldedEnds?.map((e) => e.runId)]), [[true, [run("th_a", 1)]]]);
  });

  it("a run still going when the bot settled ends in a final wake", async () => {
    const s = setup({ tracked: [{ bot: "CoreBot", threadId: "th_a", botSettledAt: "2026-11-17T20:03:00.000Z" }] });
    await s.start(running("th_a", 1, t0));
    await s.show("2026-11-17T20:03:00.500Z", running("th_a", 1, t0, { settledAt: "2026-11-17T20:03:00.100Z" }));
    await s.show("2026-11-17T20:03:31.000Z", completed("th_a", 1, t0, END, { settledAt: "2026-11-17T20:03:00.100Z" }));
    await s.show("2026-11-17T20:05:00.000Z");
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });
});

describe("a stall is no end: the run's end still goes out after it", () => {
  const t0 = "2026-11-17T19:50:00.000Z";
  const END = "2026-11-17T20:00:00.000Z";
  const held = (o = {}) => completed("th_a", 1, t0, END, { pendingBackgroundTasks: [SUBAGENT], ...o });
  const stalledFirst = async (s) => {
    await s.start(running("th_a", 1, t0));
    await s.show(END, held());
    await s.show("2026-11-17T20:21:00.000Z");
    await s.show("2026-11-17T20:22:00.000Z");
    assert.deepEqual(s.posts.map((p) => p.status), ["stalled"]);
  };

  it("a pending-work stall went out, then T3 settles the thread with the work still out: the completion goes out as the final wake", async () => {
    const s = setup();
    await stalledFirst(s);
    await s.show("2026-11-17T20:30:00.000Z", held({ settledAt: "2026-11-17T20:29:59.000Z" }));
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["stalled", undefined], ["completed", true]]);
  });

  it("the bot settles after a pending-work stall: it settled with the stall in view, so the completion is dropped as stale", async () => {
    const tracked = [{ bot: "CoreBot", threadId: "th_a" }];
    const s = setup({ tracked });
    await stalledFirst(s);
    tracked[0].botSettledAt = "2026-11-17T20:25:00.000Z";
    await s.show("2026-11-17T20:25:01.000Z", held({ settledAt: "2026-11-17T20:25:00.100Z" }));
    await s.show("2026-11-17T20:30:00.000Z");
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["stalled", undefined]]);
  });

  it("an unwoken stall stood for the end: settled after it, the thread stays quiet; a stall without the mark doesn't", async () => {
    const r1 = run("th_a", 1);
    // A restart's state (this file's layout is the point): the stall about run 1 went out, marked or not.
    const restart = (mark) => ({
      createdAt: "2026-11-17T18:00:00.000Z",
      lastSeenAt: "2026-11-17T20:25:00.000Z",
      threads: { th_a: { bot: "CoreBot", key: `stalled:${r1}`, status: "stalled", at: "2026-11-17T20:20:00.000Z", outcome: "notified", sentAt: "2026-11-17T20:20:00.000Z", ...mark } },
      woken: { th_a: { [`${r1}|stalled`]: { sentAt: "2026-11-17T20:20:00.000Z", resends: 0, at: "2026-11-17T20:20:00.000Z", ...mark } } },
    });
    const shown = completed("th_a", 1, t0, END, { settledAt: "2026-11-17T20:26:00.000Z" });
    const quiet = setup({ state: restart({ unwoken: true }), now: "2026-11-17T20:27:00.000Z" });
    await quiet.snapshot(shown);
    await quiet.show("2026-11-17T20:28:00.000Z");
    assert.deepEqual(quiet.posts, []);
    const owed = setup({ state: restart({}), now: "2026-11-17T20:27:00.000Z" });
    await owed.snapshot(shown);
    await owed.show("2026-11-17T20:28:00.000Z");
    assert.deepEqual(owed.posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });
});
