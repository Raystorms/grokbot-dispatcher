import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore, JOB_SCAN_TTL_MS, RESULT_PROJECTION_TTL_MS } from "../lib/watcher/core/index.js";

const MIN = 60_000;
const SEC = 1000;
const T_DONE = "2026-10-21T08:00:00.000Z";
const DONE_MS = Date.parse(T_DONE);
const at = (ms) => new Date(DONE_MS + ms).toISOString();
const WT = (id) => `/Users/me/.t3/worktrees/${id}`;

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `T ${id}`,
  status: "completed",
  latestRunId: `run_${id}`,
  activeRunId: null,
  latestRunStartedAt: at(-5 * MIN),
  latestRunCompletedAt: T_DONE,
  pendingRuntimeRequest: null,
  branch: `corebot/${id}`,
  worktreePath: WT(id),
  pendingBackgroundTasks: [],
  ...o,
});

const projection = (id) => ({
  runs: [],
  visibleTurnItems: [{ position: 1, item: { id: "m1", type: "assistant_message", runId: `run_${id}`, text: "Done.", completedAt: T_DONE } }],
  checkpoints: [],
});

/** Core on a fake clock; counts projection reads and process scans. */
function setup({ tracked = ["a"], respond, fetchResultProjection, listProcesses, stallMs, state: given } = {}) {
  const clock = { now: DONE_MS + 10 * SEC };
  const count = { projections: 0, scans: 0 };
  const posts = [];
  const logs = [];
  const timers = [];
  const state = given ?? { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
  const core = createWatcherCore({
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: { wakePolicy: "all" },
    state,
    persist: () => {},
    readTracked: () => tracked.map((threadId) => ({ bot: "CoreBot", threadId })),
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return respond ? respond(posts.length) : { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection:
      fetchResultProjection ??
      (async (id) => {
        count.projections++;
        return projection(id);
      }),
    headCommit: async () => null,
    ...(listProcesses
      ? {
          listProcesses: async () => {
            count.scans++;
            return listProcesses();
          },
        }
      : {}),
    ...(stallMs !== undefined ? { stallMs } : {}),
  });
  const tick = async (ms) => {
    const end = clock.now + ms;
    for (;;) {
      timers.sort((x, y) => x.due - y.due);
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
  return { core, posts, logs, clock, count, state, tick, tracked };
}

/** A delivery that fails once, so the same wake is built again on the next pass. */
const failFirst = (n) => (n === 1 ? { ok: false, status: 500, attempts: 1, error: "boom" } : { ok: true, status: 200, attempts: 1 });

describe("watcher cost: result projection cache", () => {
  it("builds a retried wake from the projection already read, within the cache window", async () => {
    const { core, posts, count, clock } = setup({ respond: failFirst });
    core.applyHttpSnapshot({ threads: [shell("a")] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    clock.now += 2 * SEC;
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 2, "the retry went out");
    assert.equal(posts[1].result.lastMessage.text, "Done.", "with its result block");
    assert.equal(count.projections, 1, "one read for both");
  });

  it("reads again once the window has passed", async () => {
    const { core, posts, count, clock } = setup({ respond: failFirst });
    core.applyHttpSnapshot({ threads: [shell("a")] });
    await core.evaluate();
    await flush();
    clock.now += RESULT_PROJECTION_TTL_MS + SEC;
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 2);
    assert.equal(count.projections, 2);
  });

  it("does not share a read across a thread's different runs or requests", async () => {
    const { core, posts, count, clock } = setup();
    core.applyHttpSnapshot({ threads: [shell("a")] });
    await core.evaluate();
    await flush();
    clock.now += SEC;
    core.applyStreamValues([{ kind: "thread.updated", sequence: 5, thread: shell("a", { latestRunId: "run_a2", latestRunCompletedAt: at(SEC) }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.result.runId), ["run_a", "run_a2"]);
    assert.equal(count.projections, 2);
  });

  it("does not keep a failed read: the next wake tries again", async () => {
    let calls = 0;
    const { core, posts, clock } = setup({
      respond: failFirst,
      fetchResultProjection: async (id) => {
        calls++;
        if (calls === 1) throw new Error("lookup timed out");
        return projection(id);
      },
    });
    core.applyHttpSnapshot({ threads: [shell("a")] });
    await core.evaluate();
    await flush();
    assert.equal(posts[0].result.partial, true);
    clock.now += SEC;
    await core.evaluate();
    await flush();
    assert.equal(calls, 2);
    assert.equal(posts[1].result.partial, undefined);
  });
});

describe("watcher cost: one process scan serves the job checks", () => {
  it("scans once for threads that finished together, and again once the table is too old for the next", async () => {
    const ids = ["a", "b", "c"];
    const { core, posts, count, clock } = setup({ tracked: [...ids, "d"], listProcesses: () => [] });
    core.applyHttpSnapshot({ threads: ids.map((id) => shell(id)) });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.threadId).sort(), ids, "nothing running: all sent");
    assert.equal(count.scans, 1);

    // Finished before that scan began, found 30 s later: the same table covers it.
    clock.now += 30 * SEC;
    core.applyStreamValues([{ kind: "snapshot", snapshot: { threads: [shell("d")] } }]);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 4);
    assert.equal(count.scans, 1, "no new scan");
  });

  it("scans again for a turn that ended after the cached scan began, and once the cached one is too old", async () => {
    const { core, posts, count, clock } = setup({ tracked: ["a", "b", "c"], listProcesses: () => [] });
    core.applyHttpSnapshot({ threads: [shell("a")] });
    await core.evaluate();
    await flush();
    assert.equal(count.scans, 1);

    // Ended 5 s after the scan began (a job could have started in between): the old table can't say.
    clock.now += 20 * SEC;
    core.applyStreamValues([{ kind: "thread.updated", sequence: 9, thread: shell("b", { latestRunCompletedAt: at(15 * SEC) }) }]);
    await core.evaluate();
    await flush();
    assert.equal(count.scans, 2);
    assert.equal(posts.length, 2);

    clock.now += JOB_SCAN_TTL_MS + SEC;
    core.applyStreamValues([{ kind: "thread.updated", sequence: 10, thread: shell("c", { latestRunCompletedAt: T_DONE }) }]);
    await core.evaluate();
    await flush();
    assert.equal(count.scans, 3, "older than the window");
    assert.equal(posts.length, 3);
  });

  it("a scan that fails is not kept: the next check scans again", async () => {
    let fail = true;
    const { core, posts, count, logs, clock } = setup({
      tracked: ["a", "b"],
      listProcesses: () => {
        if (fail) throw new Error("scan failed");
        return [];
      },
    });
    core.applyHttpSnapshot({ threads: [shell("a")] });
    await core.evaluate();
    await flush();
    assert.ok(logs.some((l) => l.event === "job-scan-failed"));
    assert.equal(posts.length, 1, "sent anyway: a wake too early beats none");
    fail = false;
    clock.now += SEC;
    core.applyStreamValues([{ kind: "thread.updated", sequence: 9, thread: shell("b") }]);
    await core.evaluate();
    await flush();
    assert.equal(count.scans, 2);
    assert.equal(posts.length, 2);
  });
});

describe("watcher cost: per-thread collections follow the thread", () => {
  /** A completed wake held by a scan that never answers: its stall goes out unwoken, logged once. */
  async function stalled() {
    const s = setup({ stallMs: 20 * MIN, listProcesses: () => new Promise(() => {}) });
    s.core.applyHttpSnapshot({ threads: [shell("a")] });
    await s.core.evaluate();
    await flush();
    await s.tick(21 * MIN);
    await s.core.evaluate();
    await flush();
    assert.deepEqual(s.posts.map((p) => p.status), ["stalled"]);
    return s;
  }
  const unwokenLogs = (logs) => logs.filter((l) => l.event === "stall-unwoken").length;

  it("logs an unwoken stall once while the thread stays, and again for the same stall once it settled and came back", async () => {
    const s = await stalled();
    assert.equal(unwokenLogs(s.logs), 1);
    // As if its wake had not been recorded: planned again, but not logged again (nor sent: it went out).
    delete s.state.threads.a;
    await s.core.evaluate();
    await flush();
    assert.equal(s.posts.length, 1);
    assert.equal(unwokenLogs(s.logs), 1, "once per stall while the thread is unsettled");
    delete s.state.threads.a;
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 50, thread: shell("a", { settledAt: at(22 * MIN) }) }]);
    await s.core.evaluate();
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 51, thread: shell("a") }]);
    await s.core.evaluate();
    await flush();
    assert.equal(s.posts.length, 1, "this watcher sent that stall already");
    assert.equal(unwokenLogs(s.logs), 2, "the settle dropped what was remembered about it");
  });

  it("drops what it remembers of a thread T3 removed once no bot tracks it either", async () => {
    const s = await stalled();
    delete s.state.threads.a;
    s.tracked.length = 0;
    s.core.applyStreamValues([{ kind: "thread.removed", sequence: 60, threadId: "a" }]);
    await s.core.evaluate();
    s.tracked.push("a");
    s.core.applyStreamValues([{ kind: "thread.updated", sequence: 61, thread: shell("a") }]);
    await s.core.evaluate();
    await s.tick(21 * MIN);
    await s.core.evaluate();
    await flush();
    assert.equal(s.posts.length, 2);
    assert.equal(unwokenLogs(s.logs), 2);
  });
});

