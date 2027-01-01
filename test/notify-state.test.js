import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deriveNotifyState as deriveBare, IDLE_UNSETTLED_MS } from "../lib/wake/derive.js";
import { planNotifications } from "../lib/watcher/core/planning.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";
import { deliverWake } from "../lib/notify-send.js";
import { toWake } from "../lib/wake/format.js";
import { watcherLiveness, STALE_AFTER_MS } from "../lib/watcher/supervisor.js";
import { pickTestThread } from "../lib/cli/commands/notify.js";
import { withHints } from "../lib/wake/hints.js";

function shellThread(overrides = {}) {
  return {
    id: "th_1",
    projectId: "proj_1",
    title: "Fix bug",
    status: "running",
    latestRunId: "run_1",
    latestRunCompletedAt: null,
    pendingRuntimeRequest: null,
    latestVisibleMessage: { text: "secret thread content" },
    ...overrides,
  };
}

/** deriveNotifyState with the thread's pending work as the T3 backend reports it. */
const deriveNotifyState = (t, nowMs, options = {}) => deriveBare(t, nowMs, { pendingWork: pendingWork(t), ...options });

const tracked = [{ bot: "CoreBot", threadId: "th_1" }];
const yes = () => true;

const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "review", childThreadId: "thread:delegated-task:x" };

