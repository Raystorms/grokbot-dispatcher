import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseNotifyConfig } from "../lib/state/notify-config.js";
import { DEFAULT_STALL_MS, deriveNotifyState as deriveBare, resolveStallMs } from "../lib/wake/derive.js";
import { isCoveredBy } from "../lib/watcher/core/planning.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { wakeReason } from "../lib/wake/statuses.js";
import { RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { T_DONE, at, MIN, SUBAGENT, SUBAGENT_2, RUN, shell, projection, setup } from "./wake-helpers.js";
import { flush } from "./helpers/core-harness.js";

/** deriveNotifyState with the thread's pending work as the T3 backend reports it. */
const deriveNotifyState = (t, nowMs, options = {}) => deriveBare(t, nowMs, { pendingWork: pendingWork(t), ...options });

describe("stall window config", () => {
  it("env wins over notify.json, values are clamped, and nothing can switch the window off", () => {
    assert.equal(resolveStallMs({}), DEFAULT_STALL_MS);
    assert.equal(DEFAULT_STALL_MS, 20 * MIN);
    assert.equal(resolveStallMs({ config: { stallMinutes: 5 } }), 5 * MIN);
    assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: "7" }, config: { stallMinutes: 5 } }), 7 * MIN);
    assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: "0.2" } }), 1 * MIN, "at least a minute");
    assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: "99999" } }), 24 * 60 * MIN, "at most a day");
    for (const bad of ["0", "-3", "never", "", "  "]) {
      assert.equal(resolveStallMs({ env: { GROKBOT_DISPATCHER_STALL_MINUTES: bad }, config: { stallMinutes: 9 } }), 9 * MIN, `env "${bad}" falls through`);
      assert.equal(resolveStallMs({ config: { stallMinutes: bad } }), DEFAULT_STALL_MS);
    }
  });

  it("notify.json keeps stallMinutes", () => {
    assert.equal(parseNotifyConfig('{"bots":{},"stallMinutes":12}').stallMinutes, 12);
    assert.equal(parseNotifyConfig('{"bots":{}}').stallMinutes, undefined);
  });
});

describe("deriveNotifyState: stalled", () => {
  it("holds inside the window, reports stalled after it, and the fail-open states never wait", () => {
    const done = Date.parse(T_DONE);
    assert.equal(deriveNotifyState(shell(), done + 19 * MIN), null);
    const s = deriveNotifyState(shell(), done + 20 * MIN);
    assert.deepEqual(s, { status: "stalled", key: `stalled:${RUN}`, at: at(20 * MIN), idleSince: T_DONE });
    // Later activity restarts the window.
    assert.equal(deriveNotifyState(shell(), done + 25 * MIN, { activitySinceMs: done + 10 * MIN }), null);
    assert.equal(deriveNotifyState(shell(), done + 30 * MIN, { activitySinceMs: done + 10 * MIN })?.status, "stalled");
    // Custom window.
    assert.equal(deriveNotifyState(shell(), done + 2 * MIN, { stallMs: MIN })?.status, "stalled");
    // A question, an approval, an error or an interrupt wakes at once, task or not.
    const q = { pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: T_DONE } };
    assert.equal(deriveNotifyState(shell(q), done + MIN)?.status, "question-pending");
    const ap = { pendingRuntimeRequest: { id: "ap1", kind: "command", createdAt: T_DONE } };
    assert.equal(deriveNotifyState(shell(ap), done + MIN)?.status, "approval-pending");
    for (const status of ["failed", "interrupted", "cancelled"]) assert.equal(deriveNotifyState(shell({ status, latestRunStartedAt: T_DONE }), done + MIN)?.status, status);
    // A follow-up stopped before it started is no turn of its own: the turn before it is still held.
    for (const status of ["interrupted", "cancelled"]) assert.equal(deriveNotifyState(shell({ status }), done + MIN), null);
    assert.equal(deriveNotifyState(shell({ pendingBackgroundTasks: [] }), done + MIN)?.status, "completed");
    // No timestamps at all: wake rather than hold with nothing to count from.
    assert.equal(deriveNotifyState(shell({ latestRunCompletedAt: null }), done)?.status, "stalled");
  });

  it("maps statuses to wake reasons", () => {
    assert.deepEqual(
      ["completed", "stalled", "failed", "interrupted", "cancelled", "question-pending", "approval-pending", "idle-unsettled"].map(wakeReason),
      ["completed", "stalled", "error", "interrupted", "interrupted", "question", "approval", "idle"],
    );
  });
});

