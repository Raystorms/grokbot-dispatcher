// Over 400 lines: limit auto-resume end to end (arming, opt-outs, hidden-run limit stops, the last check before sending) through one watcher-core harness.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createWatcherCore, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { readNotifyState } from "../lib/state/notify-state-store.js";
import { setLimitAutoResume } from "../lib/backend/t3/limits.js";
import { readAutoResumeOptOuts, setAutoResumeOptOut } from "../lib/state/auto-resume-store.js";

const T0 = "2026-10-27T00:00:00.000Z";
const AFTER = "2026-10-27T08:00:00.000Z";
const RESET = "2026-10-27T13:00:00.000Z";
const RESET2 = "2026-10-27T18:00:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

function shell(overrides = {}) {
  return { id: "a", projectId: "p", title: "T a", status: "completed", latestRunId: "run_1", activeRunId: null, latestRunCompletedAt: AFTER, pendingRuntimeRequest: null, ...overrides };
}
const limited = (extra = {}) =>
  shell({ status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: RESET, lastError: "You've hit your session limit · resets 1pm", ...extra });

/**
 * Core with an arming backend. `env.optOuts` is what auto-resume.json holds; `env.armFails` makes that
 * many arms fail; `env.armGate` holds an arm until resolved. `arms` lists every call.
 */
function setup({ dryRun = false, takeovers = {}, armLimitResume, state: given, usageForWake, persist = () => {} } = {}) {
  const clock = { now: Date.parse(AFTER) + 60_000 };
  const posts = [];
  const logs = [];
  const timers = [];
  const arms = [];
  const env = { optOuts: {}, armFails: 0, disarmFails: 0, armGate: null, projGate: null, refuse: null, runs: [], projection: {} };
  const state = given ?? { createdAt: T0, threads: {} };
  const core = createWatcherCore({
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: { wakePolicy: "all" },
    state,
    baseline: false,
    persist: () => persist(state),
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: dryRun ? {} : { CoreBot: ENTRY } }),
    post: async (_entry, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    dryRun,
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchProjection: async () => {
      if (env.projGate) await env.projGate;
      return { runs: env.runs, messages: [], ...env.projection };
    },
    readSent: () => ({ messages: new Map(), requests: new Map(), waiting: new Set(), seen: new Map() }),
    lastReadAt: () => null,
    readTakeovers: () => ({ threads: takeovers }),
    updateTakeover: () => null,
    armLimitResume:
      armLimitResume ??
      (async (threadId, opts = {}) => {
        arms.push({ threadId, off: Boolean(opts.off) });
        env.lastOpts = opts;
        // The last check before the change goes out: by default before the (gated) answer, i.e. already sent;
        // with `checkLate`, once the gate opens (still being prepared while it was closed).
        const cancelled = () => opts.stillWanted && !opts.stillWanted() && Object.assign(new Error("cancelled"), { code: "cancelled" });
        if (!env.checkLate && cancelled()) throw cancelled();
        if (env.armGate) await env.armGate;
        if (env.checkLate && cancelled()) throw cancelled();
        if (opts.off && env.disarmFails > 0) {
          env.disarmFails--;
          throw new Error("ws down");
        }
        if (env.refuse) throw Object.assign(new Error(env.refuse), { code: env.refuse });
        if (env.armFails > 0) {
          env.armFails--;
          throw new Error("ws down");
        }
        return { runId: env.armRun ?? "run_1", resetAt: env.armReset ?? RESET, autoResume: !opts.off };
      }),
    readAutoResumeOptOuts: () => env.optOuts,
    ...(usageForWake ? { usageForWake } : {}),
  });
  const tick = async (ms = 0) => {
    clock.now += ms;
    for (const t of timers.splice(0).filter((x) => x.due <= clock.now)) t.fn();
    await flush();
  };
  return { core, posts, logs, state, env, clock, tick, arms };
}

