// Cheaper wakes: a thread that waits on purpose (a timed sleep, a low-usage pause, an account reset) gets no stall wake
// while it waits, and a real hang past the expected resume still wakes; a turn that ends with a delegated task out gets
// no completed wake until the task ends, while its final wake still goes out; and a wake carries the thread's state and
// the turns folded into it, so the bot needn't read.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { withHints } from "../lib/wake/hints.js";
import { exhaustedResetMs, threadWaitUntilMs, WAIT_MAX_MS, workWaitUntilMs } from "../lib/watcher/core/waits.js";
import { coreHarness, flush, shellThread } from "./helpers/core-harness.js";

const T0 = "2026-10-21T07:00:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
const MIN = 60_000;
const END_MS = Date.parse("2026-10-21T08:00:00.000Z");
const at = (ms) => new Date(END_MS + ms).toISOString();

const shell = shellThread({ id: "a", projectId: "p", title: "T a", latestRunId: "r1", latestRunStartedAt: at(-MIN), latestRunCompletedAt: at(0) });
const running = (runId) => shell({ status: "running", latestRunId: runId, activeRunId: runId, latestRunStartedAt: at(-MIN), latestRunCompletedAt: null });

const projection = (runId = "r1", text = "Waiting for the reset.") => ({
  runs: [],
  messages: [],
  visibleTurnItems: [{ position: 1, item: { id: `m-${runId}`, type: "assistant_message", runId, text, completedAt: at(0) } }],
});

function setup({ state, usage, extra = {} } = {}) {
  const env = { projection: projection(), usage };
  const h = coreHarness({
    now: END_MS,
    state,
    createdAt: T0,
    bots: { CoreBot: ENTRY },
    wakePolicy: "all",
    extra: {
      pendingWork,
      baseline: false,
      fetchResultProjection: async () => env.projection,
      ...(usage ? { usageForWake: async () => env.usage } : {}),
      ...extra,
    },
  });
  const show = async (thread) => {
    h.stream(thread);
    await h.core.evaluate();
    await h.flush();
  };
  /** Move the clock on, running the timers that fall due on the way, then a pass. */
  const tick = (ms) => h.advance(ms, { evaluate: true });
  const start = (thread) => h.snapshot([thread]);
  return { ...h, env, tick, show, start };
}

