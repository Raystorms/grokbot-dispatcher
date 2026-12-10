import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { previousSeenAt, readLastWatcher, stopWatcher } from "../lib/watcher/supervisor.js";
import { MIN, at, RUN, shell, setup, withoutJobs } from "./job-hold-helpers.js";
import { flush } from "./helpers/core-harness.js";

describe("stall coverage: any finished turn without a wake", () => {
  it("a turn held by something unforeseen gets one late stalled wake", async () => {
    // A job scan that never answers holds the completed wake indefinitely.
    const { core, posts, logs, tick } = setup({ stallMs: 20 * MIN, procs: () => new Promise(() => {}) });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(19 * MIN);
    await core.evaluate();
    assert.deepEqual(posts, []);
    await tick(2 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.unwoken, p.pendingTasks]), [["stalled", true, []]]);
    assert.ok(posts[0].idleSec >= 20 * 60);
    assert.ok(posts[0].result, "with the result block");
    assert.ok(logs.some((l) => l.event === "stall-unwoken"));
    await tick(120 * MIN);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1, "once");
  });

  it("counts from when the watcher first saw the turn, so a late catch-up gets its usual wake first", async () => {
    const { core, posts } = setup({ state: { createdAt: "2026-10-21T00:00:00.000Z", threads: {} }, stallMs: 20 * MIN, procs: () => [] });
    core.applyHttpSnapshot({ threads: [shell({ latestRunCompletedAt: at(-90 * MIN) })] });
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a wake that failed to deliver counts as none, but its stall is sent once", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: { a: { bot: "CoreBot", key: `completed:${RUN}`, status: "completed", at: at(MIN), outcome: "failed" } } };
    const { core, posts, tick } = setup({ state, stallMs: 20 * MIN, procs: () => [] });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await tick(21 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    await tick(60 * MIN);
    await core.evaluate();
    assert.equal(posts.length, 1);
  });

  it("no unwoken stall while the bot waits with --wait, nor after its wait returned the turn's end", async () => {
    const sent = { messages: new Map(), waiting: new Set(["corebot"]), seen: new Map() };
    const { core, posts, tick } = setup({ stallMs: 20 * MIN, readSent: () => sent });
    core.applyHttpSnapshot({ threads: [shell({ worktreePath: null })] });
    await core.evaluate();
    await tick(30 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, []);
    sent.waiting = new Set();
    sent.seen = new Map([["corebot", new Set([`completed:${RUN}`])]]);
    await tick(30 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "its wait returned the completion");
  });
});

describe("restart catch-up: final wake for a settled thread", () => {
  const SEEN = at(-5 * MIN);
  const settled = (o = {}) => shell({ settledAt: at(-2 * MIN), worktreePath: null, ...o });

  it("a turn that ended after the previous watcher stopped gets one final wake, even settled", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: SEEN, threads: {} };
    const { core, posts, logs } = setup({ state });
    core.applyHttpSnapshot({ threads: [settled()] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
    assert.ok(posts[0].result, "with the result block");
    assert.ok(logs.some((l) => l.event === "final-wake-watch"));
    // A further restart: already delivered.
    const again = setup({ state: { ...state, lastSeenAt: SEEN } });
    again.core.applyHttpSnapshot({ threads: [settled()] });
    await again.core.evaluate();
    await flush();
    assert.deepEqual(again.posts, []);
  });

  it("a settled thread still running at startup (it restarted the watcher in its final turn) gets it when the turn ends", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const { core, posts } = setup({ state, previousSeenAt: at(-60 * MIN) });
    core.applyHttpSnapshot({ threads: [settled({ status: "running", activeRunId: RUN, latestRunCompletedAt: null })] });
    await core.evaluate();
    assert.deepEqual(posts, []);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: settled({ latestRunCompletedAt: at(30_000) }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.final, p.at]), [["completed", true, at(30_000)]]);
    await core.evaluate();
    assert.equal(posts.length, 1);
  });

  it("nothing for a settled thread whose turn ended before the previous watcher stopped, or was already sent", async () => {
    const state = {
      createdAt: "2026-10-21T07:00:00.000Z",
      lastSeenAt: at(MIN),
      threads: { b: { bot: "CoreBot", key: "completed:run_b", status: "completed", at: at(0), outcome: "notified" } },
    };
    const { core, posts } = setup({ state, tracked: ["a", "b"] });
    core.applyHttpSnapshot({
      threads: [settled(), settled({ id: "b", latestRunId: "run_b", latestRunCompletedAt: at(2 * MIN) })],
    });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "a ended before the previous watcher's last look; b was already delivered");
  });

  it("no final wakes on a first run (baseline) or when the previous watcher's last look is unknown", async () => {
    const fresh = setup({ baseline: true });
    fresh.core.applyHttpSnapshot({ threads: [settled()] });
    await fresh.core.evaluate();
    const unknown = setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {} } });
    unknown.core.applyHttpSnapshot({ threads: [settled()] });
    await unknown.core.evaluate();
    await flush();
    assert.deepEqual([...fresh.posts, ...unknown.posts], []);
  });

  it("watch --stop keeps the stopped watcher's last look for the next one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-last-"));
    const pidFile = path.join(dir, "watch.pid.json");
    const lastFile = path.join(dir, "watch.last.json");
    writeFileSync(pidFile, JSON.stringify({ pid: 2 ** 30, heartbeatAt: at(0), lastPollAt: at(-MIN), lastEventAt: at(-10_000) }));
    const r = stopWatcher({ pidFile, lastFile });
    assert.equal(r.wasRunning, false);
    const last = readLastWatcher({ lastFile });
    assert.equal(last.lastEventAt, at(-10_000));
    assert.equal(previousSeenAt(null, last, { lastPollAt: at(-30 * MIN) }), at(-10_000));
    assert.equal(previousSeenAt(null, undefined), null);
  });
});

