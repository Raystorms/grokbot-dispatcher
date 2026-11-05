// The bot's wake pool (lib/watcher/core/groups.js, `poolSeconds` in its wake policy): a `completed` end due while
// another of the bot's threads has an end waiting out its settle window, due within the pool window, is held and goes
// out inside that wake (`pooled`, each with its result), so several threads ending close together cost one turn.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { withHints } from "../lib/wake/hints.js";

const SEC = 1000;
const T0 = "2026-10-23T09:00:00.000Z";
const at = (sec) => new Date(Date.parse(T0) + sec * SEC).toISOString();
const run = (id, n) => `run:${id}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `Part ${id}`,
  status: "completed",
  latestRunId: run(id, 1),
  activeRunId: null,
  latestRunRequestedAt: at(0),
  latestRunStartedAt: at(0),
  latestRunCompletedAt: at(1),
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...o,
});
const running = (id, n = 1) => shell(id, { status: "running", latestRunId: run(id, n), activeRunId: run(id, n), latestRunCompletedAt: null });
const done = (id, n, sec, o = {}) => shell(id, { latestRunId: run(id, n), latestRunStartedAt: at(sec - 1), latestRunCompletedAt: at(sec), ...o });

/** CoreBot's threads (and any of GuideBot's), on a fake clock: a 45 s settle window and the given pool. */
function setup({ wake = { settleSeconds: 45 }, tracked, dryRun = false, onFetch = null, takeovers = null } = {}) {
  const clock = { now: Date.parse(T0) };
  const posts = [];
  const logs = [];
  const timers = [];
  const state = { createdAt: "2026-10-23T06:00:00.000Z", threads: {} };
  const core = createWatcherCore({
    pendingWork,
    state,
    persist: () => {},
    readTracked: () => tracked ?? ["th_a", "th_b", "th_c"].map((threadId) => ({ bot: "CoreBot", threadId })),
    readConfig: () => ({
      bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" }, GuideBot: { url: "https://hooks.example/y", key: "k", header: "Authorization" } },
      wake: { CoreBot: wake, GuideBot: wake },
    }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    dryRun,
    // Takeover detection, with a takeover file in memory, when the test gives one.
    ...(takeovers
      ? {
          fetchProjection: async () => ({ visibleTurnItems: [] }),
          readSent: () => ({ messages: new Map(), requests: new Map() }),
          readTakeovers: () => ({ threads: takeovers }),
          updateTakeover: (id, fn) => {
            const next = fn(takeovers[id]);
            if (next) takeovers[id] = next;
            else delete takeovers[id];
            return next;
          },
        }
      : {}),
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection: async (threadId) => (await onFetch?.(threadId), {
      runs: [],
      visibleTurnItems: [{ position: 1, item: { id: `m_${threadId}`, type: "assistant_message", runId: run(threadId, 1), text: `Done with ${threadId}.`, completedAt: at(1) } }],
    }),
  });
  let seq = 1;
  /** At `sec`, the threads shown change (if any); timers due by then fire; a few passes run. */
  const show = async (sec, ...shown) => {
    clock.now = Date.parse(at(sec));
    if (shown.length) core.applyStreamValues(shown.map((thread) => ({ kind: "thread.updated", sequence: ++seq, thread })));
    for (let i = 0; i < 3; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= clock.now) t.fn();
        else timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  const start = async (...shown) => {
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: shown });
    await core.evaluate();
    await flush();
  };
  return { core, posts, logs, state, show, start, clock };
}

describe("wake pool", () => {
  it("two threads ending 20 s apart: one wake, carrying the first one's whole result, never sent again", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(55); // A is due (45 s after its end); B is due at 75 s: A waits for it.
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "wake-pool-held" && l.threadId === "th_a"));
    assert.ok(s.core.idle() === false, "a pooled wake is something still to send");
    await s.show(76);
    assert.equal(s.posts.length, 1);
    const [wake] = s.posts;
    assert.equal(wake.threadId, "th_b");
    assert.deepEqual(wake.pooled.map((p) => [p.threadId, p.status, p.runId]), [["th_a", "completed", run("th_a", 1)]]);
    assert.match(wake.pooled[0].result.lastMessage.text, /Done with th_a/);
    assert.equal(withHints(wake).readNeeded, false, "everything the bot needs for both threads is in the wake");
    assert.match(withHints(wake).next, /\+1 pooled/);
    assert.equal(s.state.threads.th_a.outcome, "pool-released");
    assert.equal(s.state.threads.th_b.payload.pooled, undefined, "the state file keeps no pooled ends: a re-send is about B alone");
    // Nothing more, however long they sit (A is told: no unwoken stall either).
    await s.show(4000, done("th_a", 1, 10), done("th_b", 1, 30));
    assert.equal(s.posts.length, 1);
    assert.equal(s.core.idle(), false, "C still works");
    await s.show(4010, done("th_c", 1, 4010));
    await s.show(4100);
    assert.deepEqual(s.posts.map((p) => p.threadId), ["th_b", "th_c"]);
    assert.equal(s.core.idle(), true, "nothing running, nothing to send");
  });

  it("an end with nothing else due within the window goes out alone, as before", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(56);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_a", undefined]]);
    // B ends long after: its own wake.
    await s.show(200, done("th_b", 1, 200));
    await s.show(246);
    assert.deepEqual(s.posts.map((p) => p.threadId), ["th_a", "th_b"]);
  });

  it("a held end goes out by itself at the window's close when the other thread went on working", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    assert.deepEqual(s.posts, []);
    // B starts again by itself before its end goes out: it isn't due any more, so A goes out alone.
    await s.show(60, running("th_b", 2));
    await s.show(87);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status]), [["th_a", "completed"]]);
    assert.ok(s.logs.some((l) => l.event === "wake-pool-release" && l.threadId === "th_a"));
  });

  it("a question goes out at once and carries the bot's held ends", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(60, shell("th_c", { status: "running", latestRunId: run("th_c", 1), activeRunId: run("th_c", 1), latestRunCompletedAt: null, pendingRuntimeRequest: { id: "req_1", kind: "user_input" } }));
    const ask = s.posts.find((p) => p.threadId === "th_c");
    assert.ok(ask, "the question went out");
    assert.deepEqual(ask.pooled.map((p) => p.threadId), ["th_a"]);
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => p.threadId).sort(), ["th_b", "th_c"], "B still gets its own wake, A only once");
  });

  it("pools only one bot's own threads, and is off with poolSeconds 0 or the all policy", async () => {
    const tracked = [
      { bot: "CoreBot", threadId: "th_a" },
      { bot: "GuideBot", threadId: "th_b" },
    ];
    const s = setup({ tracked });
    await s.start(running("th_a"), running("th_b"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_a", undefined], ["th_b", undefined]]);

    for (const wake of [{ settleSeconds: 45, poolSeconds: 0 }, { wakePolicy: "all", settleSeconds: 45 }]) {
      const o = setup({ wake });
      await o.start(running("th_a"), running("th_b"));
      await o.show(10, done("th_a", 1, 10));
      await o.show(30, done("th_b", 1, 30));
      await o.show(56);
      await o.show(76);
      assert.deepEqual(o.posts.map((p) => [p.threadId, p.pooled]), [["th_a", undefined], ["th_b", undefined]], JSON.stringify(wake));
    }
  });

  it("a held end of a thread settled meanwhile is dropped", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(60, done("th_a", 1, 10, { settledAt: at(60) }));
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_b", undefined]]);
  });

  it("a dry run logs the one pooled wake it would send", async () => {
    const s = setup({ dryRun: true });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(76);
    const dry = s.logs.filter((l) => l.event === "notify-dry-run");
    assert.deepEqual(dry.map((l) => [l.payload.threadId, l.payload.pooled?.map((p) => p.threadId)]), [["th_b", ["th_a"]]]);
    assert.deepEqual(s.posts, []);
  });

  it("a held end settled while the carrying wake reads its result is left out of that wake (Codex review)", async () => {
    let s;
    const onFetch = async (threadId) => {
      if (threadId === "th_a" && s.clock.now >= Date.parse(at(76))) s.core.applyStreamValues([{ kind: "thread.updated", sequence: 999, thread: done("th_a", 1, 10, { settledAt: at(76) }) }]);
    };
    s = setup({ onFetch });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_b", undefined]]);
  });

  it("a held end of a thread the user took over is neither carried nor sent by itself (Codex review)", async () => {
    const takeovers = {};
    const s = setup({ takeovers });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    assert.equal(s.state.threads.th_a.outcome, "pool-held");
    takeovers.th_a = { bot: "CoreBot", state: "taken-over", since: at(60), at: at(60) };
    await s.show(76);
    await s.show(200);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_b", undefined]]);
  });
});
