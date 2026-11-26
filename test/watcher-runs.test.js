import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import {
  createWatcherCore,
  MAX_RESENDS,
  RESEND_EVERY_MS,
  RESEND_FIRST_MS,
} from "../lib/watcher/core/index.js";

const T0 = "2026-10-21T07:00:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
const at = (ms) => new Date(Date.parse("2026-10-21T08:00:00.000Z") + ms).toISOString();
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

function shell(overrides = {}) {
  return { id: "a", projectId: "p", title: "T a", status: "completed", latestRunId: "r6", activeRunId: null, latestRunCompletedAt: at(0), pendingRuntimeRequest: null, ...overrides };
}

/**
 * Core with fakes. `clock.now` drives time; `later` timers run on `tick`. `sent` is what
 * readSent returns; `readAt` is the bot's last `read`; `runs` is the projection's run list.
 */
function setup({ dryRun = false, takeovers = {} } = {}) {
  const clock = { now: Date.parse(at(0)) };
  const posts = [];
  const logs = [];
  const timers = [];
  const env = { sent: {}, readAt: null, runs: [], fetchFails: 0 };
  const state = { createdAt: T0, threads: {} };
  const core = createWatcherCore({
    pendingWork,
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: { wakePolicy: "all" },
    state,
    baseline: false,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: dryRun ? {} : { CoreBot: ENTRY } }),
    post: async (_entry, payload) => {
      posts.push(payload);
      if (env.gate) await env.gate;
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    dryRun,
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchProjection: async () => {
      if (env.projGate) await env.projGate;
      if (env.fetchFails > 0) {
        env.fetchFails--;
        throw new Error("ws down");
      }
      return { runs: env.runs, messages: [] };
    },
    readSent: () => ({ messages: new Map(), requests: new Map(), waiting: new Set(), seen: new Map(), ...env.sent }),
    lastReadAt: () => env.readAt,
    readTakeovers: () => ({ threads: takeovers }),
    updateTakeover: () => null,
  });
  const tick = async (ms = 0) => {
    clock.now += ms;
    for (const t of timers.splice(0).filter((x) => x.due <= clock.now)) t.fn();
    await flush();
  };
  return { core, posts, logs, state, env, clock, tick, timers };
}

describe("watcher: run ends hidden behind a queued follow-up", () => {
  it("sends the earlier run's end once, before the queued run's", async () => {
    const { core, posts, env, tick } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    // As traced live: the follow-up becomes the latest run while r7 still runs, then r7 ends unseen.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunCompletedAt: null }) }]);
    await core.evaluate();
    assert.equal(posts.length, 0, "r7 is still running");
    env.runs = [
      { id: "r7", status: "completed", completedAt: at(10) },
      { id: "r8", status: "queued" },
    ];
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: null, latestRunCompletedAt: null }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.at]), [["completed", at(10)]]);
    // r8 runs and fails: sent after r7, and r7 never again.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ status: "failed", latestRunId: "r8", activeRunId: null, latestRunCompletedAt: at(20) }) }]);
    await core.evaluate();
    await tick();
    assert.deepEqual(posts.map((p) => p.status), ["completed", "failed"]);
    await core.evaluate();
    assert.equal(posts.length, 2);
  });

  it("holds the newer state until the hidden end is known, even when both ended", async () => {
    const { core, posts, env, tick } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    env.fetchFails = 1;
    env.runs = [{ id: "r7", status: "interrupted", completedAt: at(5) }];
    // The poll after a stream outage already shows r8 completed.
    core.applyHttpSnapshot({ snapshotSequence: 9, threads: [shell({ latestRunId: "r8", latestRunCompletedAt: at(30) })] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0, "lookup failed: r8 waits for r7");
    await tick(10_000);
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["interrupted", "completed"]);
  });

  it("gives up on a run it cannot find and moves on", async () => {
    const { core, posts, logs } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyHttpSnapshot({ snapshotSequence: 2, threads: [shell({ latestRunId: "r8", latestRunCompletedAt: at(30) })] });
    await core.evaluate();
    await flush();
    assert.ok(logs.some((l) => l.event === "run-end-unknown" && l.reason === "not-found"));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });
});

const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", childThreadId: "thread:delegated-task:x" };