describe("restart catch-up: final wakes owed across a restart", () => {
  it("a final wake owed by a watcher that stopped before sending it survives the restart", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(-5 * MIN), threads: {} };
    const first = setup({ state, tracked: ["a"] });
    first.core.applyHttpSnapshot({ threads: [shell({ settledAt: at(-MIN), worktreePath: null })] });
    // Found, and kept before it is sent.
    const sending = first.core.evaluate();
    assert.deepEqual(state.finalWatch, ["a"]);
    await sending;
    await flush();
    await first.core.evaluate();
    assert.equal(state.finalWatch, undefined, "dropped once sent");
    // A watcher that stopped before sending: lastSeenAt is past the turn's end, the owed wake still goes.
    const owed = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(10 * MIN), finalWatch: ["a"], threads: {} };
    const second = setup({ state: owed });
    second.core.applyHttpSnapshot({ threads: [shell({ settledAt: at(-MIN), worktreePath: null })] });
    await second.core.evaluate();
    await flush();
    assert.deepEqual(second.posts.map((p) => p.final), [true]);
  });

  it("a thread running unsettled at startup that settles before its turn ends still gets the final wake", async () => {
    const { core, posts } = setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {} } });
    core.applyHttpSnapshot({ threads: [shell({ status: "running", activeRunId: RUN, latestRunCompletedAt: null, worktreePath: null })] });
    await core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ settledAt: at(20_000), latestRunCompletedAt: at(30_000), worktreePath: null }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("a final-watch thread that ends unsettled, then settles before its usual wake goes out, still gets the final wake", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(-20 * MIN), threads: {} };
    const { core, posts } = setup({ state });
    core.applyHttpSnapshot({ threads: [shell({ status: "running", activeRunId: RUN, latestRunCompletedAt: null, settledAt: at(-MIN), worktreePath: null })] });
    await core.evaluate();
    assert.deepEqual(state.finalWatch, ["a"]);
    // Ends unsettled: kept watched until that end is recorded.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ worktreePath: null, settledAt: null }) }]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ worktreePath: null, settledAt: at(20_000) }) }]);
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1, JSON.stringify(posts.map((p) => [p.status, p.final])));
    assert.equal(posts[0].status, "completed");
  });

  it("restart: a turn that ended unseen and unsettled, then settled while its wake was held, gets a final wake", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(-5 * MIN), threads: {} };
    const { core, posts, logs } = setup({ state });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "held for the replay");
    assert.ok(logs.some((l) => l.event === "hold-background-jobs"));
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ settledAt: at(MIN) }) }]);
    for (let i = 0; i < 3; i++) {
      await core.evaluate();
      await flush();
    }
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("a turn whose wake gave up delivering, then settled, still gets its final wake after a restart", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(-5 * MIN), threads: {} };
    const posts = [];
    const res = { ok: false, status: 503, attempts: 1 };
    const post = async (_e, payload) => {
      posts.push(payload);
      return { ...res };
    };
    const { core, tick } = setup({ state, procs: withoutJobs, deps: { post } });
    core.applyHttpSnapshot({ threads: [shell()] });
    for (let i = 0; i < 6; i++) {
      await core.evaluate();
      await tick(MIN);
    }
    assert.equal(state.threads.a?.outcome, "failed");
    assert.deepEqual(state.finalWatch, ["a"], "still owed");
    Object.assign(res, { ok: true, status: 200 });
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ settledAt: at(10 * MIN) }) }]);
    for (let i = 0; i < 4; i++) {
      await core.evaluate();
      await tick(MIN);
    }
    assert.deepEqual(posts.filter((p) => p.final).map((p) => p.status), ["completed"]);
    assert.equal(state.finalWatch, undefined);
  });
});