describe("deriveNotifyState", () => {
  it("holds a completed run while background work is pending (a subagent, a command, a monitor reporting into the turn), and only then", () => {
    const done = { status: "completed", latestRunCompletedAt: "2026-10-21T07:00:00.000Z" };
    const soon = Date.parse(done.latestRunCompletedAt) + 60_000; // inside the stall window
    assert.equal(deriveNotifyState(shellThread({ ...done, pendingBackgroundTasks: [SUBAGENT] }), soon), null);
    assert.equal(deriveNotifyState(shellThread({ ...done, pendingBackgroundTasks: [{ kind: "command", taskId: "c" }, SUBAGENT] }), soon), null);
    assert.equal(deriveNotifyState(shellThread({ ...done, pendingBackgroundTasks: [{ kind: "command", taskId: "c", awaited: true }] }), soon), null);
    assert.equal(deriveNotifyState(shellThread({ ...done, pendingBackgroundTasks: [{ kind: "background_task", taskId: "b" }] }), soon), null);
    // A command the agent didn't say it waits on ends in a new run of the thread (its end wakes the agent), and so does each line of a
    // monitor it started: the turn carries on by itself, so its "tests running" end is no result.
    assert.equal(deriveNotifyState(shellThread({ ...done, pendingBackgroundTasks: [{ kind: "command", taskId: "c" }] }), soon), null);
    assert.equal(deriveNotifyState(shellThread({ ...done, pendingBackgroundTasks: [{ kind: "monitor", taskId: "m" }] }), soon), null);
    // Released when the work is gone.
    for (const pendingBackgroundTasks of [[], undefined, null]) {
      assert.equal(deriveNotifyState(shellThread({ ...done, pendingBackgroundTasks }), soon)?.key, "completed:run_1");
    }
    // Only a completed run waits: a failure or an interrupt of a run that started is not followed by the work's end.
    for (const status of ["failed", "interrupted", "cancelled"]) {
      assert.equal(deriveNotifyState(shellThread({ status, latestRunStartedAt: done.latestRunCompletedAt, pendingBackgroundTasks: [SUBAGENT] }), soon)?.key, `${status}:run_1`);
    }
    // The handback path can still see the held state.
    assert.equal(deriveNotifyState(shellThread({ ...done, pendingBackgroundTasks: [SUBAGENT] }), soon, { ignoreHold: true })?.key, "completed:run_1");
    // Without the backend's list nothing is held.
    assert.equal(deriveBare(shellThread({ ...done, pendingBackgroundTasks: [SUBAGENT] }), soon)?.key, "completed:run_1");
  });

  it("a follow-up stopped before it started while work is out is held too, and decided once the work ends", () => {
    const stopped = { status: "cancelled", latestRunId: "run_2", latestRunStartedAt: null, latestRunRequestedAt: "2026-10-21T07:00:00.000Z", latestRunCompletedAt: "2026-10-21T07:00:01.000Z" };
    const soon = Date.parse(stopped.latestRunCompletedAt) + 60_000;
    assert.equal(deriveNotifyState(shellThread({ ...stopped, pendingBackgroundTasks: [SUBAGENT] }), soon), null);
    assert.equal(deriveNotifyState(shellThread({ ...stopped, pendingBackgroundTasks: [SUBAGENT] }), soon + 20 * 60_000)?.status, "stalled");
    assert.equal(deriveNotifyState(shellThread({ ...stopped, pendingBackgroundTasks: [] }), soon)?.key, "cancelled:run_2");
  });

  it("watches alone (a pull-request watch) hold only for the monitor cap, then the end goes out listing them", () => {
    const watch = { taskId: "pull-request-watch:github.com/acme/app#7", kind: "monitor", description: "Watching pull request #7", awaited: true };
    const done = { status: "completed", latestRunCompletedAt: "2026-10-21T07:00:00.000Z", pendingBackgroundTasks: [watch] };
    const end = Date.parse(done.latestRunCompletedAt);
    assert.equal(deriveNotifyState(shellThread(done), end + 9 * 60_000), null);
    assert.equal(deriveNotifyState(shellThread(done), end + 10 * 60_000)?.key, "completed:run_1", "default cap: 10 minutes, never a stall");
    assert.equal(deriveNotifyState(shellThread(done), end + 3 * 60_000, { monitorHoldMs: 2 * 60_000 })?.key, "completed:run_1");
    // Even a short stall window doesn't turn a watch into a stall: the cap ends it.
    assert.equal(deriveNotifyState(shellThread(done), end + 5 * 60_000, { stallMs: 60_000 }), null);
    // A subagent next to the watch: held until the stall window, as for the subagent alone.
    const both = shellThread({ ...done, pendingBackgroundTasks: [watch, SUBAGENT] });
    assert.equal(deriveNotifyState(both, end + 15 * 60_000), null);
    assert.equal(deriveNotifyState(both, end + 20 * 60_000)?.status, "stalled");
  });

  it("a delegated task that never ends is stalled after the window, then covered by the idle reminder", () => {
    const completedAt = "2026-10-20T00:00:00.000Z";
    const t = shellThread({ status: "completed", latestRunCompletedAt: completedAt, pendingBackgroundTasks: [SUBAGENT] });
    const before = Date.parse(completedAt) + IDLE_UNSETTLED_MS - 1000;
    assert.equal(deriveNotifyState(t, before).status, "stalled");
    assert.equal(deriveNotifyState(t, before + 2000).status, "idle-unsettled");
  });

  it("is null while running or idle", () => {
    assert.equal(deriveNotifyState(shellThread()), null);
    assert.equal(deriveNotifyState(shellThread({ status: "waiting" })), null);
    assert.equal(deriveNotifyState(shellThread({ status: "idle", latestRunId: null })), null);
  });

  it("keys terminal states by run id", () => {
    const d = deriveNotifyState(
      shellThread({ status: "completed", latestRunCompletedAt: "2026-10-21T07:00:00.000Z" }),
      Date.parse("2026-10-21T08:00:00.000Z"),
    );
    assert.deepEqual(d, { status: "completed", key: "completed:run_1", at: "2026-10-21T07:00:00.000Z" });
    assert.equal(deriveNotifyState(shellThread({ status: "failed" })).key, "failed:run_1");
  });

  it("prefers a pending approval over run status", () => {
    const d = deriveNotifyState(
      shellThread({
        status: "waiting",
        pendingRuntimeRequest: { id: "req_9", kind: "permission", createdAt: "2026-10-21T07:01:00.000Z" },
      }),
    );
    assert.equal(d.status, "approval-pending");
    assert.equal(d.key, "approval:req_9");
  });

  it("reports a pending question separately from an approval", () => {
    const d = deriveNotifyState(
      shellThread({
        status: "running",
        pendingRuntimeRequest: { id: "req_q", kind: "user_input", createdAt: "2026-10-21T07:01:00.000Z" },
      }),
    );
    assert.deepEqual(d, { status: "question-pending", key: "question:req_q", at: "2026-10-21T07:01:00.000Z" });
  });

  it("is null for a settled thread", () => {
    assert.equal(deriveNotifyState(shellThread({ status: "completed", settledAt: "2026-10-21T08:00:00.000Z" })), null);
    assert.equal(deriveNotifyState(shellThread({ status: "completed", settledOverride: "settled" })), null);
  });

  it("flags a thread idle and unsettled for more than a day", () => {
    const done = "2026-10-20T07:00:00.000Z";
    const t = shellThread({ status: "completed", latestRunCompletedAt: done });
    const now = Date.parse(done);
    assert.equal(deriveNotifyState(t, now + IDLE_UNSETTLED_MS - 1000).key, "completed:run_1");
    assert.deepEqual(deriveNotifyState(t, now + IDLE_UNSETTLED_MS + 1000), {
      status: "idle-unsettled",
      key: "idle-unsettled:run_1",
      at: "2026-10-21T07:00:00.000Z",
    });
    // Not while running, waiting on someone, archived, or settled.
    assert.equal(deriveNotifyState({ ...t, status: "running", activeRunId: "run_2" }, now + 2 * IDLE_UNSETTLED_MS), null);
    assert.equal(
      deriveNotifyState({ ...t, pendingRuntimeRequest: { id: "r", kind: "command" } }, now + 2 * IDLE_UNSETTLED_MS).status,
      "approval-pending",
    );
    assert.equal(deriveNotifyState({ ...t, archivedAt: done }, now + 2 * IDLE_UNSETTLED_MS).key, "completed:run_1");
    assert.equal(deriveNotifyState({ ...t, settledAt: done }, now + 2 * IDLE_UNSETTLED_MS), null);
  });
});

