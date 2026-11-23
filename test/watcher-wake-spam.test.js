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
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";

/** What a restarted watcher reads: `state` written to a state file and read back through the store. */
function restartState(state) {
  const stateFile = path.join(mkdtempSync(path.join(tmpdir(), "gd-spam-state-")), "notify-state.json");
  writeNotifyState(state, { stateFile });
  return readNotifyState({ stateFile }).state;
}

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
function setup({ wake, state: saved, now, onPersist, worktreeSignals, runs } = {}) {
  const clock = { now: Date.parse(now ?? T0) };
  const posts = [];
  const logs = [];
  const timers = [];
  const env = { requests: [] };
  const state = saved ?? { createdAt: "2026-10-23T06:00:00.000Z", threads: {} };
  const tracked = [{ bot: "CoreBot", threadId: THREAD_ID }];
  const projection = () => ({
    runs: env.runs ?? [],
    messages: [],
    runtimeRequests: env.requests,
    turnItems: env.requests.map((r) => ({ type: "approval_request", requestId: r.id, requestKind: "command", detail: r.command, options: [{ decision: "accept" }, { decision: "decline" }] })),
    visibleTurnItems: [],
  });
  const core = createWatcherCore({
    pendingWork,
    state,
    persist: () => (onPersist?.(state), true),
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
    // A wake's usage read, held while `env.usageGate` is set: the delivery waits there.
    usageForWake: () => env.usageGate ?? null,
    readTakeovers: () => ({ threads: {} }),
    updateTakeover: () => null,
    ...(worktreeSignals ? { worktreeSignals, worktreeStallMs: 10 * 60_000, headCommit: async () => null } : {}),
  });
  if (runs) env.runs = runs;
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
  /** The shell as T3 shows it now, applied without a pass of its own (a stream update evaluates what it needs). */
  const glance = (thread) => core.applyStreamValues([{ kind: "thread.updated", sequence: ++seq, thread }]);
  return { core, posts, logs, env, state, tracked, show, start, glance, timers };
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

describe("approval re-sends list what is pending now (Codex review)", () => {
  it("a reminder of a pooled approval lists the approvals pending at the re-send, not those of the first wake", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status"), request("a2", 10, "git log")];
    await s.show(10, asking(1, 0, "a1", 10));
    await s.show(16);
    assert.deepEqual(s.posts.map((p) => p.approvals?.map((a) => a.requestId)), [["a1", "a2"]]);
    s.env.requests = [request("a1", 10, "git status"), request("a2", 10, "git log", "resolved"), request("a3", 20, "npm test")];
    await s.show(20, asking(1, 0, "a1", 10));
    await s.show(10 + 31 * 60);
    assert.equal(s.posts.length, 2);
    assert.equal(s.posts[1].resend, 1);
    assert.deepEqual(s.posts[1].approvals?.map((a) => a.requestId), ["a1", "a3"]);
  });
});

describe("approval lists from the projection (Codex review)", () => {
  it("an approval the projection shows answered isn't listed, though the shell still shows it", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status"), request("a2", 10, "git log")];
    await s.show(10, asking(1, 0, "a1", 10));
    await s.show(16);
    s.env.requests = [request("a1", 10, "git status", "resolved"), request("a2", 10, "git log")];
    await s.show(10 + 31 * 60);
    assert.equal(s.posts.length, 2);
    assert.deepEqual(s.posts[1].approvals?.map((a) => a.requestId), ["a2"]);
  });
});

