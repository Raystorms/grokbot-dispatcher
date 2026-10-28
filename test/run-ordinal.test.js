import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { decidedRunBefore } from "../lib/watcher/core/planning.js";
import { unstartedEndAfter, newerRunRecorded, ordinalOf } from "../lib/watcher/core/runs.js";
import { createWatcherCore } from "../lib/watcher/core/index.js";

/**
 * Tests for the backend-injected run-ordering function.
 *
 * A "fake backend" whose run ids are "run-<letter>" ordered alphabetically: "run-a" < "run-b" < "run-c".
 * This exercises the neutral paths without any knowledge of T3's trailing-digit format.
 */
const letterOrdinal = (runId) => {
  const m = /run-([a-z])$/.exec(String(runId ?? ""));
  return m ? m[1].charCodeAt(0) - "a".charCodeAt(0) + 1 : 0;
};

describe("ordinalOf (T3 default)", () => {
  it("extracts trailing integer from T3 run ids", () => {
    assert.equal(ordinalOf("run:proj:ordinal:5"), 5);
    assert.equal(ordinalOf("run:proj:ordinal:12"), 12);
    assert.equal(ordinalOf("run:proj:ordinal:1"), 1);
  });

  it("returns 0 for ids with no trailing number", () => {
    assert.equal(ordinalOf("run-a"), 0);
    assert.equal(ordinalOf(""), 0);
    assert.equal(ordinalOf(null), 0);
  });
});

describe("decidedRunBefore with injected runOrdinal", () => {
  const t3Run = (n) => `run:proj:ordinal:${n}`;
  const fakeRun = (c) => `run-${c}`;

  it("uses T3 ordinal by default", () => {
    const prev = { key: `completed:${t3Run(3)}`, status: "completed", outcome: "ok" };
    assert.ok(decidedRunBefore(prev, t3Run(4)));
    assert.ok(!decidedRunBefore(prev, t3Run(5)));
  });

  it("uses injected ordinal for a fake backend format", () => {
    const prev = { key: `completed:${fakeRun("b")}`, status: "completed", outcome: "ok" };
    assert.ok(decidedRunBefore(prev, fakeRun("c"), letterOrdinal));
    assert.ok(!decidedRunBefore(prev, fakeRun("d"), letterOrdinal));
  });

  it("returns false when no ordinal can be extracted (always 0)", () => {
    const prev = { key: "completed:run-b", status: "completed", outcome: "ok" };
    // Without letterOrdinal, the default ordinalOf sees no trailing digits → n=0 → !(n>1) → false
    assert.ok(!decidedRunBefore(prev, "run-c"));
  });

  it("covers field is checked with injected ordinal", () => {
    // prev already stands for run-c (ordinal 3); run-d (ordinal 4) is the immediate successor,
    // so decidedRunBefore should return true.
    const prev = {
      key: `completed:${fakeRun("b")}`,
      covers: `cancelled:${fakeRun("c")}`,
      status: "completed",
      outcome: "ok",
    };
    assert.ok(decidedRunBefore(prev, fakeRun("d"), letterOrdinal));

    // prev already stands for run-d (ordinal 4); run-d can't fold into itself (>= check).
    const prevAhead = {
      key: `completed:${fakeRun("b")}`,
      covers: `cancelled:${fakeRun("d")}`,
      status: "completed",
      outcome: "ok",
    };
    assert.ok(!decidedRunBefore(prevAhead, fakeRun("d"), letterOrdinal));
  });
});

describe("unstartedEndAfter with injected runOrdinal", () => {
  const fakeRun = (c) => `run-${c}`;
  const cancelledKey = (c) => `cancelled:${fakeRun(c)}`;

  it("uses injected ordinal to find a later unstarted run", () => {
    const h = { runId: fakeRun("b"), status: "completed" };
    const live = {
      latestRunId: fakeRun("c"),
      latestRunStartedAt: null,
      status: "cancelled",
      activeRunId: null,
    };
    const result = unstartedEndAfter(h, null, live, letterOrdinal);
    assert.equal(result, cancelledKey("c"));
  });

  it("returns null when no later run exists under the fake format", () => {
    const h = { runId: fakeRun("b"), status: "completed" };
    const live = {
      latestRunId: fakeRun("a"),
      latestRunStartedAt: null,
      status: "cancelled",
      activeRunId: null,
    };
    const result = unstartedEndAfter(h, null, live, letterOrdinal);
    assert.equal(result, null);
  });

  it("returns null with default ordinalOf when ids carry no digits", () => {
    const h = { runId: fakeRun("b"), status: "completed" };
    const live = {
      latestRunId: fakeRun("c"),
      latestRunStartedAt: null,
      status: "cancelled",
      activeRunId: null,
    };
    // Without injected ordinal: default ordinalOf sees no trailing digits → always 0 → not later
    const result = unstartedEndAfter(h, null, live);
    assert.equal(result, null);
  });
});