describe("limit auto-resume, on by default", () => {
  const armedFor = (runId = "run_1", resetAt = RESET) => ({ limitRecovery: { runId, resetAt, autoResume: true } });
  const offFor = (runId = "run_1", resetAt = RESET) => ({ limitRecovery: { runId, resetAt, autoResume: false } });
  /** A limit stop whose arm is held at the gate: `open()` lets it land. */
  async function armHeld(t) {
    let open;
    t.env.armGate = new Promise((r) => (open = r));
    t.core.applyHttpSnapshot({ threads: [limited()] });
    await t.core.evaluate();
    await flush();
    return () => {
      t.env.armGate = null;
      open();
    };
  }

  it("arms the resume before the limit wake, which says it resumes and when", async () => {
    const { core, posts, arms, state } = setup();
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms, [{ threadId: "a", off: false }]);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].status, "limit");
    assert.equal(posts[0].autoResume, true);
    assert.equal(posts[0].resetAt, RESET);
    assert.equal(posts[0].resumeAt, RESET);
    assert.equal(state.threads.a.key, "failed:run_1");
    assert.equal(state.limitArms.a.ack, "arm");
    // Once per run: T3's shell catching up (or not) arms nothing again.
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    await flush();
    assert.equal(arms.length, 1);
    assert.equal(posts.length, 1);
  });

  it("an arm is in the state file before it goes out, so a restart knows it may have landed", async () => {
    const writes = [];
    let seenBySend;
    const { core, posts } = setup({
      persist: (state) => writes.push(structuredClone(state)),
      armLimitResume: async () => {
        seenBySend = writes.at(-1)?.limitArms?.a;
        return { runId: "run_1", resetAt: RESET, autoResume: true };
      },
    });
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(seenBySend?.sentArm, true);
    assert.equal(seenBySend.runId, "run_1");
    assert.equal(posts.length, 1);
  });

  it("arms a later limit stop again (a new run)", async () => {
    const { core, posts, arms, env } = setup();
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    // T3 resumed it at the reset; the next turn hits the limit again.
    core.applyHttpSnapshot({ threads: [shell({ status: "running", latestRunId: "run_2", activeRunId: "run_2", latestRunCompletedAt: null })] });
    await core.evaluate();
    env.armRun = "run_2";
    env.armReset = RESET2;
    core.applyHttpSnapshot({ threads: [limited({ latestRunId: "run_2", usageLimitResetAt: RESET2 })] });
    await core.evaluate();
    await flush();
    assert.equal(arms.length, 2);
    assert.deepEqual(posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", true, RESET], ["limit", true, RESET2]]);
  });

  it("an opted-out thread is never armed, its first limit stop or any later one", async () => {
    const { core, posts, arms, env } = setup();
    env.optOuts = { a: { off: true, bot: "CoreBot", at: T0 } };
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    core.applyHttpSnapshot({ threads: [shell({ status: "running", latestRunId: "run_2", activeRunId: "run_2", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyHttpSnapshot({ threads: [limited({ latestRunId: "run_2", usageLimitResetAt: RESET2 })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms, []);
    assert.deepEqual(posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", false, null], ["limit", false, null]]);
  });

  it("an opt-out that lands while the arm is on its way undoes it before the wake", async () => {
    const t = setup();
    const open = await armHeld(t);
    assert.equal(t.posts.length, 0, "the wake waits for the arm");
    t.env.optOuts = { a: { off: true } };
    open();
    await flush();
    assert.deepEqual(t.arms.map((a) => a.off), [false, true]);
    assert.equal(t.state.limitArms.a.ack, "disarm");
    assert.deepEqual(t.posts.map((p) => [p.status, p.autoResume]), [["limit", false]]);
  });

  it("arms only the run it planned for, and never over a recovery set meanwhile", async () => {
    const { core, posts, arms, env, state } = setup();
    env.refuse = "already-set";
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(env.lastOpts.runId, "run_1");
    assert.equal(env.lastOpts.onlyIfUnset, true);
    assert.equal(env.lastOpts.stillWanted(), true);
    assert.equal(arms.length, 1, "a refusal is not retried");
    assert.equal(state.limitArms.a.refused, "already-set");
    assert.equal(posts[0].autoResume, false);
    // The backend side of it: the user's choice in T3 is not overwritten, and another latest run is refused.
    const dispatch = async () => assert.fail("nothing is sent");
    await assert.rejects(setLimitAutoResume("tok", limited(offFor()), { runId: "run_1", onlyIfUnset: true }, { dispatch }), (e) => e.code === "already-set");
    await assert.rejects(setLimitAutoResume("tok", limited({ latestRunId: "run_2" }), { runId: "run_1" }, { dispatch }), (e) => e.code === "moved-on");
  });

  it("retries undoing an arm that landed after the opt-out, holding the wake until it is undone", async () => {
    const t = setup();
    const open = await armHeld(t);
    t.env.optOuts = { a: { off: true } };
    t.env.disarmFails = 1;
    open();
    await flush();
    assert.equal(t.posts.length, 0, "held while the disarm is retried");
    await t.tick(5_000);
    assert.deepEqual(t.arms.map((a) => a.off), [false, true, true]);
    assert.equal(t.state.limitArms.a.ack, "disarm");
    assert.deepEqual(t.posts.map((p) => [p.status, p.autoResume]), [["limit", false]]);
  });

  it("a disarm that keeps failing is given up, and the wake says T3 still resumes it", async () => {
    const t = setup();
    const open = await armHeld(t);
    t.env.optOuts = { a: { off: true } };
    t.env.disarmFails = 9;
    open();
    await flush();
    await t.tick(5_000);
    await t.tick(5_000);
    await t.tick(5_000);
    assert.equal(t.arms.filter((a) => a.off).length, 3);
    assert.deepEqual(t.posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", true, RESET]]);
  });

  it("an opt-out before the arm goes out cancels it: nothing sent, nothing to undo", async () => {
    const t = setup();
    t.env.checkLate = true;
    const open = await armHeld(t);
    t.env.optOuts = { a: { off: true } };
    open();
    await flush();
    await t.tick(5_000);
    assert.equal(t.arms.length, 1);
    assert.equal(t.state.limitArms.a.ack, undefined);
    assert.deepEqual(t.posts.map((p) => [p.status, p.autoResume]), [["limit", false]]);
  });

  it("an arm given up on that lands after the opt-out is undone once T3 shows it", async () => {
    const { core, posts, arms, env, state, tick } = setup();
    env.armFails = 3;
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    await tick(5_000);
    await tick(5_000);
    assert.equal(arms.length, 3);
    assert.deepEqual(posts.map((p) => [p.status, p.autoResume]), [["limit", false]]);
    env.optOuts = { a: { off: true } };
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms.at(-1), { threadId: "a", off: true });
    assert.equal(state.limitArms.a.ack, "disarm");
  });

  it("an arm that lands late, after the user turned the resume off and opted out, is undone (review round 4)", async () => {
    const { core, arms, env, state, tick } = setup();
    env.armFails = 1;
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    // `auto-resume --off`: opted out, and T3 shows the resume off for the run.
    env.optOuts = { a: { off: true } };
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await tick(5_000);
    assert.equal(arms.length, 1, "nothing more to do while it shows off");
    // The first attempt lands after all.
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms.at(-1), { threadId: "a", off: true });
    assert.equal(state.limitArms.a.ack, "disarm");
  });

  it("a second late arm after a disarm is undone too (review round 4)", async () => {
    const { core, arms, env, state, tick } = setup();
    env.armFails = 2;
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    await tick(5_000);
    env.optOuts = { a: { off: true } };
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    await flush();
    assert.equal(arms.filter((a) => a.off).length, 1);
    // The shell shows the disarm, then (after the settle window) the other late arm.
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await core.evaluate();
    await tick(61_000);
    assert.equal(arms.filter((a) => a.off).length, 1, "nothing to do while it shows off");
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    await flush();
    assert.equal(arms.filter((a) => a.off).length, 2);
    assert.equal(state.limitArms.a.ack, "disarm");
  });

  it("a disarm that lands after an opt-in arms the thread again", async () => {
    const t = setup();
    const openArm = await armHeld(t);
    t.env.optOuts = { a: { off: true } };
    let openDisarm;
    const disarmGate = new Promise((r) => (openDisarm = r));
    openArm();
    t.env.armGate = disarmGate;
    await flush();
    assert.deepEqual(t.arms.map((a) => a.off), [false, true]);
    // `auto-resume` opts it back in (and arms it) while the disarm is on its way; the disarm then lands.
    t.env.optOuts = {};
    t.env.armGate = null;
    openDisarm();
    await flush();
    assert.deepEqual(t.arms.map((a) => a.off), [false, true, false]);
    assert.equal(t.env.lastOpts.onlyIfUnset, false, "over the watcher's own disarm");
    assert.equal(t.state.limitArms.a.ack, "arm");
  });

  it("after a restart, a disarm sent before it is redone as an arm once T3 shows it landed after an opt-in (review round 4)", async () => {
    // The previous watcher sent a disarm and stopped before it answered; the thread was opted back in since.
    const state = { createdAt: T0, threads: {}, limitArms: { a: { runId: "run_1", resetAt: RESET, sentArm: true, sentDisarm: true, ack: "arm", corrections: 1, at: AFTER } } };
    const { core, arms, env } = setup({ state });
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms, [{ threadId: "a", off: false }]);
    assert.equal(env.lastOpts.onlyIfUnset, false);
    assert.equal(state.limitArms.a.ack, "arm");
  });

  it("leaves a resume the user turned off in T3 alone, and corrects its own changes at most a few times", async () => {
    const { core, arms } = setup();
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms, [], "never armed by the watcher: left as the user set it");
    const state = { createdAt: T0, threads: {}, limitArms: { a: { runId: "run_1", resetAt: RESET, sentArm: true, sentDisarm: true, corrections: 3, at: AFTER } } };
    const t = setup({ state });
    t.core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await t.core.evaluate();
    await flush();
    assert.deepEqual(t.arms, [], "no more corrections for the run");
  });

  it("an arm is not sent once the user has taken the thread over, and is tried again once they hand it back", async () => {
    const takeovers = {};
    const t = setup({ takeovers });
    t.env.checkLate = true;
    const open = await armHeld(t);
    takeovers.a = { state: "taken-over" };
    open();
    await flush();
    assert.equal(t.arms.length, 1);
    assert.equal(t.state.limitArms.a.ack, undefined, "nothing sent, still to do");
    assert.ok(t.posts.every((p) => p.autoResume !== true));
    delete takeovers.a;
    await t.tick(5_000);
    await t.core.evaluate();
    await flush();
    assert.equal(t.state.limitArms.a.ack, "arm");
  });

  it("arms nothing while a user message is still being classified", async () => {
    const state = { createdAt: T0, threads: {}, userSeen: { a: T0 } };
    const { core, arms, env } = setup({ state });
    env.projGate = new Promise(() => {});
    core.applyHttpSnapshot({ threads: [limited({ latestUserMessageAt: AFTER })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms, []);
  });

  it("a re-sent limit wake says whether it resumes as of the re-send", async () => {
    const { core, posts, tick } = setup();
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(posts[0].autoResume, true);
    // The user turned the resume off in T3's app.
    await tick(61_000);
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await tick(RESEND_FIRST_MS);
    await core.evaluate();
    await flush();
    assert.equal(posts.at(-1).resend, 1);
    assert.equal(posts.at(-1).autoResume, false);
    assert.equal(posts.at(-1).resumeAt, null);
  });

  it("a limit wake reports the resume as of right before its POST (after the usage read)", async () => {
    const { core, posts, env, tick } = setup({ usageForWake: async () => (env.usageGate ? env.usageGate : null) });
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(posts[0].autoResume, true);
    let release;
    env.usageGate = new Promise((r) => (release = r));
    await tick(RESEND_FIRST_MS + 1000);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1, "the re-send waits for the usage read");
    // The user turns the resume off while it is read.
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    release(null);
    await flush();
    assert.equal(posts.at(-1).resend, 1);
    assert.equal(posts.at(-1).autoResume, false);
    assert.equal(posts.at(-1).resumeAt, null);
  });

  it("a change in T3 right after the watcher's arm landed is what the wake reports (review round 5)", async () => {
    let release;
    const usageGate = new Promise((r) => (release = r));
    const { core, posts, state } = setup({ usageForWake: () => usageGate });
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(state.limitArms.a.ack, "arm");
    assert.equal(posts.length, 0, "the wake waits on its usage read");
    // Within the settle window, the user turns the resume off in T3's app.
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    release(null);
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", false, null]]);
  });

  it("once T3 showed its change, the watcher's own change no longer stands for now, even if the shell goes back (review round 6)", async () => {
    let release;
    const { core, posts, state, env } = setup({ usageForWake: () => env.usageGate ?? null });
    env.usageGate = new Promise((r) => (release = r));
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(state.limitArms.a.ack, "arm");
    // T3 shows the arm, then the user turns it off; the shell is back to nothing set for the run... and off.
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    env.usageGate = null;
    release(null);
    await flush();
    assert.equal(state.limitArms.a.ackMoved, true);
    assert.deepEqual(posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", false, null]]);
  });

  it("a re-send due while a change to the resume is out is not planned (no loop), and goes out once it is done (review round 6)", async () => {
    let reads = 0;
    const { core, posts, env, tick, logs } = setup({ usageForWake: async () => (reads++, null) });
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    // T3 shows the arm.
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    let open;
    env.optOuts = { a: { off: true } };
    env.armGate = new Promise((r) => (open = r));
    await tick(RESEND_FIRST_MS + 1000);
    const before = reads;
    for (let i = 0; i < 5; i++) await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    // No re-send was even started (each would read usage, skip, and re-plan itself as soon as it ended).
    assert.equal(reads, before);
    env.armGate = null;
    open();
    await flush();
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.resend ?? 0, p.autoResume]), [[0, true], [1, false]]);
    void logs;
  });

  it("shell versions applied between passes still end the watcher's own ack, and it never outlives the settle window (review round 7)", async () => {
    const { core, posts, state, tick } = setup();
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(posts[0].autoResume, true);
    // Two stream updates, never evaluated on their own: T3 shows the arm, then nothing (the user cleared it).
    core.applyStreamValues([{ kind: "thread.updated", sequence: 5, thread: limited(armedFor()) }]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 6, thread: limited() }]);
    assert.equal(state.limitArms.a.ackMoved, true);
    await tick(RESEND_FIRST_MS + 1000);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.resend ?? 0, p.autoResume, p.resumeAt]), [[0, true, RESET], [1, false, null]]);
  });

  it("a change in T3 seen while the arm is still unanswered is what the wake reports (review round 8)", async () => {
    const t = setup();
    const open = await armHeld(t);
    // T3 shows the arm, then the user clears it, both before the arm's answer comes back.
    t.core.applyStreamValues([{ kind: "thread.updated", sequence: 5, thread: limited(armedFor()) }]);
    t.core.applyStreamValues([{ kind: "thread.updated", sequence: 6, thread: limited() }]);
    open();
    await flush();
    assert.equal(t.state.limitArms.a.ack, "arm");
    assert.deepEqual(t.posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", false, null]]);
  });

  it("an arm still out for an earlier run holds nothing of a newer run (review round 8)", async () => {
    const t = setup();
    const open = await armHeld(t);
    // A follow-up starts run 2, which asks a question while run 1's arm is still unanswered.
    t.core.applyHttpSnapshot({
      threads: [shell({ status: "waiting", latestRunId: "run_2", activeRunId: "run_2", latestRunCompletedAt: null, pendingRuntimeRequest: { id: "q_1", kind: "user_input", createdAt: AFTER } })],
    });
    await t.core.evaluate();
    await flush();
    assert.ok(t.posts.some((p) => p.status === "question-pending"), JSON.stringify(t.posts.map((p) => p.status)));
    open();
    await flush();
  });

  it("a correction that fails never brings back the last change's ack: it is retried (review round 9)", async () => {
    const { core, arms, env, tick } = setup();
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    // Opted out: T3 shows the arm, the watcher turns it off, T3 shows it off.
    env.optOuts = { a: { off: true } };
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    await flush();
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await core.evaluate();
    assert.equal(arms.filter((a) => a.off).length, 1);
    // Within the minute, a late arm lands; the disarm for it fails once.
    env.disarmFails = 1;
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    await flush();
    assert.equal(arms.filter((a) => a.off).length, 2);
    await tick(5_000);
    assert.equal(arms.filter((a) => a.off).length, 3, "retried, as T3 shows it armed");
  });

  it("a newer run's limit stop waits for an earlier run's arm still out, then is armed before its wake (review round 9)", async () => {
    const t = setup();
    const open = await armHeld(t);
    t.core.applyHttpSnapshot({ threads: [limited({ latestRunId: "run_2", usageLimitResetAt: RESET2 })] });
    await t.core.evaluate();
    await flush();
    assert.equal(t.posts.length, 0, "run 2's wake waits");
    t.env.armRun = "run_2";
    t.env.armReset = RESET2;
    open();
    await flush();
    assert.equal(t.arms.length, 2);
    assert.deepEqual(t.posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", true, RESET2]]);
  });

  it("a re-send waits for a change to the resume under way (review round 5)", async () => {
    const { core, posts, arms, env, tick } = setup();
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(posts[0].autoResume, true);
    // Opted out right as the re-send is due; the disarm is slow to answer.
    // T3 shows the arm.
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    let open;
    env.optOuts = { a: { off: true } };
    env.armGate = new Promise((r) => (open = r));
    await tick(RESEND_FIRST_MS + 1000);
    await core.evaluate();
    await flush();
    assert.deepEqual(arms.map((a) => a.off), [false, true]);
    assert.equal(posts.length, 1, "no re-send while the disarm is out");
    env.armGate = null;
    open();
    await flush();
    await core.evaluate();
    await flush();
    assert.equal(posts.at(-1).resend, 1);
    assert.equal(posts.at(-1).autoResume, false);
  });

  it("keeps what it sent across a restart", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-autoresume-"));
    const stateFile = path.join(dir, "notify-state.json");
    const a = { runId: "run_1", resetAt: RESET, sentArm: true, fails: 3, at: AFTER };
    writeFileSync(stateFile, JSON.stringify({ createdAt: T0, threads: {}, limitArms: { a, bad: { runId: 1 } } }));
    assert.deepEqual(readNotifyState({ stateFile }).state.limitArms, { a });
  });

  it("arms nothing without a reset time, with a question waiting, after the user stepped in, or with unreadable opt-outs", async () => {
    for (const [what, thread, extra] of [
      ["no reset time", limited({ usageLimitResetAt: null }), {}],
      ["pending request", limited({ pendingRuntimeRequest: { id: "req1" } }), {}],
      ["taken over", limited(), { takeovers: { a: { state: "taken-over" } } }],
    ]) {
      const { core, arms } = setup(extra);
      core.applyHttpSnapshot({ threads: [thread] });
      await core.evaluate();
      await flush();
      assert.deepEqual(arms, [], what);
    }
    const { core, arms, env, posts } = setup();
    env.optOuts = null;
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms, []);
    assert.equal(posts[0].autoResume, false);
  });

  it("retries a failed arm, then gives up and wakes saying it won't resume", async () => {
    const { core, posts, arms, env, tick } = setup();
    env.armFails = 5;
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0, "held while the arm is retried");
    await tick(5_000);
    await tick(5_000);
    assert.equal(arms.length, 3);
    assert.deepEqual(posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", false, null]]);
    await tick(60_000);
    assert.equal(arms.length, 3);
  });

  it("a failed arm that then works wakes with the resume", async () => {
    const { core, posts, arms, env, tick } = setup();
    env.armFails = 1;
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    await tick(5_000);
    assert.equal(arms.length, 2);
    assert.deepEqual(posts.map((p) => [p.status, p.autoResume]), [["limit", true]]);
  });

  it("a dry run arms nothing and records nothing, so a real watcher on the same state still arms it (review round 10)", async () => {
    const { core, arms, logs, state } = setup({ dryRun: true });
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await core.evaluate();
    await flush();
    assert.deepEqual(arms, []);
    assert.equal(logs.filter((l) => l.event === "auto-resume-dry-run").length, 1);
    assert.equal(state.limitArms, undefined);
    const real = setup({ state });
    real.core.applyHttpSnapshot({ threads: [limited()] });
    await real.core.evaluate();
    await flush();
    assert.deepEqual(real.arms, [{ threadId: "a", off: false }]);
  });
});