describe("stale wakes are dropped", () => {
  it("an approval the bot's stop ended is dropped as gone; a stop or settle that hasn't taken effect drops nothing (Codex review)", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    s.tracked[0].botStoppedAt = at(12);
    await s.show(13, completed(1, 0, 13, { status: "interrupted" }));
    await s.show(20);
    assert.deepEqual(s.posts, []);
    // The marks are written before the command reaches T3: a settle T3 refuses (the approval still waits) and a stop
    // still under way must not swallow the approval's only wake.
    for (const mark of [{ botSettledAt: at(12) }, { botStoppedAt: at(12) }]) {
      const t = setup();
      await t.start(running(1, 0));
      t.env.requests = [request("a1", 10, "git status")];
      await t.show(10, asking(1, 0, "a1", 10));
      Object.assign(t.tracked[0], mark);
      await t.show(16, asking(1, 0, "a1", 10));
      assert.deepEqual(t.posts.map((p) => p.status), ["approval-pending"], JSON.stringify(mark));
    }
  });

  it("an approval shown again after another request took its place briefly still wakes the bot (Codex review)", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    // a1 is due; while its wake is being built, T3 shows a2 in its place.
    s.env.requests.push(request("a2", 14, "gh pr view 7"));
    let release;
    s.env.usageGate = new Promise((r) => (release = r));
    const due = s.show(15);
    await flush();
    s.glance(asking(1, 0, "a2", 14));
    s.env.usageGate = null;
    release(null);
    await due;
    assert.equal(s.posts.length, 0, "a1 isn't sent while a2 is shown");
    // a2 is answered in its own window: a1 shows again, still waiting.
    s.env.requests[1].status = "resolved";
    await s.show(17, asking(1, 0, "a1", 10));
    await s.show(25);
    assert.deepEqual(s.posts.map((p) => [p.status, p.approval?.kind]), [["approval-pending", "command"]]);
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

  it("an end folded for the next wake before the bot stopped the thread is not carried by a later wake (Codex review)", async () => {
    // dropAfterStop off: the later run's own end goes out with the mark still there.
    const s = setup({ wake: { dropAfterStop: false } });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(70, running(2, 70));
    s.tracked[0].botStoppedAt = at(80);
    await s.show(81, completed(2, 70, 81, { status: "interrupted" }));
    await s.show(200, running(3, 200));
    await s.show(210, completed(3, 200, 210));
    await s.show(300);
    assert.deepEqual(s.posts.map((p) => [p.result?.runId, p.foldedEnds]), [[run(3), undefined]]);
  });

  it("the bot's own stop mid-run: the interrupted end is never sent; a later run of the thread wakes as usual", async () => {
    const s = setup({ wake: { dropAfterStop: false } });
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

  it("a run end dropped for a stop that then failed (its mark rolled back) still wakes the bot (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 0 } });
    await s.start(running(1, 0));
    // The bot's stop is under way (its mark written first) when the run fails on its own.
    s.tracked[0].botStoppedAt = at(30);
    await s.show(31, completed(1, 0, 31, { status: "failed" }));
    assert.deepEqual(s.posts, []);
    // T3 refused the stop: the mark is taken back, and the failure is owed again.
    delete s.tracked[0].botStoppedAt;
    await s.show(40);
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId]), [["failed", run(1)]]);
    assert.ok(s.logs.some((l) => l.event === "stale-drop-undone"));
  });

  it("an end still in its settle window when the bot stopped the thread is not folded into the next run's wake (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 30, approvalPoolSeconds: 0 } });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    s.tracked[0].botStoppedAt = at(65);
    s.env.requests = [request("a1", 66, "git status")];
    await s.show(66, asking(2, 66, "a1", 66));
    await s.show(200);
    assert.deepEqual(s.posts.map((p) => [p.status, p.foldedEnds]), [["approval-pending", undefined]]);
  });

  it("a run the bot stopped whose end is found behind a newer run doesn't wake the bot (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 0, dropAfterStop: false } });
    await s.start(running(1, 0));
    s.tracked[0].botStoppedAt = at(30);
    // The stop's end is never seen as the latest: the shell goes straight to run 2.
    s.env.runs = [{ id: run(1), status: "interrupted", startedAt: at(0), completedAt: at(31) }];
    await s.show(40, running(2, 35));
    await s.show(60);
    await s.show(80, completed(2, 35, 80));
    await s.show(200);
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId ?? null, p.foldedEnds]), [["completed", run(2), undefined]]);
  });

  it("a failed stop gives back a cap-held wake as it was: its count and the ends folded into it (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 0, capWakes: 1 } });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    await s.show(20, running(2, 20));
    await s.show(30, completed(2, 20, 30));
    await s.show(40, running(3, 40));
    await s.show(50, completed(3, 40, 50));
    assert.equal(s.posts.length, 1);
    assert.deepEqual([s.state.threads[THREAD_ID].outcome, s.state.threads[THREAD_ID].capFolded], ["cap-held", 1]);
    // A stop under way (its mark first), then refused: the mark goes, and nothing it dropped is lost.
    s.tracked[0].botStoppedAt = at(60);
    await s.show(61);
    assert.equal(s.state.threads[THREAD_ID].outcome, "dropped-stale");
    delete s.tracked[0].botStoppedAt;
    await s.show(70);
    assert.equal(s.state.threads[THREAD_ID].outcome, "cap-held");
    await s.show(311);
    assert.equal(s.posts.length, 2);
    assert.deepEqual([s.posts[1].result?.runId, s.posts[1].capped?.folded, s.posts[1].foldedEnds?.map((e) => e.runId)], [run(3), 1, [run(2)]]);
  });

  it("staleReason: marks at or after the wake's moment, or the bot's own stop of its run; nothing for an unknown moment", () => {
    const live = completed(1, 0, 60, { status: "failed" });
    const item = { key: `failed:${run(1)}`, payload: { status: "failed", at: at(60) } };
    assert.equal(staleReason(item, live, { stoppedAt: at(60) }), "stopped-after");
    assert.equal(staleReason(item, { ...live, settledAt: at(61) }, { settledAt: at(61) }), "settled-after");
    assert.equal(staleReason(item, live, { settledAt: at(61) }), null, "a settle the thread doesn't show yet counts for nothing");
    const asked = { key: "approval:a1", payload: { status: "approval-pending", at: at(60) } };
    assert.equal(staleReason(asked, live, { stoppedAt: at(61) }), null, "a stop drops a request only by ending it");
    assert.equal(staleReason(item, { ...live, archivedAt: at(90) }, undefined), "archived-after");
    assert.equal(staleReason(item, live, { stoppedAt: at(30) }), "stopped-on-purpose");
    assert.equal(staleReason(item, live, { stoppedAt: at(-10) }), null, "a stop before the run started is another run's");
    assert.equal(staleReason({ ...item, payload: { status: "failed" } }, { ...live, settledAt: at(61) }, { settledAt: at(61) }), null);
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

  it("a restart keeps the count: a wake held before it still waits for the window (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 0 } });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    await turn(s, 2, 20);
    await turn(s, 3, 40);
    await turn(s, 4, 60);
    assert.equal(s.posts.length, 3);
    s.core.flushPersist();
    const again = setup({ wake: { settleSeconds: 0 }, state: restartState(s.state), now: at(100) });
    await again.start(completed(4, 60, 70));
    await again.show(120);
    assert.equal(again.posts.length, 0, "the window is still full after the restart");
    await again.show(311);
    assert.deepEqual(again.posts.map((p) => [p.result?.runId, p.capped?.folded]), [[run(4), 0]]);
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

  it("a cap-held approval goes out listing the approvals pending at release, not those when it was held (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 0, approvalPoolSeconds: 0, capWakes: 1 } });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    s.env.requests = [request("a1", 20, "git status"), request("a2", 20, "git log")];
    await s.show(20, asking(2, 15, "a1", 20));
    assert.equal(s.state.threads[THREAD_ID].outcome, "cap-held");
    s.env.requests = [request("a1", 20, "git status"), request("a2", 20, "git log", "resolved"), request("a3", 100, "rm -rf build")];
    await s.show(311, asking(2, 15, "a1", 20));
    assert.equal(s.posts.length, 2);
    assert.deepEqual(s.posts[1].approvals.map((a) => a.requestId), ["a1", "a3"]);
    assert.deepEqual(s.posts[1].capped, { folded: 0, maxWakes: 1, windowSec: 300 });
  });

  it("re-sends wait for room in the cap too (Codex review)", async () => {
    const s = setup({ wake: { approvalPoolSeconds: 0, capWakes: 1, capWindowSeconds: 3600 } });
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    assert.equal(s.posts.length, 1);
    await s.show(10 + 31 * 60);
    assert.equal(s.posts.length, 1, "no re-send inside the one-wake window");
    await s.show(10 + 3601);
    assert.deepEqual(s.posts.map((p) => p.resend), [undefined, 1]);
  });

  it("a wake the thread already sent, shown again, doesn't replace a held one: its count holds (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 0, approvalPoolSeconds: 0, capWakes: 1 } });
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    s.env.requests.push(request("a2", 20, "git log"));
    await s.show(20, asking(1, 0, "a2", 20));
    assert.equal(s.state.threads[THREAD_ID].outcome, "cap-held");
    // a1 in front again: already told, so nothing goes out, and a2 stays held.
    await s.show(30, asking(1, 0, "a1", 10));
    assert.equal(s.state.threads[THREAD_ID].outcome, "cap-held");
    s.env.requests.push(request("a3", 40, "npm test"));
    await s.show(40, asking(1, 0, "a3", 40));
    await s.show(311);
    assert.equal(s.posts.length, 2);
    assert.deepEqual([s.posts[1].approvals?.[0]?.requestId, s.posts[1].capped?.folded], ["a3", 1]);
  });

  it("a wake's cap charge is in the state file no later than its record (Codex review)", async () => {
    const written = [];
    const s = setup({ wake: { settleSeconds: 0 }, onPersist: (state) => written.push(JSON.parse(JSON.stringify(state))) });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    assert.equal(s.posts.length, 1);
    const first = written.find((w) => w.threads[THREAD_ID]?.outcome === "notified");
    assert.ok(first, "the sent record was written");
    assert.equal(first.wakeCap?.[THREAD_ID]?.length, 1, "with the wake counted");
  });

  it("a final wake the cap can't hold waits for room, then goes out (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 30, capWakes: 1, settledFinal: "send" } });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    await s.show(41);
    assert.equal(s.posts.length, 1);
    await s.show(50, running(2, 50));
    await s.show(60, completed(2, 50, 60));
    // T3 settles the thread (its PR merged) while the end waits out its window: a final wake, held by nothing.
    await s.show(70, completed(2, 50, 60, { settledAt: at(70) }));
    assert.equal(s.posts.length, 1, "the window is full");
    assert.ok(s.logs.some((l) => l.event === "wake-cap-deferred"));
    await s.show(342);
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId, p.final ?? false]), [["completed", run(1), false], ["completed", run(2), true]]);
  });

  it("a thread going back and forth between the same approvals counts each held one once (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 0, approvalPoolSeconds: 0, capWakes: 1 } });
    await s.start(running(1, 0));
    s.env.requests = [request("a1", 10, "git status")];
    await s.show(10, asking(1, 0, "a1", 10));
    s.env.requests.push(request("a2", 20, "git log"), request("a3", 25, "npm test"));
    for (const [sec, id] of [[20, "a2"], [25, "a3"], [30, "a2"], [35, "a3"], [40, "a2"]]) await s.show(sec, asking(1, 0, id, id === "a2" ? 20 : 25));
    await s.show(311);
    assert.equal(s.posts.length, 2);
    assert.deepEqual([s.posts[1].approvals?.[0]?.requestId, s.posts[1].capped?.folded], ["a2", 1]);
  });

  it("a deferred wake is looked at again once, not once per pass (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 30, capWakes: 1, settledFinal: "send" } });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    await s.show(41);
    await s.show(50, running(2, 50));
    await s.show(60, completed(2, 50, 60));
    await s.show(70, completed(2, 50, 60, { settledAt: at(70) }));
    for (const sec of [80, 90, 100, 110]) await s.show(sec);
    const room = Date.parse(at(341));
    assert.equal(s.timers.filter((t) => t.due >= room && t.due <= room + 1000).length, 1);
  });

  it("settling and reopening a thread keeps its count for the window (Codex review)", async () => {
    const s = setup({ wake: { settleSeconds: 0, capWakes: 1 } });
    await s.start(running(1, 0));
    await s.show(10, completed(1, 0, 10));
    await s.show(20, completed(1, 0, 10, { settledAt: at(20) }));
    await s.show(30, running(2, 30));
    await s.show(40, completed(2, 30, 40));
    assert.equal(s.posts.length, 1, "the window is still full");
    await s.show(311);
    assert.deepEqual(s.posts.map((p) => p.result?.runId), [run(1), run(2)]);
  });

  it("a re-send and another wake of the thread due in one pass take one slot of the cap (Codex review)", async () => {
    const worktreeSignals = async () => ({ dirty: true, processes: [{ pid: 42, elapsedSec: 35 * 60, comm: "node", cmd: "node scripts/long.mjs" }] });
    const s = setup({ wake: { settleSeconds: 0, capWakes: 1, capWindowSeconds: 1900, resend: "all" }, worktreeSignals });
    await s.start(running(1, 0, { worktreePath: "/Users/me/wt", branch: "corebot/x" }));
    await s.show(10, completed(1, 0, 10, { worktreePath: "/Users/me/wt", branch: "corebot/x" }));
    assert.equal(s.posts.length, 1);
    for (let sec = 600; sec <= 1900; sec += 100) await s.show(sec);
    assert.equal(s.posts.length, 1, "the window is full");
    await s.show(1911);
    await s.show(1912);
    assert.equal(s.posts.length, 2, "one wake when room opens, not two");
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
