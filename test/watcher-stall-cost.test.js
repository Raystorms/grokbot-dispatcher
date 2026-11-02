import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { WORKTREE_CHECK_CONCURRENCY } from "../lib/watcher/core/constants.js";
import { readCwdTable } from "../lib/worktree/jobs/list-processes-posix.js";
import { createWorktreeSignals, sharedCall, WORKTREE_SCAN_TTL_MS } from "../lib/worktree/signals.js";

const MIN = 60_000;
const T_DONE = "2026-10-21T08:00:00.000Z";
const DONE_MS = Date.parse(T_DONE);
const WT = (id) => `/Users/me/.t3/worktrees/${id}`;
const ids = (n) => Array.from({ length: n }, (_, i) => `th_${i + 1}`);

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `T ${id}`,
  status: "completed",
  latestRunId: `run_${id}`,
  activeRunId: null,
  latestRunStartedAt: new Date(DONE_MS - 5 * MIN).toISOString(),
  latestRunCompletedAt: T_DONE,
  pendingRuntimeRequest: null,
  worktreePath: WT(id),
  ...o,
});

/**
 * A watcher started long after its threads' turns ended (a restart): every completed thread is past the stall window.
 * `signals` answers each check (after a tick, so checks overlap); counts how many ran and how many at once.
 */
function watcher({ threads, state, settled, signals = () => ({ dirty: false, processes: [] }) }) {
  const count = { checks: 0, running: 0, maxRunning: 0 };
  const core = createWatcherCore({
    wakeDefaults: { wakePolicy: "all" },
    state,
    settled,
    persist: () => {},
    readTracked: () => threads.map((t) => ({ bot: "CoreBot", threadId: t.id })),
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } } }),
    post: async () => ({ ok: true, status: 200, attempts: 1 }),
    log: () => {},
    now: () => DONE_MS + 60 * MIN,
    later: () => {},
    fetchResultProjection: async () => ({ runs: [], visibleTurnItems: [] }),
    headCommit: async () => null,
    worktreeStallMs: 10 * MIN,
    worktreeSignals: async (thread) => {
      count.checks++;
      count.running++;
      count.maxRunning = Math.max(count.maxRunning, count.running);
      await new Promise((r) => setImmediate(r));
      count.running--;
      return signals(thread);
    },
  });
  core.applyHttpSnapshot({ threads });
  /** Evaluate until no check is left to start (each one that ends evaluates again by itself). */
  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      await core.evaluate();
      await flush();
      if (count.running === 0) {
        const before = count.checks;
        await core.evaluate();
        await flush();
        if (count.checks === before) return;
      }
    }
  };
  return { core, count, settle };
}

describe("worktree stall checks after a restart", () => {
  it("check each active thread once, at most WORKTREE_CHECK_CONCURRENCY at a time, and never again after a restart", async () => {
    // 100 threads whose run ended unseen: as many already settled (in T3) as not, and a few archived.
    const all = ids(100).map((id, i) => shell(id, i % 2 ? { settledAt: T_DONE } : i % 10 === 0 ? { archivedAt: T_DONE } : {}));
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const settled = { threads: {} };
    const first = watcher({ threads: all, state, settled });
    await first.settle();
    const active = all.filter((t) => !t.settledAt && !t.archivedAt).length;
    assert.equal(active, 40);
    assert.equal(first.count.checks, active, "one check per active, unarchived thread; none for a settled one");
    assert.ok(first.count.maxRunning <= WORKTREE_CHECK_CONCURRENCY, `at most ${WORKTREE_CHECK_CONCURRENCY} at once (was ${first.count.maxRunning})`);
    assert.equal(Object.keys(settled.threads).length, 50);

    // The next watcher reads the same state: nothing is checked again until a thread has a new run.
    const second = watcher({ threads: all, state, settled });
    await second.settle();
    assert.equal(second.count.checks, 0);
    const moved = all.map((t) => (t.id === "th_3" ? { ...t, latestRunId: "run_th_3_b" } : t));
    const third = watcher({ threads: moved, state, settled });
    await third.settle();
    assert.equal(third.count.checks, 1, "only the thread with a new run");
  });

  it("a thread that settles or goes while its check runs keeps its slot until the check ends", async () => {
    const all = ids(8).map((id) => shell(id));
    let release;
    const hold = new Promise((r) => {
      release = r;
    });
    // Every check waits until released.
    const running = new Set();
    let maxRunning = 0;
    const core = createWatcherCore({
      wakeDefaults: { wakePolicy: "all" },
      state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {} },
      persist: () => {},
      readTracked: () => all.map((t) => ({ bot: "CoreBot", threadId: t.id })),
      readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } } }),
      post: async () => ({ ok: true, status: 200, attempts: 1 }),
      log: () => {},
      now: () => DONE_MS + 60 * MIN,
      later: () => {},
      fetchResultProjection: async () => ({ runs: [], visibleTurnItems: [] }),
      headCommit: async () => null,
      worktreeStallMs: 10 * MIN,
      worktreeSignals: async (thread) => {
        running.add(thread.id);
        maxRunning = Math.max(maxRunning, running.size);
        await hold;
        running.delete(thread.id);
        return { dirty: false, processes: [] };
      },
    });
    core.applyHttpSnapshot({ threads: all });
    await core.evaluate();
    await flush();
    assert.equal(running.size, WORKTREE_CHECK_CONCURRENCY);
    // The four being checked are deleted meanwhile: their slots are still taken until their checks end.
    const checking = new Set(running);
    core.applyHttpSnapshot({ threads: all.map((t) => (checking.has(t.id) ? { ...t, deletedAt: T_DONE } : t)) });
    await core.evaluate();
    await flush();
    assert.equal(maxRunning, WORKTREE_CHECK_CONCURRENCY);
    release();
    await flush();
    await core.evaluate();
    await flush();
    assert.equal(maxRunning, WORKTREE_CHECK_CONCURRENCY, "the next four start only once those ended");
  });

  it("a check that couldn't tell is tried again after a restart", async () => {
    const all = ids(3).map((id) => shell(id));
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const first = watcher({ threads: all, state, signals: () => null });
    await first.settle();
    assert.equal(first.count.checks, 3);
    const second = watcher({ threads: all, state });
    await second.settle();
    assert.equal(second.count.checks, 3);
  });
});

