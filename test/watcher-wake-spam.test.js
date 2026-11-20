// What keeps one busy thread from costing its bot a turn per event: approvals asked close together go out as one wake
// (lib/watcher/core/settle.js, wake-blocks.js), a wake the thread went stale on is dropped (lib/watcher/core/stale.js),
// and a thread that wakes its bot too often has the rest held and combined (lib/watcher/core/cap.js).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { wakeHints } from "../lib/wake/hints.js";
import { staleReason } from "../lib/watcher/core/stale.js";
import { THREAD_ID } from "./fixtures.js";

const run = (n) => `run:${THREAD_ID}:ordinal:${n}`;
const T0 = "2026-10-23T09:00:00.000Z";
const at = (sec) => new Date(Date.parse(T0) + sec * 1000).toISOString();
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const shell = (o = {}) => ({
  id: THREAD_ID,
  projectId: "proj_1",
  title: "T",
  status: "completed",
  latestRunId: run(1),
  activeRunId: null,
  latestRunRequestedAt: at(0),
  latestRunStartedAt: at(0),
  latestRunCompletedAt: at(60),
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...o,
});
const running = (n, startSec, o = {}) => shell({ status: "running", latestRunId: run(n), activeRunId: run(n), latestRunStartedAt: at(startSec), latestRunCompletedAt: null, ...o });
const completed = (n, startSec, endSec, o = {}) => shell({ latestRunId: run(n), latestRunStartedAt: at(startSec), latestRunCompletedAt: at(endSec), ...o });
const asking = (n, startSec, id, askedSec) => running(n, startSec, { status: "waiting", pendingRuntimeRequest: { id, kind: "command", createdAt: at(askedSec) } });

/** An approval request as the projection lists it, with its approval turn item. */
const request = (id, askedSec, command, status = "pending") => ({ id, kind: "command", status, createdAt: at(askedSec), responseCapability: { type: "live", providerSessionId: "s" }, command });

/** Core on a fake clock; `tracked` is live (a test sets the bot's stop or settle marks on it as the bot would). */
function setup({ wake } = {}) {
  const clock = { now: Date.parse(T0) };
  const posts = [];
  const logs = [];
  const timers = [];
  const env = { requests: [] };
  const state = { createdAt: "2026-10-23T06:00:00.000Z", threads: {} };
  const tracked = [{ bot: "CoreBot", threadId: THREAD_ID }];
  const projection = () => ({
    runs: [],
    messages: [],
    runtimeRequests: env.requests,
    turnItems: env.requests.map((r) => ({ type: "approval_request", requestId: r.id, requestKind: "command", detail: r.command, options: [{ decision: "accept" }, { decision: "decline" }] })),
    visibleTurnItems: [],
  });
  const core = createWatcherCore({
    pendingWork,
    state,
    persist: () => true,
    persistCoalesceMs: 60_000,
    readTracked: () => tracked,
    readConfig: () => ({ bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" } }, ...(wake ? { wake: { CoreBot: wake } } : {}) }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchProjection: async () => projection(),
    fetchResultProjection: async () => projection(),
    readSent: () => ({ messages: new Map(), requests: new Map() }),
    lastReadAt: () => null,
    readTakeovers: () => ({ threads: {} }),
    updateTakeover: () => null,
  });
  let seq = 1;
  /** The shell as T3 shows it `sec` seconds after T0 (unchanged when left out), then a pass and any timers due. */
  const show = async (sec, thread) => {
    clock.now = Date.parse(at(sec));
    if (thread) core.applyStreamValues([{ kind: "thread.updated", sequence: ++seq, thread }]);
    for (let i = 0; i < 3; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= clock.now) t.fn();
        else timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  const start = async (thread) => {
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread] });
    await core.evaluate();
  };
  return { core, posts, logs, env, state, tracked, show, start };
}