describe("deliberate waits: when a wait's description says it ends (waits.js workWaitUntilMs)", () => {
  const base = END_MS;
  it("reads shell sleeps, PowerShell and Windows waits, counted from the turn's end", () => {
    assert.equal(workWaitUntilMs("sleep 1800", base), base + 30 * MIN);
    assert.equal(workWaitUntilMs("sleep 30m && echo go", base), base + 30 * MIN);
    assert.equal(workWaitUntilMs("sleep 600 && sleep 600", base), base + 20 * MIN);
    assert.equal(workWaitUntilMs("Start-Sleep -Seconds 900", base), base + 15 * MIN);
    assert.equal(workWaitUntilMs("Start-Sleep -Minutes 5", base), base + 5 * MIN);
    assert.equal(workWaitUntilMs("timeout /t 120", base), base + 2 * MIN);
    assert.equal(workWaitUntilMs("Wait 20 minutes for the usage reset", base), base + 20 * MIN);
    // Unit words after a sleep, and prose next to a shell sleep, each counted once.
    assert.equal(workWaitUntilMs("Sleep 30 minutes before retrying", base), base + 30 * MIN);
    assert.equal(workWaitUntilMs("sleep 2 hours", base), base + 120 * MIN);
    // Prose says how long the wait is, often of the same sleep: the longer counts, not the sum.
    assert.equal(workWaitUntilMs("sleep 5 && wait 30 minutes", base), base + 30 * MIN);
    assert.equal(workWaitUntilMs("sleep 1800 # wait 30 minutes for CI", base), base + 30 * MIN);
  });

  it("reads the time it waits for: a clock time (next one after the turn's end), an ISO time, a Unix time", () => {
    const local = new Date(base);
    local.setHours(local.getHours() + 1, 10, 0, 0);
    const hhmm = `${String(local.getHours()).padStart(2, "0")}:10`;
    assert.equal(workWaitUntilMs(`Sleep until ${hhmm} (usage reset)`, base), local.getTime());
    assert.equal(workWaitUntilMs("Wait until 2026-10-21T09:10:00Z reset", base), Date.parse("2026-10-21T09:10:00Z"));
    const epoch = Math.round((base + 70 * MIN) / 1000);
    assert.equal(workWaitUntilMs(`while [ $(date +%s) -lt ${epoch} ]; do sleep 60; done`, base), epoch * 1000);
  });

  it("names no wait: work that isn't a wait, a time far away, or nothing usable", () => {
    // A time stamp is no wait ("started at 14:02"), nor a clock time whose next occurrence is most of a day away.
    const earlier = new Date(base - 28 * MIN);
    const stamp = `${String(earlier.getHours()).padStart(2, "0")}:${String(earlier.getMinutes()).padStart(2, "0")}`;
    for (const d of ["Run full test suite", "Codex review", "npm test -- --timeout 3000", "", null, "Fetch logs since 2026-10-20T08:00:00Z", `Waiting on CI run started at ${stamp}`, `Wait until ${stamp}`]) {
      assert.ok(Number.isNaN(workWaitUntilMs(d, base)), String(d));
    }
    // A time days away is no wait this turn is in; a duration that long counts as the cap.
    assert.ok(Number.isNaN(workWaitUntilMs("Wait until 2026-11-30T09:10:00Z", base)));
    assert.equal(workWaitUntilMs("sleep 999999", base), base + WAIT_MAX_MS);
  });

  it("a thread's wait: its pending work, a pause's resume, a limit stop's reset, an account reset; the latest counts", () => {
    const live = shell();
    assert.ok(Number.isNaN(threadWaitUntilMs(live, { pending: [{ id: "t", kind: "command", awaited: true, description: "Run tests" }] })));
    assert.equal(threadWaitUntilMs(live, { pending: [{ id: "t", kind: "command", awaited: true, description: "sleep 600" }] }), END_MS + 10 * MIN);
    assert.equal(threadWaitUntilMs(live, { pause: { resumeAt: at(45 * MIN) } }), END_MS + 45 * MIN);
    // The backend's own times count as they are: a weekly window may reset days later (only descriptions are capped).
    assert.equal(threadWaitUntilMs(live, { pause: { resumeAt: at(3 * 24 * 60 * MIN) } }), END_MS + 3 * 24 * 60 * MIN);
    assert.equal(threadWaitUntilMs(live, { accountResetMs: END_MS + 3 * 24 * 60 * MIN }), END_MS + 3 * 24 * 60 * MIN);
    const limited = shell({ status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: at(90 * MIN) });
    assert.equal(threadWaitUntilMs(limited, {}), END_MS + 90 * MIN);
    assert.equal(threadWaitUntilMs(live, { pending: [{ id: "t", kind: "command", awaited: true, description: "sleep 600" }], accountResetMs: END_MS + 60 * MIN }), END_MS + 60 * MIN);
  });

  it("an account's reset: its own instance's windows at 0%, the latest reset ahead", () => {
    const usage = (windows) => ({ at: at(0), self: { instanceId: "i1", provider: "claude" }, claude: { i1: { windows } } });
    assert.equal(exhaustedResetMs(usage([{ percentLeft: 0, resetsAt: at(30 * MIN) }, { percentLeft: 40, resetsAt: at(90 * MIN) }]), END_MS), END_MS + 30 * MIN);
    assert.ok(Number.isNaN(exhaustedResetMs(usage([{ percentLeft: 5, resetsAt: at(30 * MIN) }]), END_MS)));
    assert.ok(Number.isNaN(exhaustedResetMs(usage([{ percentLeft: 0, resetsAt: at(-1 * MIN) }]), END_MS)));
    assert.ok(Number.isNaN(exhaustedResetMs({ error: "timeout" }, END_MS)));
  });
});