describe("watcher: completed wake held for a delegated task (review follow-ups)", () => {
  it("does not send a hidden run's completed end while a delegated task is pending", async () => {
    const { core, posts, env, state, tick } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunCompletedAt: null }) }]);
    await core.evaluate();
    env.runs = [
      { id: "r7", status: "completed", completedAt: at(10) },
      { id: "r8", status: "queued" },
    ];
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: null, latestRunCompletedAt: null, pendingBackgroundTasks: [SUBAGENT] }) },
    ]);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a.outcome, "delegated-pending");
    // The queued run fails: that is sent as usual, and the held end never.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ status: "failed", latestRunId: "r8", activeRunId: null, latestRunCompletedAt: at(20) }) }]);
    await core.evaluate();
    await tick();
    assert.deepEqual(posts.map((p) => p.status), ["failed"]);
  });

  it("drops a completion queued behind another delivery once the thread is seen held for a task", async () => {
    const { core, posts, env, tick } = setup();
    let open;
    env.gate = new Promise((r) => (open = r));
    // An approval wake is in flight (its POST stays open) ...
    core.applyHttpSnapshot({
      snapshotSequence: 1,
      threads: [shell({ status: "waiting", latestRunId: "r1", activeRunId: "r1", latestRunCompletedAt: null, pendingRuntimeRequest: { id: "q1", kind: "permission", createdAt: at(1) } })],
    });
    core.evaluate(); // not awaited: it settles with the open POST
    await flush();
    // ... r1 completes meanwhile (queued behind it), then shows a delegated task, then the task's result starts r2.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(10) }) }]);
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(10), pendingBackgroundTasks: [SUBAGENT] }) }]);
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 4, thread: shell({ status: "running", latestRunId: "r2", activeRunId: "r2", latestRunCompletedAt: null, pendingBackgroundTasks: [] }) },
    ]);
    open();
    await tick();
    assert.deepEqual(posts.map((p) => p.status), ["approval-pending"], "the stale r1 completion is not sent after the thread moved on");
  });
});

describe("watcher: delegated hold, races", () => {
  it("drops a completion already scheduled in the same chunk once that chunk shows the hold and the next run", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r1", activeRunId: "r1", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(10) }) },
      { kind: "thread.updated", sequence: 3, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(10), pendingBackgroundTasks: [SUBAGENT] }) },
      { kind: "thread.updated", sequence: 4, thread: shell({ status: "running", latestRunId: "r2", activeRunId: "r2", latestRunCompletedAt: null, pendingBackgroundTasks: [] }) },
    ]);
    await flush();
    assert.equal(posts.length, 0, "no completed wake for r1 while r2 runs");
  });

  it("still sends a completion seen held once the task ends and the thread stays completed", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r1", activeRunId: "r1", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(10), pendingBackgroundTasks: [SUBAGENT] }) },
    ]);
    await flush();
    assert.equal(posts.length, 0);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(10), pendingBackgroundTasks: [] }) }]);
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a hidden run's end looked up after the task is gone is still not sent", async () => {
    const { core, posts, env, state } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunCompletedAt: null, pendingBackgroundTasks: [SUBAGENT] }) },
    ]);
    await core.evaluate();
    let open;
    env.projGate = new Promise((r) => (open = r));
    env.runs = [
      { id: "r7", status: "completed", completedAt: at(10) },
      { id: "r8", status: "queued" },
    ];
    // r7 ended: its lookup starts (and waits) while the task is still listed ...
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: null, latestRunCompletedAt: null, pendingBackgroundTasks: [SUBAGENT] }) },
    ]);
    core.evaluate();
    // ... then the task is gone and r8 runs before the lookup answers.
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 4, thread: shell({ status: "running", latestRunId: "r8", activeRunId: "r8", latestRunCompletedAt: null, pendingBackgroundTasks: [] }) },
    ]);
    open();
    await flush();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a.outcome, "delegated-pending");
  });
});

describe("watcher: delegated hold, older runs", () => {
  it("an older queued completion stays suppressed when a newer run is held too", async () => {
    const { core, posts, env } = setup();
    let open;
    env.gate = new Promise((r) => (open = r));
    core.applyHttpSnapshot({
      snapshotSequence: 1,
      threads: [shell({ status: "waiting", latestRunId: "r1", activeRunId: "r1", latestRunCompletedAt: null, pendingRuntimeRequest: { id: "q1", kind: "permission", createdAt: at(1) } })],
    });
    core.evaluate(); // not awaited: it settles with the open POST
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(10) }) }]);
    await flush();
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 3, thread: shell({ latestRunId: "r1", latestRunCompletedAt: at(10), pendingBackgroundTasks: [SUBAGENT] }) },
      { kind: "thread.updated", sequence: 4, thread: shell({ status: "running", latestRunId: "r2", activeRunId: "r2", latestRunCompletedAt: null }) },
      { kind: "thread.updated", sequence: 5, thread: shell({ latestRunId: "r2", latestRunCompletedAt: at(20), pendingBackgroundTasks: [SUBAGENT] }) },
    ]);
    open();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["approval-pending"]);
  });

  it("a hidden end whose delivery is already scheduled is dropped when a newer run shows the hold", async () => {
    const { core, posts, env } = setup();
    env.sent = { waiting: new Set(["corebot"]) }; // the bot is mid --wait: nothing goes out yet
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunCompletedAt: null }) }]);
    await core.evaluate();
    env.runs = [
      { id: "r7", status: "completed", completedAt: at(10) },
      { id: "r8", status: "queued" },
    ];
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: null, latestRunCompletedAt: null }) }]);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0, "held by the bot's --wait");
    env.sent = {};
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 4, thread: shell({ latestRunId: "r8", latestRunCompletedAt: at(30) }) },
      { kind: "thread.updated", sequence: 5, thread: shell({ latestRunId: "r8", latestRunCompletedAt: at(30), pendingBackgroundTasks: [SUBAGENT] }) },
    ]);
    await flush();
    assert.equal(posts.length, 0, "neither r7's end nor the held r8 completion is sent");
  });
});