describe("planNotifications: takeover hold", () => {
  it("records a paused thread's state without sending, and decides nothing while checking", () => {
    const nowIso = "2026-10-21T08:10:00.000Z";
    const t = shellThread({ status: "completed", latestRunCompletedAt: "2026-10-21T08:05:00.000Z" });
    const plan = (hold) =>
      planNotifications({ tracked, liveById: new Map([["th_1", t]]), state: { threads: {} }, baseline: false, isConfigured: yes, nowIso, hold: () => hold });
    const paused = plan("paused");
    assert.deepEqual(paused.send, []);
    assert.equal(paused.record.th_1.outcome, "paused");
    assert.deepEqual(plan("checking"), { send: [], record: {} });
    assert.equal(plan(null).send.length, 1);
  });
});

describe("planNotifications: idle reminder then archive / unarchive", () => {
  it("does not resend the completion or the reminder", () => {
    const done = "2026-10-19T07:00:00.000Z";
    const nowIso = "2026-10-21T07:00:00.000Z";
    const t = shellThread({ status: "completed", latestRunCompletedAt: done });
    const state = { threads: { th_1: { key: "idle-unsettled:run_1" } } };
    const plan = (thread) =>
      planNotifications({ tracked, liveById: new Map([["th_1", thread]]), state, baseline: false, isConfigured: yes, nowIso });
    assert.equal(plan({ ...t, archivedAt: nowIso }).send.length, 0, "archived: completed:run_1 is covered by the reminder");
    assert.equal(plan(t).send.length, 0, "unarchived: same reminder, not sent twice");
    // A new run after the reminder is a new state.
    assert.equal(plan({ ...t, latestRunId: "run_2", latestRunCompletedAt: nowIso, archivedAt: nowIso }).send[0].key, "completed:run_2");
  });
});

describe("planNotifications: questions, idle-unsettled, settled", () => {
  it("sends question-pending through the same notify path", () => {
    const state = { threads: {} };
    const live = new Map([["th_1", shellThread({ pendingRuntimeRequest: { id: "rq", kind: "user_input" } })]]);
    const out = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(out.send[0].payload.status, "question-pending");
  });

  it("flags idle-unsettled once, after the completion was notified", () => {
    const done = "2026-10-19T07:00:00.000Z";
    const state = { threads: { th_1: { key: "completed:run_1" } } };
    const live = new Map([["th_1", shellThread({ status: "completed", latestRunCompletedAt: done })]]);
    const nowIso = "2026-10-21T07:00:00.000Z";
    const first = planNotifications({ tracked, liveById: live, state, baseline: false, notBefore: "2026-10-01T00:00:00.000Z", isConfigured: yes, nowIso });
    assert.equal(first.send.length, 1);
    assert.equal(first.send[0].payload.status, "idle-unsettled");
    state.threads.th_1 = { key: first.send[0].key };
    const again = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes, nowIso });
    assert.equal(again.send.length, 0);
  });

  it("stops tracking settled threads", () => {
    const state = { threads: {} };
    const live = new Map([["th_1", shellThread({ status: "completed", settledAt: "2026-10-21T07:00:00.000Z" })]]);
    const out = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(out.send.length, 0);
    assert.deepEqual(out.record, {});
  });
});

