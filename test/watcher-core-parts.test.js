import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore, MAX_DELIVERY_ROUNDS, USER_RECHECK_MS } from "../lib/watcher/core/index.js";

// Paths where one part of the watcher core hands a decision to another (a final or stepped-in wake that is
// recorded instead of sent, a user-message check that fails), seen through createWatcherCore only.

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

/** A core on a fake clock with in-memory takeovers; `later` timers run on `tick`. */
function setup({ state, bots = { CoreBot: ENTRY }, takeovers = {}, fetchProjection, dryRun = false, tracked = ["a"], fail = () => false } = {}) {
  const clock = { now: Date.parse(at(MIN)) };
  const posts = [];
  const logs = [];
  const timers = [];
  const store = { threads: { ...takeovers } };
  const st = state ?? { createdAt: T0, threads: {} };
  const settled = { threads: {} };
  const core = createWatcherCore({
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: { wakePolicy: "all" },
    state: st,
    settled,
    baseline: false,
    persist: () => {},
    readTracked: () => tracked.map((threadId) => ({ bot: "CoreBot", threadId })),
    readConfig: () => ({ bots, userName: "Alex" }),
    post: async (_e, payload) => {
      posts.push(payload);
      return fail() ? { ok: false, status: 503, attempts: 1, error: "HTTP 503" } : { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    dryRun,
    ...(fetchProjection
      ? {
          fetchProjection,
          readSent: () => ({ messages: new Map(), requests: new Map() }),
          readTakeovers: () => store,
          updateTakeover: (threadId, fn) => {
            const next = fn(store.threads[threadId] ?? null);
            if (next) store.threads[threadId] = next;
            else delete store.threads[threadId];
          },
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
  };
  return { core, posts, logs, store, state: st, settled, flush, tick };
}

describe("watcher core parts: decisions handed between parts", () => {
  it("a final wake owed to a bot with no webhook is recorded as no-config, logged once, and not watched again", async () => {
    // The turn ended after the previous watcher last heard from T3, and the thread is settled now.
    const state = { createdAt: T0, lastSeenAt: at(-5 * MIN), threads: {} };
    const { core, posts, logs, settled } = setup({ state, bots: {} });
    core.applyHttpSnapshot({ threads: [shell({ settledAt: at(30_000) })] });
    await core.evaluate();
    await core.evaluate();
    assert.deepEqual(posts, []);
    assert.equal(state.finalWatch, undefined, "decided: no longer owed");
    // Decided and settled: moved to the Settled section with that record.
    assert.equal(state.threads.a, undefined);
    assert.equal(settled.threads.a.record.outcome, "no-config");
    assert.equal(settled.threads.a.record.key, "completed:run_1");
    assert.equal(logs.filter((l) => l.event === "skip-no-config").length, 1);
  });

  it("a final wake is recorded as paused, not sent, while the user has the thread", async () => {
    const state = { createdAt: T0, lastSeenAt: at(-5 * MIN), threads: {}, userSeen: { a: at(-2 * MIN) } };
    const { core, posts, settled } = setup({
      state,
      fetchProjection: async () => ({ visibleTurnItems: [], runtimeRequests: [] }),
      takeovers: { a: { bot: "CoreBot", state: "paused", since: at(-MIN), messageId: "m1", at: at(-MIN), notified: true } },
    });
    core.applyHttpSnapshot({ threads: [shell({ settledAt: at(30_000) })] });
    await core.evaluate();
    await core.evaluate();
    assert.deepEqual(posts, []);
    assert.equal(settled.threads.a.record.outcome, "paused");
    assert.equal(state.finalWatch, undefined);
  });

  it("a stepped-in wake in a dry run is logged and marked sent, never posted", async () => {
    const { core, posts, logs, store } = setup({
      dryRun: true,
      state: { createdAt: T0, threads: {}, userSeen: { a: at(-2 * MIN) } },
      fetchProjection: async () => ({ visibleTurnItems: [], runtimeRequests: [] }),
      takeovers: { a: { bot: "CoreBot", state: "paused", since: at(-MIN), messageId: "m1", at: at(-MIN), notified: false } },
    });
    core.applyHttpSnapshot({ threads: [shell({ status: "running", activeRunId: "run_1", latestRunCompletedAt: null })] });
    await core.evaluate();
    assert.deepEqual(posts, []);
    const dry = logs.filter((l) => l.event === "notify-dry-run").map((l) => [l.payload.status, l.payload.text]);
    assert.deepEqual(dry, [["user-stepped-in", "Alex stepped in"]]);
    assert.equal(store.threads.a.notified, true);
    assert.equal(core.stats.notified, 1);
  });

  it("a stepped-in wake for a bot with no webhook is marked no-config, not retried", async () => {
    const { core, posts, logs, store } = setup({
      bots: {},
      state: { createdAt: T0, threads: {}, userSeen: { a: at(-2 * MIN) } },
      fetchProjection: async () => ({ visibleTurnItems: [], runtimeRequests: [] }),
      takeovers: { a: { bot: "CoreBot", state: "paused", since: at(-MIN), messageId: "m1", at: at(-MIN), notified: false } },
    });
    core.applyHttpSnapshot({ threads: [shell({ status: "running", activeRunId: "run_1", latestRunCompletedAt: null })] });
    await core.evaluate();
    await core.evaluate();
    assert.deepEqual(posts, []);
    assert.equal(store.threads.a.notified, "no-config");
    assert.deepEqual(logs.filter((l) => l.event === "skip-no-config").map((l) => l.status), ["user-stepped-in"]);
  });

  it("a user-message check whose projection read keeps failing is given up on, and the held wake then goes out", async () => {
    const { core, posts, logs, tick, flush } = setup({
      state: { createdAt: T0, threads: {}, userSeen: { a: at(-2 * MIN) } },
      fetchProjection: async () => {
        throw new Error("projection unavailable");
      },
    });
    // A user message newer than the mark: the completion waits while it is classified.
    core.applyHttpSnapshot({ threads: [shell({ latestUserMessageAt: at(-MIN) })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "held while the message may be the user stepping in");
    for (let i = 0; i < MAX_DELIVERY_ROUNDS; i++) await tick(USER_RECHECK_MS);
    await core.evaluate();
    await flush();
    assert.equal(logs.filter((l) => l.event === "user-check-failed").length, MAX_DELIVERY_ROUNDS);
    assert.deepEqual(
      logs.filter((l) => l.event === "user-check-gave-up").map((l) => [l.reason, l.attempts]),
      [["fetch-failed", MAX_DELIVERY_ROUNDS]],
    );
    // Its result block can't read the projection either: it goes out with what the shell knows.
    assert.deepEqual(posts.map((p) => [p.status, p.result?.partial]), [["completed", true]]);
  });
});

describe("watcher core parts: what is kept per thread goes with the thread", () => {
  /** Thread "a" leaves T3 and no bot tracks it (gone, so pruned), then comes back the same. */
  async function goneAndBack(s, tracked, thread) {
    tracked.length = 0;
    s.core.applyStreamValues([{ kind: "thread.removed", sequence: 10, threadId: "a" }]);
    await s.core.evaluate();
    tracked.push("a");
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 11, thread }]);
    await s.core.evaluate();
    await s.flush();
  }

  it("a wake's failed delivery rounds are dropped with its thread: one that comes back counts afresh", async () => {
    const tracked = ["a"];
    const s = setup({ tracked, fail: () => true });
    s.core.applyHttpSnapshot({ threads: [shell()] });
    for (let i = 0; i < MAX_DELIVERY_ROUNDS - 1; i++) {
      await s.core.evaluate();
      await s.flush();
    }
    assert.equal(s.logs.filter((l) => l.event === "notify-failed").length, MAX_DELIVERY_ROUNDS - 1);
    await goneAndBack(s, tracked, shell());
    assert.equal(s.logs.filter((l) => l.event === "notify-failed").length, MAX_DELIVERY_ROUNDS);
    assert.deepEqual(s.logs.filter((l) => l.event === "notify-gave-up"), [], "not given up after one more round");
    assert.equal(s.state.threads.a, undefined, "still unrecorded: retried on the next pass");
  });

  it("a stepped-in wake's failed rounds are dropped with its thread too", async () => {
    const tracked = ["a"];
    const s = setup({
      tracked,
      fail: () => true,
      state: { createdAt: T0, threads: {}, userSeen: { a: at(-2 * MIN) } },
      fetchProjection: async () => ({ visibleTurnItems: [], runtimeRequests: [] }),
      takeovers: { a: { bot: "CoreBot", state: "paused", since: at(-MIN), messageId: "m1", at: at(-MIN), notified: false } },
    });
    const thread = shell({ status: "running", activeRunId: "run_1", latestRunCompletedAt: null });
    s.core.applyHttpSnapshot({ threads: [thread] });
    for (let i = 0; i < MAX_DELIVERY_ROUNDS - 1; i++) {
      await s.core.evaluate();
      await s.flush();
    }
    assert.equal(s.posts.filter((p) => p.status === "user-stepped-in").length, MAX_DELIVERY_ROUNDS - 1);
    await goneAndBack(s, tracked, thread);
    assert.equal(s.posts.filter((p) => p.status === "user-stepped-in").length, MAX_DELIVERY_ROUNDS);
    assert.deepEqual(s.logs.filter((l) => l.event === "notify-backoff"), [], "no back-off after one more round");
  });
});