describe("Finding 20: at most one limit post per run even if T3 flips the recovery flag", () => {
  it("sends exactly one limit wake regardless of how many times T3 toggles the recovery flag", async () => {
    // Finding 20: limitChangeHolds could produce up to 3 `limit` posts if T3 flipped the flag.
    // The single-wake rule in delivery.js (one wake per key per run) caps it at one.
    const { core, posts, arms } = setup();
    const armedFor = (runId = "run_1", resetAt = RESET) => ({ limitRecovery: { runId, resetAt, autoResume: true } });
    const offFor = (runId = "run_1", resetAt = RESET) => ({ limitRecovery: { runId, resetAt, autoResume: false } });
    core.applyHttpSnapshot({ threads: [limited()] });
    await core.evaluate();
    await flush();
    // First: armed. Wake goes out.
    assert.equal(posts.length, 1, "one wake after first evaluation");
    assert.equal(posts[0].status, "limit");
    // T3 flips the flag off then back on: no additional wakes for the same run end.
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await core.evaluate();
    await flush();
    core.applyHttpSnapshot({ threads: [limited(armedFor())] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1, "still exactly one limit wake for this run");
  });

  it("a cancelled correction does not count against the MAX_CORRECTIONS budget", async () => {
    // With corrections already at 2 (one slot left), a cancelled attempt must not fill that slot.
    // Before: corrections was incremented before the send, so a cancelled attempt wasted a slot.
    const armLimitResume = async () => {
      throw Object.assign(new Error("cancelled"), { code: "cancelled" });
    };
    // corrections: 2 means one more disarm is allowed before the budget is exhausted.
    const state = { createdAt: T0, threads: {}, limitArms: { a: { runId: "run_1", resetAt: RESET, sentArm: true, sentDisarm: true, ack: "arm", corrections: 2, at: AFTER } } };
    const { core } = setup({ state, armLimitResume });
    // Shell shows it was disarmed externally: watcher should try to re-arm (a correction).
    const offFor = (runId = "run_1", resetAt = RESET) => ({ limitRecovery: { runId, resetAt, autoResume: false } });
    core.applyHttpSnapshot({ threads: [limited(offFor())] });
    await core.evaluate();
    await flush();
    // The attempt was cancelled: corrections must still be 2, not 3.
    assert.equal(state.limitArms?.a?.corrections ?? 0, 2, "cancelled attempt must not consume a correction slot");
  });
});

describe("auto-resume opt-outs (auto-resume.json)", () => {
  it("are kept per thread until opted back in", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-autoresume-"));
    const deps = { autoResumeFile: path.join(dir, "auto-resume.json") };
    assert.deepEqual(readAutoResumeOptOuts(deps), {});
    setAutoResumeOptOut("a", false, {}, deps); // nothing to remove: no file written
    assert.deepEqual(readAutoResumeOptOuts(deps), {});
    setAutoResumeOptOut("a", true, { bot: "CoreBot" }, deps);
    setAutoResumeOptOut("b", true, {}, deps);
    assert.equal(readAutoResumeOptOuts(deps).a.off, true);
    assert.equal(readAutoResumeOptOuts(deps).a.bot, "CoreBot");
    setAutoResumeOptOut("a", false, {}, deps);
    assert.deepEqual(Object.keys(readAutoResumeOptOuts(deps)), ["b"]);
  });

  it("an unreadable file reads as unknown (null), and is not overwritten", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-autoresume-"));
    const deps = { autoResumeFile: path.join(dir, "auto-resume.json") };
    writeFileSync(deps.autoResumeFile, "{ not json");
    assert.equal(readAutoResumeOptOuts(deps), null);
    assert.throws(() => setAutoResumeOptOut("a", true, {}, deps), /not valid JSON/);
  });
});