describe("planNotifications", () => {
  it("sends once per state change and never includes thread content", () => {
    const state = { threads: {} };
    const live = new Map([["th_1", shellThread({ status: "completed" })]]);
    const first = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes, nowIso: "N" });
    assert.equal(first.send.length, 1);
    assert.deepEqual(first.send[0].payload, {
      bot: "CoreBot",
      threadId: "th_1",
      title: "Fix bug",
      projectId: "proj_1",
      status: "completed",
      reason: "completed",
      at: "N",
    });
    assert.ok(!JSON.stringify(first.send[0].payload).includes("secret"));

    state.threads.th_1 = { key: first.send[0].key };
    const again = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(again.send.length, 0);

    live.set("th_1", shellThread({ status: "completed", latestRunId: "run_2" }));
    const next = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(next.send.length, 1);
    assert.equal(next.send[0].key, "completed:run_2");
  });

  it("notifies approval then completion of the same run", () => {
    const state = { threads: {} };
    const live = new Map([
      ["th_1", shellThread({ status: "waiting", pendingRuntimeRequest: { id: "req_1", kind: "permission" } })],
    ]);
    const a = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(a.send[0].payload.status, "approval-pending");
    state.threads.th_1 = { key: a.send[0].key };
    live.set("th_1", shellThread({ status: "completed" }));
    const b = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(b.send[0].payload.status, "completed");
  });

  it("baseline records current states without sending (first run catch-up guard)", () => {
    const live = new Map([["th_1", shellThread({ status: "completed" })]]);
    const r = planNotifications({ tracked, liveById: live, state: { threads: {} }, baseline: true, isConfigured: yes });
    assert.equal(r.send.length, 0);
    assert.equal(r.record.th_1.outcome, "baseline");
    assert.equal(r.record.th_1.key, "completed:run_1");
  });

  it("catches up a completion missed while the watcher was down", () => {
    const state = { threads: { th_1: { key: "approval:req_1" } } };
    const live = new Map([["th_1", shellThread({ status: "failed", latestRunId: "run_1" })]]);
    const r = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: yes });
    assert.equal(r.send.length, 1);
    assert.equal(r.send[0].payload.status, "failed");
  });

  it("never sends states older than the watcher's first start (notBefore)", () => {
    const live = new Map([
      ["th_1", shellThread({ status: "completed", latestRunCompletedAt: "2026-10-21T06:00:00.000Z" })],
    ]);
    const args = { tracked, liveById: live, state: { threads: {} }, baseline: false, isConfigured: yes, nowIso: "2026-10-21T08:00:00.000Z" };
    const old = planNotifications({ ...args, notBefore: "2026-10-21T07:00:00.000Z" });
    assert.equal(old.send.length, 0);
    assert.equal(old.record.th_1.outcome, "baseline");
    const fresh = planNotifications({ ...args, notBefore: "2026-10-21T05:00:00.000Z" });
    assert.equal(fresh.send.length, 1);
  });

  it("skips deleted threads", () => {
    const live = new Map([["th_1", shellThread({ status: "completed", deletedAt: "2026-10-21T07:00:00.000Z" })]]);
    const r = planNotifications({ tracked, liveById: live, state: { threads: {} }, baseline: false, isConfigured: yes });
    assert.equal(r.send.length, 0);
    assert.deepEqual(r.record, {});
  });

  it("records unconfigured bots silently and ignores untracked or missing threads", () => {
    const live = new Map([
      ["th_1", shellThread({ status: "completed" })],
      ["th_other", shellThread({ id: "th_other", status: "completed" })],
    ]);
    const r = planNotifications({
      tracked: [...tracked, { bot: "ScribeBot", threadId: "th_gone" }],
      liveById: live,
      state: { threads: {} },
      baseline: false,
      isConfigured: () => false,
    });
    assert.equal(r.send.length, 0);
    assert.equal(r.record.th_1.outcome, "no-config");
    assert.equal(r.record.th_other, undefined);
    assert.equal(r.record.th_gone, undefined);
  });
});

