import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore, RESEND_EVERY_MS, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { planNotifications } from "../lib/watcher/core/planning.js";
import { wakeId } from "../lib/wake/payload.js";

// At most one wake per (thread, run, status) per watcher run; only a re-send or a final wake repeats one.
// Also: a restart right after a wake went out sends nothing more for that turn, and a wake skipped on
// every pass is logged once.

const T0 = "2026-10-21T07:00:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
const at = (ms) => new Date(Date.parse("2026-10-21T08:00:00.000Z") + ms).toISOString();
const MIN = 60_000;

const shell = (o = {}) => ({
  id: "a",
  projectId: "proj_1",
  title: "CoreBot · T",
  status: "completed",
  latestRunId: "run_1",
  latestRunStartedAt: at(-2 * MIN),
  latestRunCompletedAt: at(0),
  latestUserMessageAt: at(-2 * MIN),
  pendingRuntimeRequest: null,
  ...o,
});

/** A core on a fake clock; `later` timers run on `tick`. */
function setup({ state, nowMs = Date.parse(at(MIN)), previousSeenAt, fetchProjection, lastReadAt } = {}) {
  const clock = { now: nowMs };
  const posts = [];
  const logs = [];
  const timers = [];
  const st = state ?? { createdAt: T0, threads: {} };
  const store = { threads: {} };
  const core = createWatcherCore({
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: { wakePolicy: "all" },
    state: st,
    baseline: false,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: { CoreBot: ENTRY } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    stallMs: 20 * MIN,
    ...(previousSeenAt !== undefined ? { previousSeenAt } : {}),
    ...(lastReadAt ? { lastReadAt } : {}),
    ...(fetchProjection
      ? {
          fetchProjection,
          readSent: () => ({ messages: new Map(), requests: new Map() }),
          readTakeovers: () => store,
          updateTakeover: () => {},
        }
      : {}),
  });
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const tick = async (ms) => {
    const end = clock.now + ms;
    for (;;) {
      timers.sort((a, b) => a.due - b.due);
      const next = timers[0];
      if (!next || next.due > end) break;
      timers.shift();
      clock.now = Math.max(clock.now, next.due);
      next.fn();
      await flush();
    }
    clock.now = end;
    await flush();
  };
  const run = async () => {
    await core.evaluate();
    await flush();
  };
  return { core, posts, logs, clock, state: st, flush, tick, run };
}

describe("single wake: planNotifications", () => {
  const tracked = [{ bot: "CoreBot", threadId: "th_1" }];
  const plan = (thread, woken) =>
    planNotifications({ tracked, liveById: new Map([["th_1", thread]]), state: { threads: {} }, baseline: false, isConfigured: () => true, nowIso: at(MIN), woken });

  it("records a wake this watcher already sent as a duplicate, with when it went out, instead of sending it", () => {
    const sent = new Map([[`th_1|${wakeId("completed:run_1", "completed")}`, { sentAt: at(30_000), resends: 0 }]]);
    const out = plan(shell({ id: "th_1" }), (threadId, key, status) => sent.get(`${threadId}|${wakeId(key, status)}`) ?? null);
    assert.deepEqual(out.send, []);
    assert.equal(out.record.th_1.outcome, "duplicate");
    assert.equal(out.record.th_1.key, "completed:run_1");
    assert.equal(out.record.th_1.sentAt, at(30_000));
    assert.equal(out.record.th_1.resends, undefined);
    assert.equal(out.record.th_1.payload.status, "completed");
  });

  it("a duplicate keeps the re-send count its wake had reached", () => {
    const out = plan(shell({ id: "th_1" }), () => ({ sentAt: at(30_000), resends: 4 }));
    assert.equal(out.record.th_1.outcome, "duplicate");
    assert.equal(out.record.th_1.resends, 4);
  });

  it("tells a run's wakes apart by status: a limit wake is not its run's plain failed one", () => {
    assert.notEqual(wakeId("failed:run_1", "limit"), wakeId("failed:run_1", "failed"));
    assert.notEqual(wakeId("completed:run_1", "completed"), wakeId("completed:run_2", "completed"));
    assert.notEqual(wakeId("job-running:run_1#1", "job-running"), wakeId("job-running:run_1#2", "job-running"), "one per cap length");
    const limited = shell({ id: "th_1", status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: at(60 * MIN) });
    const out = plan(limited, (_t, key, status) => (wakeId(key, status) === wakeId("failed:run_1", "failed") ? { sentAt: at(0), resends: 0 } : null));
    assert.deepEqual(out.send.map((s) => s.payload.status), ["limit"]);
  });
});