describe("worktree signals (lib/worktree/signals.js)", () => {
  /** git, lsof and ps as a machine with `procs` (pid -> cwd) and `dirty` worktrees would answer; counts calls. */
  function fakeExec({ dirty = new Set(), procs = new Map() } = {}) {
    const calls = { git: 0, lsof: 0, ps: 0 };
    const exec = async (cmd, args) => {
      calls[cmd]++;
      if (cmd === "git") return { stdout: dirty.has(args[1]) ? " M src/a.js\n" : "" };
      if (cmd === "lsof") return { stdout: [...procs].map(([pid, cwd]) => `p${pid}\nn${cwd}\n`).join("") };
      if (cmd === "ps") {
        const pids = args[args.indexOf("-p") + 1].split(",");
        return { stdout: pids.map((pid) => `${pid} 40:00 node node scripts/long.mjs`).join("\n") };
      }
      throw new Error(`unexpected ${cmd}`);
    };
    return { exec, calls };
  }

  it("a clean worktree costs one git status: no process scan", async () => {
    const { exec, calls } = fakeExec();
    const signals = createWorktreeSignals({ exec, platform: "darwin", cwdTable: sharedCall(() => readCwdTable({ exec, platform: "darwin" })) });
    for (const id of ids(100)) assert.deepEqual(await signals({ worktreePath: WT(id) }), { dirty: false, processes: [] });
    assert.deepEqual(calls, { git: 100, lsof: 0, ps: 0 });
  });

  it("dirty worktrees share one lsof (per WORKTREE_SCAN_TTL_MS); ps only where something runs", async () => {
    const all = ids(100);
    const { exec, calls } = fakeExec({ dirty: new Set(all.map(WT)), procs: new Map([[42, WT("th_7")], [43, `${WT("th_9")}/sub`]]) });
    let now = 0;
    const signals = createWorktreeSignals({ exec, platform: "darwin", cwdTable: sharedCall(() => readCwdTable({ exec, platform: "darwin" }), { now: () => now }) });
    const out = await Promise.all(all.map((id) => signals({ worktreePath: WT(id) })));
    assert.deepEqual(calls, { git: 100, lsof: 1, ps: 2 });
    assert.equal(out[6].processes[0].pid, 42);
    assert.equal(out[8].processes[0].pid, 43);
    now += WORKTREE_SCAN_TTL_MS;
    await signals({ worktreePath: WT("th_1") });
    assert.equal(calls.lsof, 2, "scanned again once the table is old");
  });

  it("a dirty worktree whose process scan failed can't tell (null), so it isn't kept as clean", async () => {
    const lsofFails = fakeExec({ dirty: new Set([WT("th_1")]) });
    const failing = async (cmd, args) => {
      if (cmd === "lsof") throw new Error("lsof timed out");
      return lsofFails.exec(cmd, args);
    };
    assert.equal(await createWorktreeSignals({ exec: failing, platform: "darwin", cwdTable: () => readCwdTable({ exec: failing, platform: "darwin" }) })({ worktreePath: WT("th_1") }), null);
    const psFails = fakeExec({ dirty: new Set([WT("th_1")]), procs: new Map([[42, WT("th_1")]]) });
    const noPs = async (cmd, args) => {
      if (cmd === "ps") throw new Error("ps failed");
      return psFails.exec(cmd, args);
    };
    assert.equal(await createWorktreeSignals({ exec: noPs, platform: "darwin", cwdTable: () => readCwdTable({ exec: noPs, platform: "darwin" }) })({ worktreePath: WT("th_1") }), null);
  });

  it("the backend's own processes are filtered out", async () => {
    const { exec } = fakeExec({ dirty: new Set([WT("th_1")]), procs: new Map([[42, WT("th_1")], [43, WT("th_1")]]) });
    const signals = createWorktreeSignals({ exec, platform: "darwin", cwdTable: () => readCwdTable({ exec, platform: "darwin" }), filter: async (ps) => ps.filter((p) => p.pid !== 42) });
    assert.deepEqual((await signals({ worktreePath: WT("th_1") })).processes.map((p) => p.pid), [43]);
  });

  it("a shared call that failed is not kept", async () => {
    let n = 0;
    const call = sharedCall(async () => {
      n++;
      if (n === 1) throw new Error("lsof failed");
      return n;
    });
    await assert.rejects(call());
    assert.equal(await call(), 2);
    assert.equal(await call(), 2, "kept while fresh");
  });
});