describe("approval wakes pooled per thread", () => {
  it("approvals asked close together go out as one wake listing them all; answering the first wakes nobody for the next", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    assert.deepEqual(s.posts, [], "waits a moment for the thread's other approvals");
    s.env.requests.push(request("a2", 11, "gh pr view 7"), request("a3", 12, "gh api repos/x"));
    await s.show(12, asking(1, 0, "a1", 10));
    await s.show(15, asking(1, 0, "a1", 10));
    assert.equal(s.posts.length, 1);
    const wake = s.posts[0];
    assert.equal(wake.status, "approval-pending");
    assert.deepEqual(wake.approvals.map((a) => a.requestId), ["a1", "a2", "a3"]);
    assert.ok(wake.approvals.every((a) => a.needs === "bot" && Array.isArray(a.decisions)));
    assert.match(wakeHints(wake).next, /decide all 3 .*approve --all/);
    // The bot answered a1 (and the rest, but T3 shows them one by one): no wake for a2 or a3.
    s.env.requests = [request("a1", 10, "git status", "resolved"), request("a2", 11, "gh pr view 7"), request("a3", 12, "gh api repos/x")];
    await s.show(20, asking(1, 0, "a2", 11));
    s.env.requests[1].status = "resolved";
    await s.show(25, asking(1, 0, "a3", 12));
    await s.show(40, asking(1, 0, "a3", 12));
    assert.equal(s.posts.length, 1, "the listed approvals were told with the first wake");
  });

  it("a lone approval goes out after the short window, without an approvals list", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    await s.show(15, asking(1, 0, "a1", 10));
    assert.deepEqual(s.posts.map((p) => [p.status, p.approvals]), [["approval-pending", undefined]]);
    assert.equal(wakeHints(s.posts[0]).next, "approval: decide");
  });

  it("an approval answered within its window (by the user in the app) is never sent", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    s.env.requests = [request("a1", 10, "git status", "resolved")];
    await s.show(12, running(1, 0));
    await s.show(30, running(1, 0));
    assert.deepEqual(s.posts, []);
  });

  it("the all policy sends an approval at once", async () => {
    const s = setup({ wake: { wakePolicy: "all" } });
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    assert.equal(s.posts.length, 1);
  });
});

describe("stale wakes are dropped", () => {
  it("an approval whose thread the bot stopped after it was asked is dropped, and counts as told", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    s.tracked[0].botStoppedAt = at(12);
    await s.show(16, asking(1, 0, "a1", 10));
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "skip-stale-thread" && l.reason === "stopped-after" && l.status === "approval-pending"));
  });

  it("a run end the bot settled the thread after, still in its settle window, is dropped: no wake, no final wake, no idle reminder", async () => {
    const s = setup();
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    s.tracked[0].botSettledAt = at(70);
    await s.show(71, completed(1, 0, 60, { settledAt: at(70) }));
    await s.show(200);
    await s.show(200 + 25 * 3600);
    assert.deepEqual(s.posts, []);
  });

  it("a run end the user archived the thread after is dropped", async () => {
    const s = setup();
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(80, completed(1, 0, 60, { archivedAt: at(80) }));
    await s.show(200);
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "skip-stale-thread" && l.reason === "archived-after"));
  });

  it("the bot's own stop mid-run: the interrupted end is never sent; a later run of the thread wakes as usual", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.tracked[0].botStoppedAt = at(30);
    await s.show(31, completed(1, 0, 31, { status: "interrupted" }));
    await s.show(120);
    assert.deepEqual(s.posts, []);
    await s.show(130, running(2, 130));
    await s.show(200, completed(2, 130, 200));
    await s.show(260);
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId ?? null, p.stoppedOnPurpose]), [["completed", run(2), undefined]]);
  });

  it("staleReason: marks at or after the wake's moment, or the bot's own stop of its run; nothing for an unknown moment", () => {
    const live = completed(1, 0, 60, { status: "failed" });
    const item = { key: `failed:${run(1)}`, payload: { status: "failed", at: at(60) } };
    assert.equal(staleReason(item, live, { stoppedAt: at(60) }), "stopped-after");
    assert.equal(staleReason(item, live, { settledAt: at(61) }), "settled-after");
    assert.equal(staleReason(item, { ...live, archivedAt: at(90) }, undefined), "archived-after");
    assert.equal(staleReason(item, live, { stoppedAt: at(30) }), "stopped-on-purpose");
    assert.equal(staleReason(item, live, { stoppedAt: at(-10) }), null, "a stop before the run started is another run's");
    assert.equal(staleReason({ ...item, payload: { status: "failed" } }, live, { settledAt: at(61) }), null);
    // A CLI session only gone from its CLI shows archivedAt as when it went: no archive.
    assert.equal(staleReason(item, { ...live, archivedAt: at(60), goneAt: at(60) }, undefined), null);
  });
});