describe("single wake: the watcher core", () => {
  /** The completed wake goes out, then a question on the same run, then the run's end shows again. */
  async function endQuestionEnd(opts) {
    const s = setup(opts);
    s.core.applyHttpSnapshot({ threads: [shell()] });
    await s.run();
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: at(MIN) } }) }]);
    await s.run();
    // Answered without a new run: the thread shows the same run's end again.
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell() }]);
    await s.run();
    await s.run();
    return s;
  }

  it("a run's end that comes back after a question on it is recorded, logged once, and not sent again", async () => {
    const s = await endQuestionEnd();
    assert.deepEqual(s.posts.map((p) => p.status), ["completed", "question-pending"]);
    assert.equal(s.state.threads.a.key, "completed:run_1");
    assert.equal(s.state.threads.a.outcome, "duplicate");
    assert.equal(s.state.threads.a.sentAt, at(MIN), "when the completed wake went out");
    const blocked = s.logs.filter((l) => l.event === "duplicate-wake-blocked");
    assert.deepEqual(blocked.map((l) => [l.threadId, l.status, l.key]), [["a", "completed", "completed:run_1"]]);
  });

  it("that wake is still re-sent while the bot has not read the thread since it went out, and not once it has", async () => {
    const unread = await endQuestionEnd();
    await unread.tick(RESEND_FIRST_MS);
    await unread.run();
    assert.deepEqual(unread.posts.map((p) => [p.status, p.resend]), [["completed", undefined], ["question-pending", undefined], ["completed", 1]]);
    const read = await endQuestionEnd({ lastReadAt: () => at(MIN + 30_000) });
    await read.tick(RESEND_FIRST_MS);
    await read.run();
    assert.deepEqual(read.posts.map((p) => p.status), ["completed", "question-pending"]);
  });

  it("a duplicate carries on from its wake's re-send count instead of starting over", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ threads: [shell()] });
    await s.run();
    await s.tick(RESEND_FIRST_MS);
    await s.run();
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: at(MIN) } }) }]);
    await s.run();
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell() }]);
    await s.run();
    assert.equal(s.state.threads.a.outcome, "duplicate");
    assert.equal(s.state.threads.a.resends, 1);
    await s.run();
    assert.equal(s.posts.length, 3, "not re-sent again at once, as a fresh count would");
    await s.tick(RESEND_EVERY_MS);
    await s.run();
    assert.deepEqual(s.posts.map((p) => [p.status, p.resend]), [["completed", undefined], ["completed", 1], ["question-pending", undefined], ["completed", 2]]);
  });

  it("still re-sends a wake the bot has not read, and wakes for the next run", async () => {
    const s = setup();
    s.core.applyHttpSnapshot({ threads: [shell()] });
    await s.run();
    await s.tick(RESEND_FIRST_MS + MIN);
    await s.run();
    assert.deepEqual(s.posts.map((p) => [p.status, p.resend]), [["completed", undefined], ["completed", 1]]);
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "run_2", latestRunCompletedAt: at(40 * MIN) }) }]);
    await s.run();
    assert.equal(s.posts.length, 3);
    assert.equal(s.posts[2].status, "completed");
    assert.ok(!s.logs.some((l) => l.event === "duplicate-wake-blocked"));
  });
});

describe("single wake: restart right after a wake went out", () => {
  /** Watcher 1 sends the turn's completed wake; returns the state file it leaves behind. */
  async function firstWatcher() {
    const s = setup();
    s.core.applyHttpSnapshot({ threads: [shell()] });
    await s.run();
    assert.deepEqual(s.posts.map((p) => p.status), ["completed"]);
    return s.state;
  }

  // lastSeenAt is written now and then, so on disk it may be newer than the wake (written after it) or
  // older than the turn's end (the write before the turn ended), while the wake's record is always there.
  for (const [order, lastSeenAt] of [
    ["after the wake", at(MIN + 10_000)],
    ["before the turn ended", at(-MIN)],
  ]) {
    for (const settled of [false, true]) {
      it(`sends nothing more for that turn (lastSeenAt written ${order}, thread ${settled ? "settled" : "unsettled"} since)`, async () => {
        const left = structuredClone(await firstWatcher());
        left.lastSeenAt = lastSeenAt;
        const s = setup({ state: left, nowMs: Date.parse(at(5 * MIN)), previousSeenAt: lastSeenAt });
        const live = shell(settled ? { settledAt: at(2 * MIN) } : {});
        s.core.applyHttpSnapshot({ threads: [live] });
        await s.run();
        // Past the stall window: no unwoken stall either.
        await s.tick(25 * MIN);
        await s.run();
        assert.deepEqual(s.posts, []);
        assert.equal(s.state.finalWatch, undefined, "no final wake owed");
        if (!settled) {
          // The watcher still wakes for the next turn.
          s.core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "run_2", latestRunCompletedAt: at(31 * MIN) }) }]);
          await s.run();
          assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["completed", undefined]]);
        }
      });
    }
  }
});

describe("single wake: skip logs", () => {
  it("logs a wake skipped while a user message is being classified once, not on every pass", async () => {
    // The user-message check never answers, so the thread's wakes wait; its unwoken stall is planned
    // on every pass past the window and skipped each time.
    const s = setup({ state: { createdAt: T0, threads: {}, userSeen: { a: at(-3 * MIN) } }, fetchProjection: () => new Promise(() => {}) });
    s.core.applyHttpSnapshot({ threads: [shell()] });
    await s.run();
    await s.tick(21 * MIN);
    for (let i = 0; i < 4; i++) await s.run();
    assert.deepEqual(s.posts, []);
    assert.equal(s.logs.filter((l) => l.event === "skip-checking").length, 1);
  });
});