describe("newerRunRecorded with injected runOrdinal", () => {
  const fakeRun = (c) => `run-${c}`;

  it("uses injected ordinal to detect a later recorded run", () => {
    const rec = { key: `completed:${fakeRun("c")}`, status: "completed", outcome: "ok" };
    assert.ok(newerRunRecorded(rec, fakeRun("b"), letterOrdinal));
    assert.ok(!newerRunRecorded(rec, fakeRun("d"), letterOrdinal));
  });

  it("returns false with default ordinalOf when ids carry no digits", () => {
    const rec = { key: `completed:${fakeRun("c")}`, status: "completed", outcome: "ok" };
    // Both run-c and run-b → ordinalOf returns 0 → not newer
    assert.ok(!newerRunRecorded(rec, fakeRun("b")));
  });
});

describe("createWatcherCore with injected runOrdinal", () => {
  const T0 = "2026-10-21T07:00:00.000Z";
  const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
  const fakeRun = (c) => `run-${c}`;
  const at = (ms) => new Date(Date.parse("2026-10-21T08:00:00.000Z") + ms).toISOString();

  function setupWithFakeOrdinal(runOrdinal) {
    const clock = { now: Date.parse(at(0)) };
    const posts = [];
    const state = { createdAt: T0, threads: {} };
    const core = createWatcherCore({
      state,
      persist: () => {},
      readTracked: () => [{ bot: "CoreBot", threadId: "th_1" }],
      readConfig: () => ({ bots: { CoreBot: ENTRY } }),
      post: async (_entry, payload) => { posts.push(payload); return { ok: true }; },
      log: () => {},
      now: () => clock.now,
      baseline: false,
      wakeDefaults: { wakePolicy: "all" },
      runOrdinal,
    });
    return { core, clock, posts, state };
  }

  it("accepts injected runOrdinal and sends a completed wake", async () => {
    const { core, clock, posts } = setupWithFakeOrdinal(letterOrdinal);
    const live = {
      id: "th_1", projectId: "p", title: "Test", status: "completed",
      latestRunId: fakeRun("a"), activeRunId: null, latestRunStartedAt: at(-1000),
      latestRunCompletedAt: at(0), pendingRuntimeRequest: null,
    };
    clock.now = Date.parse(at(1000));
    core.applyHttpSnapshot({ threads: [live], archivedThreads: [] });
    await core.evaluate();
    // A completed wake should go out (baseline: false, thread is completed after the watcher started)
    assert.equal(posts.length, 1);
    assert.equal(posts[0].status, "completed");
  });

  it("unstarted-end folding works with letterOrdinal format", async () => {
    // A thread whose latest run (run-b) is unstarted and the one before it (run-a) completed.
    // decidedRunBefore should fold run-b's cancellation into run-a's completed record.
    const { core, clock, posts, state } = setupWithFakeOrdinal(letterOrdinal);

    // Seed state with run-a's decided record
    state.threads["th_1"] = {
      key: `completed:${fakeRun("a")}`,
      bot: "CoreBot",
      status: "completed",
      outcome: "ok",
      at: at(-100),
      sentAt: at(-100),
    };

    const live = {
      id: "th_1", projectId: "p", title: "Test", status: "cancelled",
      latestRunId: fakeRun("b"), activeRunId: null, latestRunStartedAt: null,
      latestRunCompletedAt: null, pendingRuntimeRequest: null,
    };
    clock.now = Date.parse(at(1000));
    core.applyHttpSnapshot({ threads: [live], archivedThreads: [] });
    await core.evaluate();
    // run-b is unstarted (no latestRunStartedAt) and decidedRunBefore(prev, run-b, letterOrdinal) = true
    // so nothing new is sent — it is folded into the completed record
    assert.equal(posts.length, 0, "unstarted run-b folded into completed run-a record");
  });
});