describe("watcher: stalled wake", () => {
  it("sends stalled (with idle time and the pending tasks) when the window ends, on its own timer", async () => {
    const { core, posts, logs, timers, tick } = setup();
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0, "held");
    assert.ok(logs.some((l) => l.event === "hold-pending-work" && l.stallMin === 20));
    assert.equal(timers.length, 1, "a re-check is scheduled for the deadline");
    await tick(18 * MIN);
    assert.equal(posts.length, 0);
    await tick(2 * MIN);
    assert.equal(posts.length, 1);
    const p = posts[0];
    assert.equal(p.status, "stalled");
    assert.equal(p.reason, "stalled");
    assert.equal(p.idleSec, 21 * 60, "from the run's end to now");
    assert.equal(p.idleSince, T_DONE);
    assert.deepEqual(p.pendingTasks, [{ kind: "subagent", description: "Codex review: wake stall" }]);
    assert.equal(p.result.reason, "stalled");
    assert.equal(p.result.lastMessage.text, "Opened https://github.com/o/r/pull/9 for this.");
    // Sent once.
    await core.evaluate();
    await tick(MIN);
    assert.equal(posts.length, 1);
  });

  it("a change in the pending tasks counts as activity and restarts the window", async () => {
    const { core, posts, tick } = setup({ stallMs: 10 * MIN });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ pendingBackgroundTasks: [SUBAGENT, SUBAGENT_2] })] });
    await core.evaluate();
    await tick(8 * MIN); // 9 min after the run's end
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ pendingBackgroundTasks: [SUBAGENT] }) }]);
    await core.evaluate();
    await tick(5 * MIN); // 14 min after the end, 5 since the change
    assert.equal(posts.length, 0);
    await tick(5 * MIN + 1000);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.equal(posts[0].idleSec, 10 * 60 + 1);
  });

  it("the window comes from notify.json, then GROKBOT_DISPATCHER_STALL_MINUTES", async () => {
    const a = setup({ config: { stallMinutes: 3 } });
    a.core.applyHttpSnapshot({ threads: [shell()] });
    await a.core.evaluate();
    await a.tick(2 * MIN + 1000);
    assert.deepEqual(a.posts.map((p) => p.status), ["stalled"]);
    const b = setup({ config: { stallMinutes: 3 }, env: { GROKBOT_DISPATCHER_STALL_MINUTES: "30" } });
    b.core.applyHttpSnapshot({ threads: [shell()] });
    await b.core.evaluate();
    await b.tick(25 * MIN);
    assert.equal(b.posts.length, 0);
    await b.tick(5 * MIN + 1000);
    assert.equal(b.posts.length, 1);
  });

  it("catch-up after a restart: a held thread past its window is sent stalled at once, and only once", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const first = setup({ state });
    first.core.applyHttpSnapshot({ threads: [shell()] });
    await first.core.evaluate();
    assert.equal(first.posts.length, 0);
    // The watcher was down for an hour.
    const second = setup({ state });
    second.clock.now = Date.parse(T_DONE) + 60 * MIN;
    second.core.applyHttpSnapshot({ threads: [shell()] });
    await second.core.evaluate();
    await flush();
    assert.deepEqual(second.posts.map((p) => p.status), ["stalled"]);
    assert.equal(state.threads.a.key, `stalled:${RUN}`);
    const third = setup({ state });
    third.clock.now = Date.parse(T_DONE) + 61 * MIN;
    third.core.applyHttpSnapshot({ threads: [shell()] });
    await third.core.evaluate();
    await flush();
    assert.equal(third.posts.length, 0, "already sent before the restart");
  });

  it("after a stalled wake: the task ending with the thread still completed sends that run's completed (a state change), once; a resumed thread's next end wakes", async () => {
    const { core, posts, tick, logs, state } = setup({ stallMs: 5 * MIN });
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    await core.evaluate();
    await tick(5 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ pendingBackgroundTasks: [] }) }]);
    await flush();
    // The stall said the turn still waited on its task; the task's end is the news the bot waits for.
    assert.deepEqual(posts.map((p) => p.status), ["stalled", "completed"]);
    assert.equal(posts[1].at, T_DONE, "about the turn's end");
    assert.ok(!logs.some((l) => l.event === "skip-stale"));
    // A direct state read: the recorded end is what a restart dedupes against (below).
    assert.equal(state.threads.a.key, `completed:${RUN}`);
    // The same end twice is a duplicate: planned again (a restart), never sent again.
    const again = setup({ state });
    again.core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await again.core.evaluate();
    await flush();
    assert.deepEqual(again.posts, []);
    await tick(60 * MIN);
    assert.deepEqual(posts.filter((p) => !p.resend).map((p) => p.status), ["stalled", "completed"], "and never sent later either");
    const next = "run:thread:a:ordinal:4";
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "running", latestRunId: next, activeRunId: next, latestRunCompletedAt: null, pendingBackgroundTasks: [] }) }]);
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 4, thread: shell({ latestRunId: next, latestRunCompletedAt: at(20 * MIN), pendingBackgroundTasks: [] }) }]);
    await flush();
    assert.deepEqual(posts.filter((p) => !p.resend).map((p) => p.status), ["stalled", "completed", "completed"]);
    assert.equal(posts.filter((p) => !p.resend).at(-1).at, at(20 * MIN));
  });

  it("a run's end behind a later wake that told the bot of that end is a late duplicate: dropped; behind a pending-work stall it goes out", async () => {
    const restart = (stall) => setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {}, woken: { a: { [`${RUN}|stalled`]: { sentAt: at(21 * MIN), resends: 0, at: at(20 * MIN), ...stall } } } } });
    // An unwoken stall (the turn had ended and got no wake): it stood for that end.
    const dup = restart({ unwoken: true });
    dup.core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await dup.core.evaluate();
    await flush();
    assert.deepEqual(dup.posts, []);
    assert.ok(dup.logs.some((l) => l.event === "skip-stale" && l.status === "completed" && l.behind === `${RUN}|stalled`));
    // A pending-work stall (and one an older watcher kept without the mark): the end is news.
    const news = restart({});
    news.core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await news.core.evaluate();
    await flush();
    assert.deepEqual(news.posts.map((p) => [p.status, p.at]), [["completed", T_DONE]]);
    // A stall behind a later wake of its run is still a late duplicate.
    const stale = setup({ stallMs: 5 * MIN, state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {}, woken: { a: { [`${RUN}|failed`]: { sentAt: at(41 * MIN), resends: 0, at: at(40 * MIN) } } } } });
    stale.clock.now = Date.parse(T_DONE) + 30 * MIN;
    stale.core.applyHttpSnapshot({ threads: [shell()] });
    await stale.core.evaluate();
    await flush();
    assert.deepEqual(stale.posts, []);
    assert.ok(stale.logs.some((l) => l.event === "skip-stale" && l.status === "stalled"));
  });

  it("an end of an earlier run than one the bot already has is dropped; one that ended after that wake's moment is news, sent", async () => {
    const RUN4 = "run:thread:a:ordinal:4";
    // The bot already has run 4's end (woken by an earlier watcher), about 08:30.
    const woken = () => ({ a: { [`completed:${RUN4}|completed`]: { sentAt: at(31 * MIN), resends: 0, at: at(30 * MIN) } } });
    const late = setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {}, woken: woken() } });
    late.core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await late.core.evaluate();
    await flush();
    assert.deepEqual(late.posts, [], "run 3's end at 08:00 is older news");
    assert.ok(late.logs.some((l) => l.event === "skip-stale" && l.behind === `completed:${RUN4}|completed`));
    // Run 3 kept going and ended at 08:40, after run 4's wake: that result is new to the bot.
    const news = setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {}, woken: woken() } });
    news.clock.now = Date.parse(at(41 * MIN));
    news.core.applyHttpSnapshot({ threads: [shell({ latestRunCompletedAt: at(40 * MIN), pendingBackgroundTasks: [] })] });
    await news.core.evaluate();
    await flush();
    assert.deepEqual(news.posts.map((p) => [p.status, p.at]), [["completed", at(40 * MIN)]]);
    // A newer run's wake an older watcher kept without its moment: not known to be later, so run 3's end goes out.
    const unknown = { a: { [`completed:${RUN4}|completed`]: { sentAt: at(31 * MIN), resends: 0 } } };
    const old = setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {}, woken: unknown } });
    old.core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await old.core.evaluate();
    await flush();
    assert.deepEqual(old.posts.map((p) => p.status), ["completed"]);
  });

  it("an earlier run that ended after a newer run went quiet is news, though that run's stall came due later", async () => {
    const RUN4 = "run:thread:a:ordinal:4";
    // Run 4 went quiet at 08:10 and its stall came due at 08:30; run 3 (this shell) ended at 08:20.
    const woken = (since) => ({ a: { [`${RUN4}|stalled`]: { sentAt: at(31 * MIN), resends: 0, at: at(30 * MIN), ...since } } });
    const send = async (since) => {
      const s = setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {}, woken: woken(since) } });
      s.clock.now = Date.parse(at(32 * MIN));
      s.core.applyHttpSnapshot({ threads: [shell({ latestRunCompletedAt: at(20 * MIN), pendingBackgroundTasks: [] })] });
      await s.core.evaluate();
      await flush();
      return s.posts.map((p) => [p.status, p.at]);
    };
    assert.deepEqual(await send({ since: at(10 * MIN) }), [["completed", at(20 * MIN)]]);
    // A stall an older watcher kept without when its run went quiet: its moment is when it came due, as before.
    assert.deepEqual(await send({}), []);
  });

  it("a question while a task is pending wakes at once, without waiting for the window", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ threads: [shell({ pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: at(30_000) } })] });
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.status), ["question-pending"]);
    assert.equal(posts[0].result, undefined, "questions carry no result block");
  });

  it("an unread stalled wake is re-sent with the same result", async () => {
    const { core, posts, tick } = setup({ stallMs: MIN });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    await tick(RESEND_FIRST_MS);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 2);
    assert.equal(posts[1].resend, 1);
    assert.deepEqual(posts[1].result, posts[0].result);
  });

  it("a follow-up queued behind a delegated task, with nothing running, stalls too (it would get no idle reminder)", async () => {
    const r8 = "run:thread:a:ordinal:4";
    const queued = shell({ status: "queued", latestRunId: r8, activeRunId: null, latestRunCompletedAt: null, latestRunRequestedAt: T_DONE });
    const { core, posts, tick } = setup();
    core.applyHttpSnapshot({ threads: [queued] });
    await core.evaluate();
    await tick(10 * MIN);
    assert.equal(posts.length, 0);
    await tick(10 * MIN + 1000);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.equal(posts[0].result.runId, r8);
    // The queued run wrote nothing yet: the thread's last message stands in.
    assert.equal(posts[0].result.lastMessage.text, "Opened https://github.com/o/r/pull/9 for this.");
    // Without any timestamp the window counts from when the watcher first saw it, not from never.
    const bare = shell({ status: "queued", latestRunId: r8, activeRunId: null, latestRunCompletedAt: null });
    const b = setup();
    b.core.applyHttpSnapshot({ threads: [bare] });
    await b.core.evaluate();
    await flush();
    assert.equal(b.posts.length, 0);
    await b.tick(20 * MIN + 1000);
    assert.deepEqual(b.posts.map((p) => p.status), ["stalled"]);
  });

  it("a completed already recorded for the run (sent, or absorbed by a handback) covers its stall", async () => {
    assert.equal(isCoveredBy(`completed:${RUN}`, `stalled:${RUN}`), true);
    assert.equal(isCoveredBy(`stalled:${RUN}`, `completed:${RUN}`), false, "the task ending after a stall still sends completed");
    assert.equal(isCoveredBy("completed:other", `stalled:${RUN}`), false);
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: { a: { bot: "CoreBot", key: `completed:${RUN}`, outcome: "handed-back" } } };
    const { core, posts, clock } = setup({ state });
    clock.now = Date.parse(T_DONE) + 60 * MIN;
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
  });

  it("a stall that stops holding while its result is built is not sent, and not recorded", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts, logs, state, clock } = setup({ fetchResultProjection: () => gate.then(() => projection()) });
    clock.now = Date.parse(T_DONE) + 30 * MIN;
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell()] });
    const sent = core.evaluate();
    await flush();
    const r2 = "run:thread:a:ordinal:4";
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "running", latestRunId: r2, activeRunId: r2, latestRunCompletedAt: null, pendingBackgroundTasks: [] }) }]);
    release();
    await sent;
    await flush();
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "skip-stalled-moved-on"));
    assert.equal(state.threads.a, undefined);
  });

  it("a hold without timestamps keeps its elapsed wait across a restart", async () => {
    const r8 = "run:thread:a:ordinal:4";
    const bare = shell({ status: "queued", latestRunId: r8, activeRunId: null, latestRunCompletedAt: null });
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const first = setup({ state });
    first.core.applyHttpSnapshot({ threads: [bare] });
    await first.core.evaluate();
    assert.equal(state.holdSeen.a.runId, r8);
    const second = setup({ state: JSON.parse(JSON.stringify(state)) });
    second.clock.now = first.clock.now + 25 * MIN;
    second.core.applyHttpSnapshot({ threads: [bare] });
    await second.core.evaluate();
    await flush();
    assert.deepEqual(second.posts.map((p) => p.status), ["stalled"]);
  });
});