describe("a limit stop found by the hidden-run lookup", () => {
  const failure = { class: "usage_limit", code: "x", message: "limit", resetAt: RESET };

  it("wakes as `limit` with its reset time, keyed like the failure", async () => {
    const { core, posts, env, state, arms } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    // A queued follow-up became the latest run before r7's limit stop was seen.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunCompletedAt: null }) }]);
    await core.evaluate();
    env.runs = [
      { id: "r7", status: "failed", completedAt: "2026-10-27T08:00:10.000Z" },
      { id: "r8", status: "queued" },
    ];
    env.projection = { turnItems: [{ type: "error", runId: "r7", failure }] };
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "queued", latestRunId: "r8", activeRunId: null, latestRunCompletedAt: null }) }]);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].status, "limit");
    assert.equal(posts[0].reason, "limit");
    assert.equal(posts[0].resetAt, RESET);
    assert.equal(posts[0].autoResume, false);
    assert.equal(posts[0].resumeAt, null);
    assert.equal(state.threads.a.key, "failed:r7");
    assert.equal(state.threads.a.status, "limit");
    // Not the latest run: nothing for T3 to arm.
    assert.deepEqual(arms, []);
  });

  it("says it resumes when T3's recovery is armed for that run", async () => {
    const { core, posts, env } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    env.runs = [{ id: "r7", status: "failed", completedAt: "2026-10-27T08:00:10.000Z" }];
    env.projection = { thread: { limitRecovery: { runId: "r7", resetAt: RESET, autoResume: true } }, turnItems: [{ type: "error", runId: "r7", failure }] };
    // The run after it only queued: the thread hasn't resumed yet (one that started would fold this stop into its own wake).
    core.applyHttpSnapshot({ snapshotSequence: 9, threads: [shell({ status: "queued", latestRunId: "r8", activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: null })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.autoResume, p.resumeAt]), [["limit", true, RESET]]);
  });

  it("a hidden run's other failure still wakes as `failed`", async () => {
    const { core, posts, env } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [shell({ status: "running", latestRunId: "r7", activeRunId: "r7", latestRunCompletedAt: null })] });
    await core.evaluate();
    env.runs = [{ id: "r7", status: "failed", completedAt: "2026-10-27T08:00:10.000Z" }];
    env.projection = { turnItems: [{ type: "error", runId: "r7", failure: { class: "provider_error", message: "boom" } }] };
    core.applyHttpSnapshot({ snapshotSequence: 9, threads: [shell({ status: "running", latestRunId: "r8", activeRunId: "r8", latestRunCompletedAt: null })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["failed"]);
    assert.equal("resetAt" in posts[0], false);
  });
});