describe("per-thread wake cap", () => {
  /** Run n of the thread: started at `sec`, ended 10 s later, shown ended. */
  const turn = async (s, n, sec) => {
    await s.show(sec, running(n, sec));
    await s.show(sec + 10, completed(n, sec, sec + 10));
  };

  it("more than capWakes wakes in the window: the rest are held, and one wake at the window's end says how many it stands for", async () => {
    const s = setup({ wake: { settleSeconds: 0 } });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    await turn(s, 2, 20);
    await turn(s, 3, 40);
    assert.equal(s.posts.length, 3);
    await turn(s, 4, 60);
    await turn(s, 5, 80);
    assert.equal(s.posts.length, 3, "held: the thread used up its window");
    assert.ok(s.logs.some((l) => l.event === "wake-cap-held" && l.maxWakes === 3 && l.windowSec === 300));
    // The window opened with the first wake (10 s): room again at 310 s.
    await s.show(300);
    assert.equal(s.posts.length, 3);
    await s.show(311);
    assert.equal(s.posts.length, 4);
    const combined = s.posts[3];
    assert.equal(combined.status, "completed");
    assert.equal(combined.result?.runId, run(5));
    assert.deepEqual(combined.capped, { folded: 1, maxWakes: 3, windowSec: 300 });
    assert.deepEqual(combined.foldedEnds?.map((e) => e.runId), [run(4)]);
    await s.show(400);
    assert.equal(s.posts.length, 4, "sent once");
  });

  it("is configurable per bot: capWakes 0 turns it off, a bigger cap or a shorter window lets more through", async () => {
    for (const [wake, sent] of [
      [{ settleSeconds: 0, capWakes: 0 }, 5],
      [{ settleSeconds: 0, capWakes: 4 }, 4],
      [{ settleSeconds: 0, capWindowSeconds: 30 }, 5],
    ]) {
      const s = setup({ wake });
      await s.start(running(1, 0));
      await s.show(10, completed(1, 0, 10));
      for (const [n, sec] of [[2, 20], [3, 40], [4, 60], [5, 80]]) await turn(s, n, sec);
      assert.equal(s.posts.length, sent, JSON.stringify(wake));
    }
  });

  it("a held approval the user answered meanwhile is not sent; the thread's next wake says it stands for it", async () => {
    const s = setup({ wake: { settleSeconds: 0, approvalPoolSeconds: 0 } });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    await turn(s, 2, 20);
    await turn(s, 3, 40);
    s.env.requests = [request("a1", 60, "git status")];
    await s.show(60, asking(4, 55, "a1", 60));
    assert.equal(s.posts.length, 3);
    assert.equal(s.state.threads[THREAD_ID].outcome, "cap-held");
    s.env.requests = [request("a1", 60, "git status", "resolved")];
    await s.show(70, running(4, 55));
    await s.show(320, running(4, 55));
    assert.equal(s.posts.length, 3, "nothing to send: the approval was answered");
    await s.show(330, completed(4, 55, 330));
    assert.equal(s.posts.length, 4);
    assert.deepEqual([s.posts[3].status, s.posts[3].capped?.folded], ["completed", 1]);
  });
});