describe("watcher: no stall while a thread waits on purpose", () => {
  // The report: a turn ended at 18:56 with a background sleep until past its account's 19:10 reset; the stall went out
  // at 19:16, the turn's end plus the 20-minute window, while the sleep still ran.
  const SLEEP = { taskId: "bg_sleep", kind: "command", description: "sleep 1800 # wait for the usage reset" };

  it("a background sleep: no stall before it ends; a thread still quiet a stall window after it does wakes as stalled", async () => {
    const { posts, logs, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SLEEP] }));
    await tick(21 * MIN);
    assert.equal(posts.length, 0, "no stall at the turn's end plus the stall window: the sleep runs to +30 min");
    await tick(28 * MIN); // +49 min: the sleep ended at +30, the window from there ends at +50
    assert.equal(posts.length, 0);
    await tick(2 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"], "a real hang past the expected resume still wakes");
    assert.equal(posts[0].at, at(50 * MIN), "its window counted from when the thread was expected to resume");
    assert.equal(posts[0].idleSince, at(0), "idle since the turn ended, not since the sleep did");
    assert.equal(posts[0].idleSec, 50 * 60);
    assert.ok(logs.some((l) => l.event === "hold-pending-work"));
  });

  it("a background sleep that ends and resumes the thread: one completed wake, never a stall", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SLEEP] }));
    await tick(29 * MIN);
    await show(running("r2"));
    await show(shell({ latestRunId: "r2", latestRunStartedAt: at(30 * MIN), latestRunCompletedAt: at(31 * MIN) }));
    await tick(25 * MIN); // past where a stall would have been due, short of the first re-send of an unread wake
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(posts[0].result?.runId, "r2");
    assert.deepEqual(posts[0].foldedEnds?.map((e) => e.runId), ["r1"], "the turn that slept is listed in it");
  });

  it("work that is no timed wait still stalls after the window, as before", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [{ taskId: "bg", kind: "command", description: "Run full test suite", awaited: true }] }));
    await tick(21 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });

  it("a low-usage pause with a resume time: no stall before it resumes plus the window", async () => {
    const state = { createdAt: T0, threads: {}, pauses: { a: { bot: "CoreBot", phase: "paused", resumeAt: at(60 * MIN) } } };
    const { posts, start, show, tick } = setup({ state });
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [{ taskId: "bg", kind: "command", description: "Run full test suite", awaited: true }] }));
    await tick(70 * MIN);
    assert.equal(posts.length, 0, "the pause says the thread resumes at +60 min");
    await tick(11 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });

  it("an account with nothing left: the stall waits for the reset (log: stall-waits-reset), then goes out if still quiet", async () => {
    const exhausted = { at: at(0), self: { instanceId: "i1", provider: "claude" }, claude: { i1: { windows: [{ percentLeft: 0, resetsAt: at(40 * MIN) }] } } };
    const { posts, logs, env, start, show, tick } = setup({ usage: exhausted });
    await start(running("r1"));
    await show(shell({ providerInstanceId: "i1", pendingBackgroundTasks: [{ taskId: "bg", kind: "command", description: "Run full test suite", awaited: true }] }));
    await tick(21 * MIN);
    assert.equal(posts.length, 0, "due at +20 min, but the account resets at +40 min");
    assert.ok(logs.some((l) => l.event === "stall-waits-reset" && l.resetAt === at(40 * MIN)));
    env.usage = { at: at(41 * MIN), self: { instanceId: "i1", provider: "claude" }, claude: { i1: { windows: [{ percentLeft: 100, resetsAt: at(340 * MIN) }] } } };
    await tick(38 * MIN); // +59 min
    assert.equal(posts.length, 0);
    await tick(2 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.equal(posts[0].at, at(60 * MIN));
    assert.equal(posts[0].idleSince, at(0));
  });
});

describe("watcher: an account reset days away", () => {
  const exhausted = (resetMin) => ({ at: at(0), self: { instanceId: "i1", provider: "codex" }, codex: { i1: { windows: [{ percentLeft: 0, resetsAt: at(resetMin * MIN) }] } } });
  const WORK = { taskId: "bg", kind: "command", description: "Run full test suite", awaited: true };

  it("the stall waits for the real reset, decided once, not on every pass", async () => {
    const DAYS3 = 3 * 24 * 60;
    const { posts, logs, start, show, tick } = setup({ usage: exhausted(DAYS3) });
    await start(running("r1"));
    await show(shell({ providerInstanceId: "i1", pendingBackgroundTasks: [WORK] }));
    for (let i = 0; i < 6; i++) await tick(10 * MIN);
    assert.equal(posts.length, 0);
    const waits = logs.filter((l) => l.event === "stall-waits-reset");
    assert.equal(waits.length, 1, "noted once: the passes after it see the wait");
    assert.equal(waits[0].resetAt, at(DAYS3 * MIN));
  });

  it("a dry run holds the stall for the reset as a real watcher does", async () => {
    const { posts, logs, start, show, tick } = setup({ usage: exhausted(60), extra: { dryRun: true } });
    await start(running("r1"));
    await show(shell({ providerInstanceId: "i1", pendingBackgroundTasks: [WORK] }));
    await tick(21 * MIN);
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "stall-waits-reset"));
    assert.ok(!logs.some((l) => l.event === "notify-dry-run" && l.payload?.status === "stalled"));
  });
});