describe("watcher cost: what a bot's thread needs survives a snapshot that leaves it out", () => {
  it("keeps the runs last seen busy while a tracked thread is missing from a snapshot", async () => {
    const { core, state } = setup();
    core.applyHttpSnapshot({ threads: [shell("a", { status: "running", activeRunId: "run_a", latestRunCompletedAt: null })] });
    await core.evaluate();
    assert.deepEqual(state.busyRuns, { a: "run_a" });
    core.applyHttpSnapshot({ threads: [] });
    await core.evaluate();
    assert.deepEqual(state.busyRuns, { a: "run_a" }, "a thread out of one snapshot is not gone");
  });

  it("lets go of a hold whose jobs all exited when the re-scan fails, instead of failing and retrying", async () => {
    const since = at(-30 * MIN);
    const state = {
      createdAt: "2026-10-21T07:00:00.000Z",
      threads: {},
      jobHolds: {
        a: {
          bot: "CoreBot",
          key: "completed:run_a",
          runId: "run_a",
          since,
          sampledAt: since,
          capWakes: 0,
          procs: [{ pid: 24, rootPid: 24, name: "node", cmd: "node build.mjs", startedAt: at(-20 * MIN), cpuMs: 1, sampledAt: since, endedAt: at(-10 * MIN), exitCode: 0 }],
        },
      },
    };
    const { core, posts, logs, count } = setup({
      state,
      listProcesses: () => {
        throw new Error("scan failed");
      },
    });
    core.applyHttpSnapshot({ threads: [shell("a")] });
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
    assert.equal(logs.filter((l) => l.event === "job-scan-failed").length, 1, "failed once, not in a loop");
    assert.equal(count.scans, 1);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.ok(logs.some((l) => l.event === "release-background-jobs" && l.reason === "exited"));
  });
});