describe("setLimitAutoResume: checked again right before it goes out", () => {
  /** orchestrationRpc over a fake socket: what reached T3, and what `recheck` returns meanwhile. */
  function fakeT3Socket() {
    const sent = [];
    class FakeWs {
      constructor() {
        setTimeout(() => this.onopen?.(), 0);
      }
      send(raw) {
        const msg = JSON.parse(raw);
        sent.push(msg.payload);
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: msg.id, exit: { _tag: "Success", value: { sequence: 3 } } }) }), 0);
      }
      close() {}
    }
    const deps = { WebSocket: FakeWs, serverRuntime: { baseUrl: "http://127.0.0.1:1" }, fetch: async () => ({ ok: true, json: async () => ({ ticket: "t" }) }) };
    return { sent, deps };
  }

  it("sends nothing when the user set a recovery for the run while the socket opened", async () => {
    const { sent, deps } = fakeT3Socket();
    const now = limited({ limitRecovery: { runId: "run_1", resetAt: RESET, autoResume: false } });
    await assert.rejects(setLimitAutoResume("tok", limited(), { runId: "run_1", onlyIfUnset: true }, { ...deps, recheck: async () => now }), (e) => e.code === "already-set");
    assert.deepEqual(sent, []);
  });

  it("sends nothing once it is no longer wanted, or when the thread moved on", async () => {
    const { sent, deps } = fakeT3Socket();
    let wanted = true;
    const p = setLimitAutoResume("tok", limited(), { runId: "run_1", onlyIfUnset: true, stillWanted: () => wanted }, { ...deps, recheck: async () => limited() });
    wanted = false;
    await assert.rejects(p, (e) => e.code === "cancelled");
    await assert.rejects(
      setLimitAutoResume("tok", limited(), { runId: "run_1" }, { ...deps, recheck: async () => limited({ latestRunId: "run_2" }) }),
      (e) => e.code === "moved-on",
    );
    assert.deepEqual(sent, []);
  });

  it("sends the arm when it still holds", async () => {
    const { sent, deps } = fakeT3Socket();
    const out = await setLimitAutoResume("tok", limited(), { runId: "run_1", onlyIfUnset: true, stillWanted: () => true }, { ...deps, recheck: async () => limited() });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].limitRecovery, { runId: "run_1", resetAt: RESET, autoResume: true });
    assert.equal(out.sequence, 3);
  });
});