describe("watcher: a turn that ends while a delegated task runs (regression)", () => {
  const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "Codex review", childThreadId: "thread:delegated-task:x" };

  it("no completed wake while the task runs; its result's turn wakes once, listing the held end", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SUBAGENT] }));
    await tick(15 * MIN);
    assert.equal(posts.length, 0, "the turn isn't over: the task's result starts the next run");
    // The task ends: T3 starts the next run with its result, and that run's end is the wake.
    await show(running("r2"));
    await show(shell({ latestRunId: "r2", latestRunStartedAt: at(16 * MIN), latestRunCompletedAt: at(17 * MIN) }));
    await tick(MIN);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(posts[0].result?.runId, "r2");
    assert.deepEqual(posts[0].foldedEnds?.map((e) => [e.status, e.runId]), [["completed", "r1"]]);
  });

  it("the task ends without starting a run: the held completion goes out once", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SUBAGENT] }));
    await tick(10 * MIN);
    assert.equal(posts.length, 0);
    await show(shell({ pendingBackgroundTasks: [] }));
    await tick(MIN);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("settled with the task still out: the final wake still goes out", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SUBAGENT] }));
    await tick(5 * MIN);
    assert.equal(posts.length, 0);
    await show(shell({ pendingBackgroundTasks: [SUBAGENT], settledAt: at(6 * MIN) }));
    await tick(MIN);
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });
});

describe("watcher: a wake the bot can act on without a read", () => {
  const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "Codex review" };
  const twoTurns = () => ({
    runs: [],
    messages: [],
    visibleTurnItems: [
      { position: 1, item: { id: "m1", type: "assistant_message", runId: "r1", text: "Asked Codex for a review.", completedAt: at(0) } },
      { position: 2, item: { id: "m2", type: "assistant_message", runId: "r2", text: "Review addressed; pushed.", completedAt: at(17 * MIN) } },
    ],
  });

  it("carries the thread's state and the folded turn's own message: readNeeded false; the record keeps neither message", async () => {
    const { posts, state, env, start, show, tick } = setup();
    env.projection = twoTurns();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SUBAGENT] }));
    await tick(15 * MIN);
    await show(running("r2"));
    await show(shell({ latestRunId: "r2", latestRunStartedAt: at(16 * MIN), latestRunCompletedAt: at(17 * MIN) }));
    await tick(MIN);
    assert.equal(posts.length, 1);
    const wake = posts[0];
    assert.equal(wake.result.lastMessage.text, "Review addressed; pushed.");
    assert.deepEqual(wake.foldedEnds, [{ status: "completed", runId: "r1", at: at(0), lastMessage: { text: "Asked Codex for a review.", truncated: false, chars: 25, at: at(0) } }]);
    assert.equal(wake.threadStatus, "completed");
    assert.equal(wake.settled, false);
    assert.equal(wake.pendingWork, false);
    assert.equal(wake.running, false);
    // The hints the connector adds (lib/wake/format.js toWake): every turn's result is in the wake.
    assert.equal(withHints(wake).readNeeded, false);
    // Thread content stays out of the state file, as the result block does.
    const rec = state.threads.a;
    assert.equal(rec.payload.result, undefined);
    assert.ok(rec.payload.foldedEnds.every((e) => e.lastMessage === undefined));
    assert.ok(!JSON.stringify(state).includes("Asked Codex"));
  });

  it("a wake sent while work is still out says so: pendingWork and what it is", async () => {
    const WATCH = { taskId: "pull-request-watch:github.com/acme/app#7", kind: "monitor", description: "Watching pull request #7", awaited: true };
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [WATCH] }));
    await tick(11 * MIN); // past the monitor cap: the completion goes out with the watch still running
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(posts[0].pendingWork, true);
    assert.deepEqual(posts[0].pendingTasks, [{ kind: "monitor", description: "Watching pull request #7" }]);
  });
});