describe("notify state files", () => {
  it("one written only for a credentials problem doesn't count as a first run done", () => {
    const stateFile = path.join(mkdtempSync(path.join(tmpdir(), "gd-notify-")), "notify-state.json");
    writeNotifyState({ version: 1, createdAt: "2026-10-28T00:00:00.000Z", threads: {}, authTold: "refused" }, { stateFile });
    const first = readNotifyState({ stateFile });
    assert.equal(first.exists, false, "the first snapshot is still a baseline");
    assert.equal(first.state.authTold, "refused");
    writeNotifyState({ ...first.state, authTold: undefined }, { stateFile });
    assert.equal(readNotifyState({ stateFile }).exists, false, "nor once the problem is fixed");
    writeNotifyState({ ...first.state, lastSeenAt: "2026-10-28T00:01:00.000Z" }, { stateFile });
    assert.equal(readNotifyState({ stateFile }).exists, true);
  });

  it("round-trips state and reports whether it existed", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-notify-"));
    const stateFile = path.join(dir, "notify-state.json");
    assert.equal(readNotifyState({ stateFile }).exists, false);
    writeNotifyState({ version: 1, threads: { a: { key: "completed:r" } } }, { stateFile });
    const read = readNotifyState({ stateFile });
    assert.equal(read.exists, true);
    assert.equal(read.state.threads.a.key, "completed:r");
    writeFileSync(stateFile, "garbage");
    const corrupt = readNotifyState({ stateFile });
    assert.equal(corrupt.exists, true);
    assert.deepEqual(corrupt.state.threads, {});
    // Cutoff = last write, so a corrupt file cannot replay every old completion.
    assert.ok(Number.isFinite(Date.parse(corrupt.state.createdAt)));
  });

  it("a plan's recorded states survive a write and read, so the next plan sends nothing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-notify-"));
    const stateFile = path.join(dir, "notify-state.json");
    const live = new Map([["th_1", shellThread({ status: "completed" })]]);
    const { state } = readNotifyState({ stateFile });
    const first = planNotifications({ tracked, liveById: live, state, baseline: false, isConfigured: () => false, nowIso: "2026-01-01T00:00:00.000Z" });
    assert.equal(first.send.length, 0);
    assert.equal(first.record.th_1.key, "completed:run_1");
    writeNotifyState({ ...state, threads: { ...state.threads, ...first.record } }, { stateFile });
    const again = planNotifications({ tracked, liveById: live, state: readNotifyState({ stateFile }).state, baseline: false, isConfigured: yes });
    assert.deepEqual(again, { send: [], record: {} });
  });
});

describe("deliverWake to a grokbot entry", () => {
  const entry = { url: "https://example.test/hook", key: "Bearer k", header: "Authorization" };
  const noSleep = { sleep: async () => {}, retryDelaysMs: [1, 1] };

  it("sends the key verbatim in the configured header", async () => {
    let seen;
    const res = await deliverWake(entry, toWake({ a: 1 }), {
      ...noSleep,
      fetch: async (url, init) => {
        seen = { url, init };
        return { ok: true, status: 200 };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(seen.init.headers.Authorization, "Bearer k");
    // The payload as given, plus the hints every wake carries (lib/wake/hints.js).
    assert.equal(seen.init.body, JSON.stringify(withHints({ a: 1 })));
  });

  it("retries network errors and 5xx, then gives up", async () => {
    let calls = 0;
    const res = await deliverWake(entry, toWake({}), {
      ...noSleep,
      fetch: async () => {
        calls++;
        if (calls === 1) throw new Error("ECONNRESET");
        return { ok: false, status: 503 };
      },
    });
    assert.equal(calls, 3);
    assert.equal(res.ok, false);
    assert.equal(res.permanent, undefined);
  });

  it("does not retry a 401", async () => {
    let calls = 0;
    const res = await deliverWake(entry, toWake({}), { ...noSleep, fetch: async () => (calls++, { ok: false, status: 401 }) });
    assert.equal(calls, 1);
    assert.equal(res.permanent, true);
  });
});

describe("watcher liveness and test-thread pick", () => {
  it("needs a live pid and a fresh heartbeat", () => {
    const now = Date.parse("2026-10-21T07:00:00Z");
    const alive = { kill: () => true };
    const dead = { kill: () => { throw Object.assign(new Error("x"), { code: "ESRCH" }); } };
    const fresh = { pid: 42, heartbeatAt: new Date(now - 5000).toISOString() };
    assert.equal(watcherLiveness(fresh, now, alive).running, true);
    assert.equal(watcherLiveness(fresh, now, dead).reason, "process-gone");
    const stale = { pid: 42, heartbeatAt: new Date(now - STALE_AFTER_MS - 1).toISOString() };
    assert.equal(watcherLiveness(stale, now, alive).reason, "heartbeat-stale");
    assert.equal(watcherLiveness(null, now, alive).reason, "no-pid-file");
  });

  it("picks the newest logged thread unless one is given", () => {
    const log = [
      { threadId: "old", createdAt: "2026-10-20T00:00:00Z" },
      { threadId: "new", createdAt: "2026-10-21T00:00:00Z" },
    ];
    assert.equal(pickTestThread(log), "new");
    assert.equal(pickTestThread(log, "given"), "given");
    assert.equal(pickTestThread([]), null);
  });
});
