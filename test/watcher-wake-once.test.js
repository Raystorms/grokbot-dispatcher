// One wake per finished turn: never again for a turn the bot was told of, after a watcher restart (the state file read
// back, for every backend's file) or from the idle-for-a-day reminder; a turn whose end never reached the bot still
// gets the reminder.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withHome } from "./cli-env.js";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { deriveNotifyState, IDLE_UNSETTLED_MS } from "../lib/watcher/core/planning.js";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";
import { MAX_DELIVERY_ROUNDS } from "../lib/watcher/core/constants.js";
import { beginWait, endWait, sentByThread } from "../lib/state/sent-log.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T_DONE = "2026-10-29T15:00:00.000Z";
const DONE_MS = Date.parse(T_DONE);
const at = (ms) => new Date(DONE_MS + ms).toISOString();
const WT = "/Users/me/app-wt-CoreBot-1";
/** Each backend's run ids, as its feed makes them. */
const RUNS = { t3: "run:thread:a:ordinal:3", claude: "a:turn:2", codex: "a:turn:2" };

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const shell = (runId, o = {}) => ({
  id: "a",
  projectId: "p",
  title: "T",
  status: "completed",
  latestRunId: runId,
  activeRunId: null,
  latestRunStartedAt: at(-15 * MIN),
  latestRunCompletedAt: T_DONE,
  pendingRuntimeRequest: null,
  worktreePath: WT,
  pendingBackgroundTasks: [],
  ...o,
});

/**
 * One watcher run of `backend`'s lane: its state read from the backend's own state file and written back to it (as
 * lib/watcher/lane.js does), on a shared fake clock, with the default wake policy. `post` answers each delivery
 * (default: delivered).
 */
function watcher(backend, clock, { post, worktreeSignals, readSent } = {}) {
  const held = readNotifyState({ backend });
  held.state.createdAt ??= at(-HOUR);
  const posts = [];
  const timers = [];
  const core = createWatcherCore({
    state: held.state,
    baseline: false,
    persist: () => writeNotifyState(held.state, { backend }),
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return post ? post(payload) : { ok: true, status: 200, attempts: 1 };
    },
    log: () => {},
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection: async () => ({ runs: [], visibleTurnItems: [], checkpoints: [] }),
    headCommit: async () => null,
    ...(readSent ? { readSent } : {}),
    ...(worktreeSignals ? { worktreeSignals, worktreeStallMs: 10 * MIN } : {}),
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
    await core.evaluate();
    await flush();
  };
  const show = async (thread) => {
    core.applyHttpSnapshot({ threads: [thread] });
    await core.evaluate();
    await flush();
  };
  /** The watcher stops: what it has pending goes to its state file. */
  const stop = () => core.flushPersist();
  return { core, posts, tick, show, stop };
}

const home = () => realpathSync(mkdtempSync(path.join(tmpdir(), "gd-wake-once-")));