describe("stalled wake: missing and future stamps", () => {
  it("a held thread with no run times counts from when the hold was first seen, not its old creation", () => {
    const done = Date.parse(T_DONE);
    const old = "2026-09-01T00:00:00.000Z";
    const bare = shell({ status: "queued", latestRunCompletedAt: null, latestRunStartedAt: null, latestRunRequestedAt: null, createdAt: old });
    assert.equal(deriveNotifyState(bare, done + 10 * MIN, { heldSinceMs: done }), null);
    const s = deriveNotifyState(bare, done + 20 * MIN, { heldSinceMs: done });
    assert.equal(s?.status, "stalled");
    assert.equal(s.idleSince, T_DONE);
    // No first-seen time either: creation is all there is.
    assert.equal(deriveNotifyState(bare, done, {})?.status, "stalled");
  });

  it("a timestamp in the future is ignored, so the stall can still fire", () => {
    const done = Date.parse(T_DONE);
    const future = new Date(done + 365 * 24 * 60 * MIN).toISOString();
    const t = shell({ latestRunCompletedAt: future });
    assert.equal(deriveNotifyState(t, done + 5 * MIN, { heldSinceMs: done }), null);
    assert.equal(deriveNotifyState(t, done + 20 * MIN, { heldSinceMs: done })?.status, "stalled");
    assert.equal(deriveNotifyState(t, done + 5 * MIN, { heldSinceMs: done + 6 * MIN })?.status, "stalled", "no usable time at all: fail open");
    assert.equal(deriveNotifyState(t, done, {})?.status, "stalled", "nothing usable: fail open");
  });

  it("watcher: an old-created queued follow-up without run times still sends stalled (not recorded as baseline)", async () => {
    const bare = shell({ status: "queued", latestRunCompletedAt: null, latestRunStartedAt: null, latestRunRequestedAt: null, createdAt: "2026-09-01T00:00:00.000Z" });
    const { core, posts, tick, state } = setup();
    core.applyHttpSnapshot({ threads: [bare] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    await tick(20 * MIN + 1000);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.notEqual(state.threads.a?.outcome, "baseline");
  });

  it("watcher: a completion stamped far in the future arms a sane timer and still stalls", async () => {
    const future = new Date(Date.parse(T_DONE) + 365 * 24 * 60 * MIN).toISOString();
    const { core, posts, timers, clock, tick } = setup();
    core.applyHttpSnapshot({ threads: [shell({ latestRunCompletedAt: future })] });
    await core.evaluate();
    await flush();
    assert.equal(timers.length, 1);
    assert.ok(timers[0].due - clock.now <= 2 ** 31 - 1, "within setTimeout's range");
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });
});

describe("Codex review round 3: future stamps never fall back to an older one", () => {
  it("a completion a second ahead counts from the first-seen time, not the run's old start", async () => {
    const now = Date.parse(T_DONE);
    const skewed = shell({ latestRunStartedAt: at(-2 * 60 * MIN), latestRunCompletedAt: new Date(now + 1000).toISOString() });
    // From the run's start the stall would already be due (and, before the watcher's first start, recorded as baseline).
    assert.equal(deriveNotifyState(skewed, now, { heldSinceMs: now }), null);
    assert.equal(deriveNotifyState(skewed, now + 21 * MIN, { heldSinceMs: now })?.status, "stalled");
    assert.equal(deriveNotifyState(skewed, now, {})?.status, "stalled", "no first-seen time: fail open");

    const { core, posts, tick, state } = setup({ state: { createdAt: at(-2 * MIN), threads: {} } });
    core.applyHttpSnapshot({ threads: [{ ...skewed, latestRunCompletedAt: new Date(Date.parse(T_DONE) + MIN + 1000).toISOString() }] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a, undefined, "nothing recorded as baseline");
    await tick(22 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });

  it("a saved first-seen time in the future is replaced, so a queued thread with an old creation still stalls", async () => {
    const bare = shell({ status: "queued", latestRunCompletedAt: null, latestRunStartedAt: null, latestRunRequestedAt: null, createdAt: "2026-09-01T00:00:00.000Z" });
    const state = { createdAt: at(-2 * MIN), threads: {}, holdSeen: { a: { runId: RUN, at: Date.parse(T_DONE) + 3 * 60 * MIN } } };
    const { core, posts, tick } = setup({ state });
    core.applyHttpSnapshot({ threads: [bare] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    assert.ok(state.holdSeen.a.at <= Date.parse(T_DONE) + MIN, "reset to now");
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });
});

describe("Codex review round 4: no silent wait behind baseline or the idle reminder", () => {
  const bareStamps = { latestRunCompletedAt: null, latestRunStartedAt: null, latestRunRequestedAt: null, createdAt: "2026-09-01T00:00:00.000Z" };

  it("a completed hold with no run time and an old creation stalls instead of deriving idle-unsettled", () => {
    const done = Date.parse(T_DONE);
    const t = shell(bareStamps);
    assert.equal(deriveNotifyState(t, done, { heldSinceMs: done }), null);
    assert.equal(deriveNotifyState(t, done + 20 * MIN, { heldSinceMs: done })?.status, "stalled");
    // With run times the idle reminder is unchanged.
    assert.equal(deriveNotifyState(shell({ createdAt: bareStamps.createdAt }), done + 25 * 60 * MIN, { heldSinceMs: done })?.status, "idle-unsettled");
  });

  it("watcher: that thread's stall is sent, not baselined", async () => {
    const { core, posts, tick, state } = setup({ state: { createdAt: at(-2 * MIN), threads: {} } });
    core.applyHttpSnapshot({ threads: [shell(bareStamps)] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.notEqual(state.threads.a?.outcome, "baseline");
  });

  it("watcher: the clock set back before the saved start time does not baseline a new stall", async () => {
    const state = { createdAt: at(3 * 60 * MIN), threads: {}, holdSeen: { a: { runId: RUN, at: Date.parse(T_DONE) + 3 * 60 * MIN } } };
    const bare = shell({ status: "queued", ...bareStamps });
    const { core, posts, tick } = setup({ state });
    core.applyHttpSnapshot({ threads: [bare] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.notEqual(state.threads.a?.outcome, "baseline");
  });
});
