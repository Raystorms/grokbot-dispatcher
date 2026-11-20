import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { STALLED_STATUS } from "../lib/wake/statuses.js";

const MIN = 60_000;
const T_DONE = "2026-10-21T08:00:00.000Z";
const DONE_MS = Date.parse(T_DONE);
const at = (ms) => new Date(DONE_MS + ms).toISOString();
const RUN = "run:thread:a:ordinal:3";
const WT = "/Users/me/.t3/worktrees/corebot-1";

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

/** A completed shell thread with a worktree path. */
const shell = (o = {}) => ({
  id: "a", projectId: "p", title: "T", status: "completed",
  latestRunId: RUN, activeRunId: null,
  latestRunStartedAt: at(-15 * MIN),
  latestRunCompletedAt: T_DONE,
  pendingRuntimeRequest: null, branch: "corebot/feature",
  worktreePath: WT, pendingBackgroundTasks: [],
  ...o,
});

const projection = () => ({
  runs: [],
  visibleTurnItems: [{ position: 1, item: { id: "m1", type: "assistant_message", runId: RUN, text: "Done.", completedAt: T_DONE } }],
  checkpoints: [],
});

/** Fake worktreeSignals result with a long-running process. */
const signalsWithStall = () => ({
  dirty: true,
  processes: [{ pid: 42, elapsedSec: 35 * 60, comm: "node", cmd: "node scripts/long.mjs" }],
});

/** Fake worktreeSignals result: dirty but no long-running process. */
const signalsClean = () => ({ dirty: false, processes: [] });
const signalsDirtyNoProcess = () => ({ dirty: true, processes: [] });

/** Set up a watcher core with a fake worktreeSignals dep. */
function setup({ worktreeStallMs = 10 * MIN, worktreeSignals = null, state, baseline = false } = {}) {
  const clock = { now: DONE_MS + 1_000 };
  const posts = [];
  const logs = [];
  const timers = [];
  const st = state ?? { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
  const core = createWatcherCore({
    pendingWork,
    wakeDefaults: { wakePolicy: "all" },
    state: st,
    baseline,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } } }),
    post: async (_e, payload) => { posts.push(payload); return { ok: true, status: 200, attempts: 1 }; },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection: async () => projection(),
    headCommit: async () => null,
    ...(worktreeSignals ? { worktreeSignals } : {}),
    worktreeStallMs,
  });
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
  return { core, posts, logs, state: st, clock, tick, timers };
}

