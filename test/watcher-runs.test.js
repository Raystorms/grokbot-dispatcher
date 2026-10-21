import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createWatcherCore,
  MAX_RESENDS,
  RESEND_EVERY_MS,
  RESEND_FIRST_MS,
} from "../lib/watcher-core.js";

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
    state,
    baseline: false,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: dryRun ? {} : { CoreBot: ENTRY } }),
    post: async (_entry, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    dryRun,
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchProjection: async () => {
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
});