describe("one wake per finished turn", () => {
  for (const backend of ["t3", "claude", "codex"]) {
    it(`${backend}: a turn the bot was told of wakes it no more, after restarts and a day idle`, async () => {
      await withHome(home(), async () => {
        const runId = RUNS[backend];
        const clock = { now: DONE_MS + 1_000 };
        // A dirty worktree with a long process: a `stalled` wake follows the `completed` one, and is recorded over it.
        const worktreeSignals = async () => ({ dirty: true, processes: [{ pid: 42, elapsedSec: 35 * 60, comm: "node", cmd: "node long.mjs" }] });
        const first = watcher(backend, clock, { worktreeSignals });
        await first.show(shell(runId));
        await first.tick(11 * MIN);
        assert.deepEqual(first.posts.map((p) => p.status), ["completed", "stalled"]);
        first.stop();

        // Restarted: the thread shows the same finished turn; neither wake goes out again.
        const second = watcher(backend, clock, { worktreeSignals });
        await second.show(shell(runId));
        await second.tick(11 * MIN);
        assert.deepEqual(second.posts, [], "nothing again after a restart");

        // A day and more later, still idle and unsettled: no reminder for a turn the bot has.
        await second.tick(IDLE_UNSETTLED_MS + HOUR);
        assert.deepEqual(second.posts, [], "no idle reminder for a turn the bot was told of");
        second.stop();

        // And after a reboot a day on.
        const third = watcher(backend, clock, { worktreeSignals });
        await third.show(shell(runId));
        await third.tick(HOUR);
        assert.deepEqual(third.posts, []);

        // The next turn wakes it as usual, once.
        const next = shell(runId.replace(/\d+$/, (n) => String(Number(n) + 1)), { latestRunStartedAt: new Date(clock.now).toISOString(), latestRunCompletedAt: new Date(clock.now + MIN).toISOString() });
        clock.now += 2 * MIN;
        await third.show(next);
        assert.deepEqual(third.posts.map((p) => p.status), ["completed"]);
      });
    });
  }

  it("a turn the bot was told of wakes it no more after the thread was settled and unsettled", async () => {
    await withHome(home(), async () => {
      const runId = RUNS.codex;
      const clock = { now: DONE_MS + 1_000 };
      const worktreeSignals = async () => ({ dirty: true, processes: [{ pid: 42, elapsedSec: 35 * 60, comm: "node", cmd: "node long.mjs" }] });
      const w = watcher("codex", clock, { worktreeSignals });
      await w.show(shell(runId));
      await w.tick(11 * MIN);
      assert.deepEqual(w.posts.map((p) => p.status), ["completed", "stalled"]);
      // Settled: it moves to the Settled section, its state with it. Unsettled with the same turn: back, nothing sent.
      await w.show(shell(runId, { settledAt: new Date(clock.now).toISOString() }));
      await w.tick(MIN);
      await w.show(shell(runId));
      await w.tick(11 * MIN);
      await w.tick(IDLE_UNSETTLED_MS + HOUR);
      assert.deepEqual(w.posts.map((p) => p.status), ["completed", "stalled"]);
    });
  });

  it("a worktree stall whose delivery was given up on is tried once more after a restart, and only once", async () => {
    await withHome(home(), async () => {
      const runId = RUNS.t3;
      const clock = { now: DONE_MS + 1_000 };
      const worktreeSignals = async () => ({ dirty: true, processes: [{ pid: 42, elapsedSec: 35 * 60, comm: "node", cmd: "node long.mjs" }] });
      let stallDown = true;
      const post = (p) => (p.status === "stalled" && stallDown ? { ok: false, status: 503, attempts: 1, error: "down" } : { ok: true, status: 200, attempts: 1 });
      const first = watcher("t3", clock, { post, worktreeSignals });
      await first.show(shell(runId));
      for (let i = 0; i < MAX_DELIVERY_ROUNDS + 3; i++) await first.tick(11 * MIN);
      assert.deepEqual([...new Set(first.posts.map((p) => p.status))], ["completed", "stalled"]);
      assert.ok(first.posts.filter((p) => p.status === "stalled").length >= 1, "the stall was tried");
      first.stop();

      stallDown = false;
      const second = watcher("t3", clock, { post, worktreeSignals });
      await second.show(shell(runId));
      await second.tick(11 * MIN);
      assert.deepEqual(second.posts.map((p) => p.status), ["stalled"], "the stall goes out, the completed doesn't again");
      second.stop();
      const third = watcher("t3", clock, { post, worktreeSignals });
      await third.show(shell(runId));
      await third.tick(11 * MIN);
      assert.deepEqual(third.posts, []);
    });
  });

  it("a turn the bot's --wait returned while no watcher ran gets no idle reminder from a watcher started a day later", async () => {
    await withHome(home(), async () => {
      const runId = RUNS.claude;
      beginWait("CoreBot", "a", DONE_MS + HOUR);
      endWait("CoreBot", "a", [`completed:${runId}`]);
      const clock = { now: DONE_MS + IDLE_UNSETTLED_MS + HOUR };
      const w = watcher("claude", clock, { readSent: (id) => sentByThread(id) });
      await w.show(shell(runId));
      await w.tick(IDLE_UNSETTLED_MS);
      assert.deepEqual(w.posts, []);
    });
  });

  it("a turn whose end never reached the bot still gets the idle reminder, once", async () => {
    await withHome(home(), async () => {
      const clock = { now: DONE_MS + 1_000 };
      let down = true;
      const post = () => (down ? { ok: false, status: 503, attempts: 1, error: "down" } : { ok: true, status: 200, attempts: 1 });
      const first = watcher("codex", clock, { post });
      // The webhook is down: the turn's end, and the stall that stands in for it, are given up on.
      await first.show(shell(RUNS.codex));
      for (let i = 0; i < MAX_DELIVERY_ROUNDS * 2 + 2; i++) await first.tick(15 * MIN);
      assert.ok(first.posts.length >= MAX_DELIVERY_ROUNDS, "the deliveries were tried");
      first.stop();

      down = false;
      clock.now = DONE_MS + IDLE_UNSETTLED_MS + HOUR;
      const second = watcher("codex", clock, { post });
      await second.show(shell(RUNS.codex));
      assert.deepEqual(second.posts.map((p) => p.status), ["idle-unsettled"]);
      await second.tick(IDLE_UNSETTLED_MS);
      second.stop();
      const third = watcher("codex", clock, { post });
      await third.show(shell(RUNS.codex));
      await third.tick(HOUR);
      assert.deepEqual([...second.posts, ...third.posts].map((p) => p.status), ["idle-unsettled"], "once, across a restart too");
    });
  });

  it("deriveNotifyState: no idle reminder for a turn the bot was told of", () => {
    const t = shell(RUNS.t3);
    const later = DONE_MS + 2 * IDLE_UNSETTLED_MS;
    assert.equal(deriveNotifyState(t, later).status, "idle-unsettled");
    assert.equal(deriveNotifyState(t, later, { latestRunTold: true }).key, `completed:${RUNS.t3}`);
    // A question waiting has its own wake, told or not.
    assert.equal(deriveNotifyState({ ...t, pendingRuntimeRequest: { id: "rq", kind: "user_input" } }, later, { latestRunTold: true }).status, "question-pending");
  });
});