describe("worktree stall detection", () => {
  it("sends no stalled wake when worktreeSignals is not provided", async () => {
    const { core, posts } = setup({ worktreeSignals: null });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].status, "completed");
    // Tick past stall window — still no stalled wake.
    const { tick } = setup({ worktreeSignals: null });
    const { core: core2, posts: posts2 } = setup({ worktreeSignals: null });
    core2.applyHttpSnapshot({ threads: [shell()] });
    await core2.evaluate();
    await tick(20 * MIN);
    await core2.evaluate();
    await flush();
    assert.ok(posts2.every((p) => p.status === "completed"), "no stalled wake without worktreeSignals");
  });

  it("sends completed immediately, then stalled after the window when signals indicate a stall", async () => {
    let signalsCalled = false;
    const worktreeSignals = async () => { signalsCalled = true; return signalsWithStall(); };
    const { core, posts, logs, state, tick } = setup({ worktreeSignals });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1, "completed sent immediately");
    assert.equal(posts[0].status, "completed");
    assert.ok(!signalsCalled, "worktreeSignals not called yet (within stall window)");

    await tick(10 * MIN + 100);
    await flush();
    assert.ok(signalsCalled, "worktreeSignals called after window");
    assert.equal(posts.length, 2, "stalled wake sent after check");
    const stall = posts[1];
    assert.equal(stall.status, STALLED_STATUS);
    assert.equal(stall.worktreeDirty, true);
    assert.ok(stall.stalledProcess, "stalledProcess field present");
    assert.equal(stall.stalledProcess.pid, 42);
    assert.equal(stall.stalledProcess.elapsedMin, 35);
    assert.ok(stall.stalledProcess.cmd.includes("long.mjs"), "cmd included");
    assert.ok(typeof stall.idleSec === "number", "idleSec present");
    assert.ok(typeof stall.idleSince === "string", "idleSince present");
    assert.equal(stall.pendingTasks?.length ?? 0, 0, "no pendingTasks");
    assert.equal(state.worktreeStalls?.a?.runId, RUN, "persisted in worktreeStalls");
    const log = logs.find((l) => l.event === "stall-worktree-found");
    assert.ok(log, "stall-worktree-found logged");
    assert.equal(log.pid, 42);
  });

  it("a timed sleep whose end is still ahead is no hang: no stalled wake for it (lib/watcher/core/waits.js)", async () => {
    // Sleeping 35 minutes into a 60-minute sleep, in a dirty worktree.
    const worktreeSignals = async () => ({ dirty: true, processes: [{ pid: 43, elapsedSec: 35 * 60, comm: "sleep", cmd: "sleep 3600" }] });
    const { core, posts, tick } = setup({ worktreeSignals });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(10 * MIN + 100);
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("what runs after a sleep is checked once the sleep is over (sleep 3600 && ./deploy.sh): a hang there still wakes", async () => {
    let checks = 0;
    // 35 minutes into the sleep, then the deploy that follows it hangs.
    const worktreeSignals = async () => {
      checks++;
      return checks === 1
        ? { dirty: true, processes: [{ pid: 43, elapsedSec: 35 * 60, comm: "bash", cmd: "bash -c sleep 3600 && ./deploy.sh" }] }
        : { dirty: true, processes: [{ pid: 44, elapsedSec: 40 * 60, comm: "deploy.sh", cmd: "./deploy.sh" }] };
    };
    const { core, posts, state, tick } = setup({ worktreeSignals });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(10 * MIN + 100);
    await flush();
    assert.equal(checks, 1);
    // A direct state read: whether the run was decided is only kept there (a decided run is never checked again, also
    // after a restart), and that is the bug this guards against.
    assert.equal(state.worktreeStalls?.a, undefined, "not decided while the sleep runs");
    await tick(40 * MIN);
    await core.evaluate();
    await flush();
    assert.equal(checks, 2);
    assert.deepEqual(posts.filter((p) => !p.resend).map((p) => p.status), ["completed", STALLED_STATUS]);
  });

  it("a thread in a low-usage pause: the worktree is checked only once its resume plus the window has passed", async () => {
    let checks = 0;
    const worktreeSignals = async () => {
      checks++;
      return signalsWithStall();
    };
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {}, pauses: { a: { bot: "CoreBot", phase: "paused", resumeAt: at(30 * MIN) } } };
    const { core, posts, tick } = setup({ worktreeSignals, state });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(30 * MIN);
    await flush();
    assert.equal(checks, 0, "not looked at while the thread waits to resume");
    // (Re-sends of the unread completed wake, under `all`, left out.)
    assert.deepEqual(posts.filter((p) => !p.resend).map((p) => p.status), ["completed"]);
    await tick(10 * MIN + 100);
    await flush();
    assert.equal(checks, 1);
    // The next pass sends what the check found (the poll's, here).
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.filter((p) => !p.resend).map((p) => p.status), ["completed", STALLED_STATUS]);
  });

  it("sends only one stalled wake even if evaluate is called repeatedly", async () => {
    const worktreeSignals = async () => signalsWithStall();
    const { core, posts, tick } = setup({ worktreeSignals });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await tick(10 * MIN + 100);
    await flush();
    assert.equal(posts.filter((p) => p.status === STALLED_STATUS).length, 1, "stalled sent once");
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
    assert.equal(posts.filter((p) => p.status === STALLED_STATUS).length, 1, "still only one stalled");
  });

  it("does not send stalled wake when worktree is clean", async () => {
    const worktreeSignals = async () => signalsClean();
    const { core, posts, tick } = setup({ worktreeSignals });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await tick(10 * MIN + 100);
    await flush();
    assert.ok(posts.every((p) => p.status === "completed"), "no stalled wake for clean worktree");
  });

  it("does not send stalled wake when dirty but no long-running process", async () => {
    const worktreeSignals = async () => signalsDirtyNoProcess();
    const { core, posts, tick } = setup({ worktreeSignals });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await tick(10 * MIN + 100);
    await flush();
    assert.ok(posts.every((p) => p.status === "completed"), "no stalled wake without long-running process");
  });

  it("does not send stalled wake when thread has no worktreePath", async () => {
    const worktreeSignals = async () => signalsWithStall();
    const { core, posts, tick } = setup({ worktreeSignals });
    core.applyHttpSnapshot({ threads: [shell({ worktreePath: null })] });
    await core.evaluate();
    await tick(15 * MIN);
    await flush();
    assert.ok(posts.every((p) => p.status === "completed"), "no stalled wake without worktreePath");
  });

  it("does not re-send stalled wake after watcher restart (state.worktreeStalls persisted)", async () => {
    // Simulate a previous watcher that already sent the stall.
    const prevState = {
      createdAt: "2026-10-21T07:00:00.000Z",
      threads: { a: { bot: "CoreBot", key: `stalled:${RUN}`, status: "stalled", at: T_DONE, outcome: "notified" } },
      worktreeStalls: { a: { runId: RUN, sentAt: T_DONE } },
    };
    let signalsCalled = false;
    const worktreeSignals = async () => { signalsCalled = true; return signalsWithStall(); };
    const { core, posts, tick } = setup({ worktreeSignals, state: prevState });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await tick(15 * MIN);
    await flush();
    assert.ok(!signalsCalled, "worktreeSignals not called when already persisted");
    assert.ok(posts.every((p) => p.status !== STALLED_STATUS), "no stalled wake on restart");
  });

  it("picks the longest-running process when multiple are in the worktree", async () => {
    const worktreeSignals = async () => ({
      dirty: true,
      processes: [
        { pid: 10, elapsedSec: 6 * 60, comm: "node", cmd: "node a.mjs" },
        { pid: 20, elapsedSec: 45 * 60, comm: "npm", cmd: "npm test" },
        { pid: 30, elapsedSec: 8 * 60, comm: "bash", cmd: "bash build.sh" },
      ],
    });
    const { core, posts, tick } = setup({ worktreeSignals });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await tick(10 * MIN + 100);
    await flush();
    const stall = posts.find((p) => p.status === STALLED_STATUS);
    assert.ok(stall, "stalled wake sent");
    assert.equal(stall.stalledProcess.pid, 20, "picks the longest-running process");
    assert.equal(stall.stalledProcess.elapsedMin, 45);
  });

  it("clears state when thread moves on to a new run", async () => {
    let callCount = 0;
    const worktreeSignals = async () => { callCount++; return signalsWithStall(); };
    const { core, posts, state, tick, clock } = setup({ worktreeSignals });
    const sh = shell();
    core.applyHttpSnapshot({ threads: [sh] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1, "completed sent");

    // Thread starts a new run before the stall window fires.
    clock.now = DONE_MS + 5 * MIN;
    const RUN2 = "run:thread:a:ordinal:4";
    const newShell = shell({ latestRunId: RUN2, status: "running", activeRunId: RUN2, latestRunStartedAt: at(5 * MIN), latestRunCompletedAt: null });
    core.applyHttpSnapshot({ threads: [newShell] });
    await core.evaluate();
    await tick(15 * MIN);
    await flush();
    assert.ok(!posts.some((p) => p.status === STALLED_STATUS && p.threadId === "a"), "no stalled wake for moved-on thread");
  });
});