describe("watcher: bot waiting with --wait", () => {
  it("holds the wake while the bot waits and records, not sends, what its wait returned", async () => {
    const { core, posts, logs, env, state, tick } = setup();
    env.sent = { waiting: new Set(["corebot"]) };
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    await core.evaluate();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a, undefined, "left unrecorded while waiting");
    env.sent = { seen: new Map([["corebot", new Set(["completed:r6"])]]) };
    await tick(3_000);
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a.outcome, "seen-by-bot");
    assert.ok(logs.some((l) => l.event === "skip-seen-by-bot"));
  });

  it("still wakes the owner when another bot waited, or the wait saw something else", async () => {
    const { core, posts, env } = setup();
    env.sent = { seen: new Map([["scribebot", new Set(["completed:r6"])], ["corebot", new Set(["completed:r5"])]]) };
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    await core.evaluate();
    assert.equal(posts.length, 1);
  });
});

describe("watcher: re-sending unread wakes", () => {
  async function notified() {
    const s = setup();
    s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    await s.core.evaluate();
    assert.equal(s.posts.length, 1);
    return s;
  }

  it("re-sends after 30 min, then hourly, at most 6 times, marked with the resend count", async () => {
    const { core, posts, tick } = await notified();
    await tick(RESEND_FIRST_MS - 1000);
    await core.evaluate();
    assert.equal(posts.length, 1, "not yet");
    await tick(1000);
    await core.evaluate();
    assert.equal(posts.length, 2);
    assert.equal(posts[1].resend, 1);
    assert.equal(posts[1].status, "completed");
    assert.equal(posts[1].threadId, "a");
    await tick(RESEND_EVERY_MS / 2);
    await core.evaluate();
    assert.equal(posts.length, 2, "hourly, not every poll");
    for (let i = 0; i < 10; i++) {
      await tick(RESEND_EVERY_MS / 2);
      await core.evaluate();
    }
    assert.equal(posts.length, 1 + MAX_RESENDS);
    assert.deepEqual(posts.slice(1).map((p) => p.resend), [1, 2, 3, 4, 5, 6]);
    assert.equal(posts[0].resend, undefined, "the first wake is not marked");
  });

  it("stops once the bot reads the thread", async () => {
    const { core, posts, env, tick, clock } = await notified();
    await tick(RESEND_FIRST_MS);
    await core.evaluate();
    assert.equal(posts.length, 2);
    env.readAt = new Date(clock.now + 1).toISOString();
    await tick(RESEND_EVERY_MS);
    await core.evaluate();
    assert.equal(posts.length, 2);
  });

  it("a read from before the wake doesn't count", async () => {
    const { core, posts, env, tick } = await notified();
    env.readAt = at(-60_000);
    await tick(RESEND_FIRST_MS);
    await core.evaluate();
    assert.equal(posts.length, 2);
  });

  it("stops when the thread is settled, paused, or has moved on", async () => {
    for (const change of ["settled", "paused", "moved-on"]) {
      const { core, posts, tick } = await notified();
      if (change === "settled") core.applyHttpSnapshot({ snapshotSequence: 2, threads: [shell({ settledAt: at(1) })] });
      if (change === "moved-on") core.applyHttpSnapshot({ snapshotSequence: 2, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7" })] });
      if (change === "paused") {
        const s = setup({ takeovers: { a: { bot: "CoreBot", state: "taken-over" } } });
        s.state.threads.a = { bot: "CoreBot", key: "completed:r6", status: "completed", at: at(0), outcome: "notified", payload: { status: "completed" } };
        s.core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
        await s.tick(RESEND_FIRST_MS * 4);
        await s.core.evaluate();
        assert.equal(s.posts.length, 0, change);
        continue;
      }
      await tick(RESEND_FIRST_MS * 4);
      await core.evaluate();
      assert.equal(posts.length, 1, change);
    }
  });

  it("dry run logs the re-sends instead of posting", async () => {
    const { core, logs, tick } = setup({ dryRun: true });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    await core.evaluate();
    await tick(RESEND_FIRST_MS);
    await core.evaluate();
    const dry = logs.filter((l) => l.event === "notify-dry-run");
    assert.deepEqual(dry.map((l) => l.payload.resend), [undefined, 1]);
  });

  it("a dry run makes a real re-send's checks: a wake the bot read since, or a thread that moved on, gets none", async () => {
    for (const change of ["read", "moved-on"]) {
      const { core, logs, env, clock, tick } = setup({ dryRun: true });
      core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
      await core.evaluate();
      if (change === "read") env.readAt = new Date(clock.now + 1).toISOString();
      else core.applyHttpSnapshot({ snapshotSequence: 2, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7" })] });
      await tick(RESEND_FIRST_MS * 4);
      await core.evaluate();
      assert.deepEqual(logs.filter((l) => l.event === "notify-dry-run").map((l) => l.payload.resend), [undefined], change);
    }
  });
});
