/**
 * Golden (characterization) tests of the checks a wake passes right before it is sent (lib/watcher/core/delivery.js
 * `deliver`): which skip it logs, what it records and what else it does (a fold, a timer, a settle noted), and which
 * check wins when several would. They pin that behaviour while the checks move around; a change to them is a change to
 * these tables, made on purpose.
 *
 * Each run drives `createDelivery(ctx).deliver(item)` on a stubbed core context where every check that a stub decides
 * is on (it would skip the wake) unless the row turns it off. A row turns off the checks before the one it shows, so the
 * one it shows wins over every later one still on: read top to bottom, a table is the order the checks run in.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createDelivery } from "../lib/watcher/core/delivery.js";
import { GATES } from "../lib/watcher/core/gates/index.js";
import { dryRunLogged } from "../lib/watcher/core/send.js";

const T = "2026-11-20T12:00:00.000Z";
const NOW_MS = Date.parse("2026-11-20T12:05:00.000Z");
const LATER = "2026-11-20T12:01:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };

/** The thread as the watcher sees it: its run_1 ended `completed`, nothing going; settled unless `settled: false`. */
const idle = (o = {}) => ({ id: "th_1", status: "completed", latestRunId: "run_1", latestRunStartedAt: "2026-11-20T11:50:00.000Z", latestRunCompletedAt: T, pendingRuntimeRequest: null, ...o });

const item = (o = {}) => ({ bot: "CoreBot", threadId: "th_1", key: "completed:run_1", ...o, payload: { bot: "CoreBot", threadId: "th_1", status: "completed", at: T, ...o.payload } });

/**
 * Runs one delivery. `off`: the stubbed checks turned off. `live`: the thread now. `rec`: the thread's record before.
 * `during`: run while usage is read (between the first checks and the last ones before the POST).
 * `times`: delivered that many times in a row by the same delivery. `dryRun`: a dry run's delivery. `gates`: the delivery
 * gates walked, when not the real ones. Returns what it did: the log lines, the record left, and the other effects in order.
 */
async function run({ it: wake, live, off = [], rec, policy = {}, during, takeoverOn = true, earlier = "drop", botHas = "waiting", behind = "run_2|completed", times = 1, dryRun = false, gates }) {
  const no = new Set(off);
  const logs = [];
  const effects = [];
  const gen = { n: 0 };
  const state = { threads: rec ? { th_1: rec } : {}, worktreeStalls: {}, jobHolds: {}, pauses: {} };
  const liveById = new Map(live ? [["th_1", live]] : []);
  const ctx = {
    deps: {
      post: async () => {
        effects.push("post");
        return { ok: true, status: 200, attempts: 1 };
      },
      readConfig: () => ({ bots: { CoreBot: ENTRY } }),
      readTracked: () => [{ bot: "CoreBot", threadId: "th_1" }],
      readSent: () => (no.has("bot-has") ? { waiting: new Set(), seen: new Map() } : botHas === "waiting" ? { waiting: new Set(["corebot"]), seen: new Map() } : { waiting: new Set(), seen: new Map([["corebot", new Set([wake.key])]]) }),
      readTakeovers: () => ({ threads: no.has("taken-over") ? {} : { th_1: { state: "paused" } } }),
      isKeptOpen: () => false,
      later: (ms) => effects.push(`later:${ms}`),
      usageForWake: () => {
        during?.({ state, gen, liveById });
        return null;
      },
      fetchResultProjection: async () => null,
    },
    state,
    log: (event, fields) => logs.push({ event, ...fields }),
    liveById,
    inFlight: new Set(),
    queued: new Map(),
    stats: { notified: 0 },
    isoNow: () => "2026-11-20T12:05:00.000Z",
    nowMs: () => NOW_MS,
    stallMs: 600_000,
    persistNow: () => {},
    schedulePersist: () => {},
    takeoverOn,
    dryRun,
    ...(gates ? { gates } : {}),
    limits: { withLimitResume: (_t, _k, p) => p, limitChangeHolds: () => false },
    stepIn: { handbackGenOf: () => gen.n, checking: () => !no.has("checking") },
    notices: { stillCurrent: () => no.has("overdue"), foldFor: () => null },
    botMarks: new Map(no.has("stale") ? [] : [["th_1", { stoppedAt: LATER }]]),
    wakePolicyFor: () => ({ settledFinal: no.has("settled-final") ? "send" : "drop", holdWhileQueued: !no.has("queued"), ...policy }),
    folds: {
      forWake: () => [],
      clear: (_t, list, key) => effects.push(`folds.clear:${key}:${list.length}`),
      add: (_t, e) => effects.push(`folds.add:${e.key}`),
      dropStale: () => {},
    },
    // No folded ends, read or not (lib/watcher/core/reads.js), as `folds.forWake` above.
    reads: { foldsFor: () => [] },
    groups: { keepsSettled: () => false, groupOf: () => null, holds: () => null, carries: () => false, unhold: () => {}, released: () => {} },
    finals: {
      noteSettle: () => {
        effects.push("noteSettle");
        return false;
      },
      unwokenStall: () => (no.has("unwoken") ? { key: wake.key } : null),
      heard: () => !no.has("heard"),
    },
    woken: {
      wasWoken: () => (no.has("duplicate") ? null : { sentAt: LATER, resends: 1 }),
      staleBehind: () => (no.has("stale-behind") ? null : behind),
      noteResends: () => {},
      setRoundsFailed: () => {},
      roundsFailed: () => 0,
      noteWoken: () => effects.push("noteWoken"),
    },
    tasks: { heldSeen: new Map(no.has("pending-work") ? [] : [["th_1", new Set([wake.key])]]) },
    holding: () => (no.has("holding") ? [] : [{ kind: "task" }]),
    runOrdinal: (runId) => Number(String(runId).replace(/\D/g, "")) || 0,
    scheduleAt: (_m, _t, until) => effects.push(`scheduleAt:${new Date(until).toISOString()}`),
    derive: () => (no.has("moved-on") ? { key: wake.key } : { key: "completed:run_2" }),
    pauseHeld: new Set(no.has("pause-pending") ? [] : ["th_1"]),
    jobs: {
      jobHoldActive: () => no.has("jobs-ended"),
      heldForJobs: () => !no.has("jobs-held"),
      earlierRunJobCheck: () => (no.has("earlier-run-jobs") ? "send" : earlier),
      stallWaits: () => Promise.resolve(false),
      withJobs: (i) => i.payload,
    },
    isSnoozed: () => !no.has("snoozed"),
    cap: { defers: () => false, holds: () => false, withCapped: (_i, p) => p, note: () => {}, hold: () => {} },
    waits: { noteAccountReset: () => NaN, recheck: () => {} },
    canSend: () => true,
    pendingOf: () => [],
    afterFlight: () => undefined,
    evaluate: () => effects.push("evaluate"),
  };
  const delivery = createDelivery(ctx);
  for (let n = 0; n < times; n++) {
    await delivery.deliver(wake);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  }
  const r = state.threads.th_1;
  const record = r && r !== rec ? { outcome: r.outcome, ...(r.reason ? { reason: r.reason } : {}), ...(r.covers ? { covers: r.covers } : {}), ...(r.sentAt ? { sentAt: r.sentAt } : {}), ...(r.payload ? { payload: true } : {}) } : null;
  return { logs: logs.map(({ bot: _b, threadId: _t, ...l }) => l), record, effects };
}

/** Every stubbed check, in the order the tables turn them off. */
const BEFORE_SETTLED = ["overdue", "stale"];
const BEFORE_PENDING = [...BEFORE_SETTLED, "settled-final", "duplicate", "stale-behind"];
const BEFORE_PAUSE = [...BEFORE_PENDING, "pending-work", "queued", "moved-on"];
const BEFORE_TAKEOVER = [...BEFORE_PAUSE, "pause-pending", "jobs-ended"];
const BEFORE_JOBS = [...BEFORE_TAKEOVER, "taken-over", "snoozed", "checking", "bot-has"];
const ALL = [...BEFORE_JOBS, "jobs-held", "earlier-run-jobs"];

const overdue = item({ overdue: true });
/** A completed wake through every check, one row a check that stops it (the last row: none does, it is sent). */
const rows = [
  ["an overdue notice no longer current", { it: overdue, live: idle({ settledAt: T }) }, { logs: [{ event: "skip-moved-on", status: "completed", overdue: true }], record: null, effects: [] }],
  [
    "the thread stopped by its bot after it",
    { it: item(), live: idle({ settledAt: T }), off: ["overdue"] },
    { logs: [{ event: "skip-stale-thread", status: "completed", reason: "stopped-after" }], record: { outcome: "dropped-stale", reason: "stopped-after", payload: true }, effects: [] },
  ],
  ["the thread settled", { it: item(), live: idle({ settledAt: T }), off: BEFORE_SETTLED }, { logs: [{ event: "skip-settled", status: "completed" }], record: null, effects: ["noteSettle"] }],
  [
    "sent once already",
    { it: item(), live: idle(), off: BEFORE_SETTLED },
    { logs: [{ event: "duplicate-wake-blocked", status: "completed", key: "completed:run_1" }], record: { outcome: "duplicate", sentAt: LATER, payload: true }, effects: [] },
  ],
  [
    "behind a wake the bot already has",
    { it: item(), live: idle(), off: [...BEFORE_SETTLED, "duplicate"] },
    { logs: [{ event: "skip-stale", status: "completed", key: "completed:run_1", behind: "run_2|completed" }], record: { outcome: "superseded" }, effects: [] },
  ],
  ["held for pending work, still holding", { it: item(), live: idle(), off: BEFORE_PENDING }, { logs: [{ event: "hold-pending-work", status: "completed" }], record: null, effects: [] }],
  [
    "held for pending work, the thread moved on",
    { it: item(), live: idle({ status: "queued", latestRunId: "run_2", latestRunStartedAt: null }), off: BEFORE_PENDING },
    { logs: [{ event: "hold-pending-work", status: "completed", dropped: true }], record: { outcome: "delegated-pending" }, effects: ["folds.add:completed:run_1"] },
  ],
  [
    "a follow-up queued behind it",
    { it: item(), live: idle({ status: "queued", latestRunId: "run_2", latestRunStartedAt: null }), off: [...BEFORE_PENDING, "pending-work"] },
    { logs: [{ event: "hold-queued", status: "completed", until: "2026-11-20T12:10:00.000Z" }], record: null, effects: ["scheduleAt:2026-11-20T12:10:00.000Z"] },
  ],
  [
    "the thread moved on",
    { it: item(), live: idle({ status: "running", latestRunId: "run_2", activeRunId: "run_2" }), off: [...BEFORE_PENDING, "pending-work", "queued"] },
    { logs: [{ event: "skip-moved-on", status: "completed", now: "running" }], record: null, effects: ["folds.add:completed:run_1"] },
  ],
  ["a turn the low-usage pause took over", { it: item(), live: idle(), off: BEFORE_PAUSE }, { logs: [{ event: "skip-pause-pending", status: "completed" }], record: null, effects: [] }],
  ["the user stepped in", { it: item(), live: idle(), off: BEFORE_TAKEOVER }, { logs: [{ event: "skip-paused", status: "completed" }], record: { outcome: "paused" }, effects: [] }],
  ["snoozed", { it: item(), live: idle(), off: [...BEFORE_TAKEOVER, "taken-over"] }, { logs: [{ event: "skip-snoozed", status: "completed" }], record: { outcome: "paused" }, effects: [] }],
  ["a user message still being checked", { it: item(), live: idle(), off: [...BEFORE_TAKEOVER, "taken-over", "snoozed"] }, { logs: [{ event: "skip-checking", status: "completed" }], record: null, effects: [] }],
  ["the bot waits on the thread", { it: item(), live: idle(), off: [...BEFORE_TAKEOVER, "taken-over", "snoozed", "checking"] }, { logs: [], record: null, effects: ["later:3000"] }],
  [
    "the bot's wait already returned it",
    { it: item(), live: idle(), off: [...BEFORE_TAKEOVER, "taken-over", "snoozed", "checking"], botHas: "seen" },
    { logs: [{ event: "skip-seen-by-bot", status: "completed" }], record: { outcome: "seen-by-bot" }, effects: [] },
  ],
  ["held for background jobs", { it: item(), live: idle(), off: BEFORE_JOBS }, { logs: [], record: null, effects: [] }],
  ["an earlier run's jobs still looked for", { it: item(), live: idle(), off: [...BEFORE_JOBS, "jobs-held"], earlier: "wait" }, { logs: [], record: null, effects: [] }],
  [
    "an earlier run's jobs still run",
    { it: item(), live: idle(), off: [...BEFORE_JOBS, "jobs-held"] },
    { logs: [{ event: "hold-background-jobs", status: "completed", dropped: true }], record: { outcome: "jobs-pending" }, effects: ["folds.add:completed:run_1"] },
  ],
  [
    "nothing in the way: it is sent",
    { it: item(), live: idle(), off: ALL },
    { logs: [{ event: "notified", status: "completed", http: 200, attempts: 1 }], record: { outcome: "notified", sentAt: "2026-11-20T12:05:00.000Z", payload: true }, effects: ["post", "noteWoken", "folds.clear:completed:run_1:0"] },
  ],
];

describe("delivery checks (golden): a completed wake, every check on that a stub decides", () => {
  for (const [name, input, want] of rows) it(name, async () => assert.deepEqual(await run(input), want));

  it("logs a skip once while it repeats, unless it is logged every time or the wake is recorded", async () => {
    const counts = [];
    for (const [, input] of rows) counts.push((await run({ ...input, times: 2 })).logs.length);
    // Two deliveries of each row's wake: 1 when the second skip is not logged again.
    assert.deepEqual(counts, [1, 2, 1, 2, 2, 2, 2, 1, 1, 2, 2, 2, 1, 0, 2, 0, 0, 2, 2]);
  });

  it("records nothing over a wake the cap holds when it was sent once already", async () => {
    const rec = { bot: "CoreBot", key: "completed:run_1", status: "completed", outcome: "cap-held" };
    assert.deepEqual(await run({ it: item(), live: idle(), off: BEFORE_SETTLED, rec }), { logs: [{ event: "duplicate-wake-blocked", status: "completed", key: "completed:run_1" }], record: null, effects: [] });
  });

  it("covers the newer wake's record of the same run instead of recording itself superseded", async () => {
    const rec = { bot: "CoreBot", key: "stalled:run_1", status: "stalled", outcome: "notified" };
    const skip = [{ event: "skip-stale", status: "completed", key: "completed:run_1", behind: "run_1|stalled" }];
    const off = [...BEFORE_SETTLED, "duplicate"];
    assert.deepEqual(await run({ it: item(), live: idle(), off, rec, behind: "run_1|stalled" }), { logs: skip, record: { outcome: "notified", covers: "completed:run_1" }, effects: [] });
    // Behind a wake that is not the thread's record: the record is left as it is.
    assert.deepEqual(await run({ it: item(), live: idle(), off, rec }), { logs: [{ ...skip[0], behind: "run_2|completed" }], record: null, effects: [] });
    // Its own record (a hold of it) is replaced.
    const own = { ...rec, key: "completed:run_1", status: "completed", outcome: "pool-held" };
    assert.deepEqual(await run({ it: item(), live: idle(), off, rec: own }), { logs: [{ ...skip[0], behind: "run_2|completed" }], record: { outcome: "superseded" }, effects: [] });
  });
});

describe("delivery checks (golden): wakes of other kinds", () => {
  const final = item({ final: true });
  // Settled a while after its turn ended (a user's archive): one settled with its turn's end would be the thread's own.
  const archived = idle({ settledAt: "2026-11-20T12:04:00.000Z" });
  it("a settled thread's final wake the bot drops: before every later check, and the settle check never takes a final wake", async () => {
    assert.deepEqual(await run({ it: final, live: archived, off: BEFORE_SETTLED }), {
      logs: [{ event: "skip-settled-final", status: "completed" }],
      record: { outcome: "dropped-stale", reason: "settled-final", payload: true },
      effects: ["folds.clear:completed:run_1:0"],
    });
    assert.deepEqual(await run({ it: final, live: archived, off: [...BEFORE_SETTLED, "settled-final"] }), {
      logs: [{ event: "duplicate-wake-blocked", status: "completed", key: "completed:run_1" }],
      record: { outcome: "duplicate", sentAt: LATER, payload: true },
      effects: [],
    });
  });

  const question = item({ key: "question-pending:req_1", payload: { status: "question-pending" } });
  it("a question no longer waiting: after the settle check, before the duplicate one", async () => {
    assert.deepEqual(await run({ it: question, live: idle({ settledAt: T, pendingRuntimeRequest: null }), off: BEFORE_SETTLED }), {
      logs: [{ event: "skip-settled", status: "question-pending" }],
      record: null,
      effects: ["noteSettle"],
    });
    assert.deepEqual(await run({ it: question, live: idle({ pendingRuntimeRequest: null }), off: BEFORE_SETTLED }), {
      logs: [{ event: "skip-request-gone", status: "question-pending" }],
      record: { outcome: "request-gone" },
      effects: [],
    });
    // Another request shown in its place: skipped, left unrecorded (planned again when the thread shows it).
    assert.deepEqual(await run({ it: question, live: idle({ pendingRuntimeRequest: { id: "req_2" } }), off: BEFORE_SETTLED }), { logs: [{ event: "skip-request-gone", status: "question-pending" }], record: null, effects: [] });
    // Over a held wake still to go out: that record stands.
    const rec = { bot: "CoreBot", key: "completed:run_1", status: "completed", outcome: "pool-held" };
    assert.deepEqual(await run({ it: question, live: idle({ pendingRuntimeRequest: null }), off: BEFORE_SETTLED, rec }), { logs: [{ event: "skip-request-gone", status: "question-pending" }], record: null, effects: [] });
    // Still waiting: on to the next check.
    assert.deepEqual((await run({ it: question, live: idle({ pendingRuntimeRequest: { id: "req_1" } }), off: BEFORE_SETTLED })).logs[0].event, "duplicate-wake-blocked");
  });

  const jobs = item({ key: "job-running:run_1#1", runId: "run_1", payload: { status: "job-running" } });
  it("a job-running wake whose jobs ended: after the pause check (which takes only a run's end), before the takeover one", async () => {
    assert.deepEqual(await run({ it: jobs, live: idle(), off: [...BEFORE_PAUSE] }), { logs: [{ event: "skip-jobs-ended", status: "job-running" }], record: null, effects: [] });
    assert.deepEqual(await run({ it: jobs, live: idle(), off: [...BEFORE_PAUSE, "jobs-ended"] }), { logs: [{ event: "skip-paused", status: "job-running" }], record: { outcome: "paused" }, effects: [] });
  });

  const stall = item({ key: "stalled:run_1", payload: { status: "stalled" } });
  it("a stall that moved on: logged with the thread's status now, nothing folded", async () => {
    assert.deepEqual(await run({ it: stall, live: idle({ status: "running", activeRunId: "run_1" }), off: [...BEFORE_PENDING, "pending-work"] }), {
      logs: [{ event: "skip-stalled-moved-on", status: "running" }],
      record: null,
      effects: [],
    });
  });

  it("the takeover checks only with takeover on", async () => {
    assert.deepEqual(await run({ it: item(), live: idle(), off: BEFORE_TAKEOVER, takeoverOn: false }), { logs: [{ event: "skip-snoozed", status: "completed" }], record: { outcome: "paused" }, effects: [] });
    assert.deepEqual(await run({ it: item(), live: idle(), off: [...BEFORE_TAKEOVER, "snoozed"], takeoverOn: false }), { logs: [], record: null, effects: ["later:3000"] });
  });

});

describe("delivery checks (golden): the last checks after usage is read (absorbed)", () => {
  it("a worktree stall handed back while usage was read", async () => {
    const wt = item({ key: "stalled:run_1", worktreeStall: true, runId: "run_1", payload: { status: "stalled" } });
    assert.deepEqual(await run({ it: wt, live: idle(), off: ALL, during: ({ gen }) => gen.n++ }), { logs: [{ event: "skip-absorbed", status: "stalled" }], record: null, effects: [] });
  });

  it("a wake whose run was recorded meanwhile", async () => {
    const rec = { bot: "CoreBot", key: "completed:run_1", status: "completed", outcome: "notified" };
    // The record left is the one made meanwhile.
    assert.deepEqual(await run({ it: item(), live: idle(), off: ALL, during: ({ state }) => (state.threads.th_1 = rec) }), { logs: [{ event: "skip-absorbed", status: "completed" }], record: { outcome: "notified" }, effects: [] });
  });

  it("a final wake whose end the bot heard of otherwise", async () => {
    assert.deepEqual(await run({ it: item({ final: true }), live: idle(), off: ALL }), { logs: [{ event: "skip-absorbed", status: "completed" }], record: null, effects: [] });
    assert.deepEqual((await run({ it: item({ final: true }), live: idle(), off: [...ALL, "heard"] })).effects[0], "post");
  });

  it("an unwoken stall no longer due", async () => {
    const unwoken = item({ key: "stalled:run_1", unwoken: true, payload: { status: "stalled" } });
    assert.deepEqual(await run({ it: unwoken, live: idle(), off: [...ALL] }), { logs: [{ event: "skip-absorbed", status: "stalled" }], record: null, effects: [] });
  });

  it("the first checks again before the absorbed one: a thread settled while usage was read", async () => {
    assert.deepEqual(await run({ it: item(), live: idle(), off: ALL, during: ({ liveById }) => liveById.set("th_1", idle({ settledAt: T })) }), {
      logs: [{ event: "skip-settled", status: "completed" }],
      record: null,
      effects: ["noteSettle"],
    });
  });
});

/**
 * A dry run goes through the same pipeline as a real watcher: only the send differs (lib/watcher/core/send.js). So a
 * dry run of any wake does what a real one does, but for the POST: it logs `notify-dry-run` instead of `notified` and
 * records `dry-run` instead of `notified`.
 */
describe("delivery checks (golden): a dry run runs every check a real one does", () => {
  /** What a real run did, as a dry run would show it. */
  const asDry = ({ logs, record, effects }) => ({
    logs: logs.map((l) => (l.event === "notified" ? { event: "notify-dry-run" } : l)),
    record: record?.outcome === "notified" ? { ...record, outcome: "dry-run" } : record,
    effects: effects.filter((e) => e !== "post"),
  });
  /** A dry run's log line without the payload it logs. */
  const shown = ({ logs, ...rest }) => ({ logs: logs.map((l) => (l.event === "notify-dry-run" ? { event: l.event } : l)), ...rest });

  for (const [name, input] of rows) {
    it(name, async () => {
      for (const times of [1, 2]) assert.deepEqual(shown(await run({ ...input, times, dryRun: true })), asDry(await run({ ...input, times })));
    });
  }

  it("a wake handed back while usage was read, or recorded meanwhile, is skipped in both", async () => {
    const rec = { bot: "CoreBot", key: "completed:run_1", status: "completed", outcome: "notified" };
    for (const during of [({ gen }) => gen.n++, ({ state }) => (state.threads.th_1 = rec), ({ liveById }) => liveById.set("th_1", idle({ settledAt: T }))]) {
      const input = { it: item(), live: idle(), off: ALL, during };
      const real = await run(input);
      assert.ok(!real.effects.includes("post"));
      // The record left is the one before or made meanwhile, never this wake's.
      assert.deepEqual(shown(await run({ ...input, dryRun: true })), { ...asDry(real), record: real.record });
    }
  });

  it("logs no turn text, account details or PR URLs: not its own, nor those of the ends it carries", () => {
    const text = { result: { lastMessage: { text: "SECRET-TEXT" } }, question: { text: "SECRET-TEXT" }, approval: { detail: "SECRET-TEXT" }, pr: { url: "https://github.com/o/r/pull/1" } };
    const wake = {
      bot: "CoreBot",
      threadId: "th_1",
      status: "completed",
      title: "T",
      ...text,
      usage: { accounts: [{ email: "alex@example.com", displayName: "Alex" }] },
      foldedEnds: [{ status: "completed", runId: "run_0", lastMessage: { text: "SECRET-TEXT" } }],
      pooled: [{ threadId: "th_2", status: "question-pending", ...text }],
      group: { name: "g", members: [{ threadId: "th_3", state: "carried", ...text, foldedEnds: [{ runId: "run_9", lastMessage: { text: "SECRET-TEXT" } }] }] },
    };
    const logged = JSON.stringify(dryRunLogged(wake));
    for (const leak of ["SECRET-TEXT", "alex@example.com", "Alex", "github.com"]) assert.ok(!logged.includes(leak), leak);
    assert.deepEqual(JSON.parse(logged).pooled.map((p) => [p.threadId, p.status]), [["th_2", "question-pending"]], "what it carries is still listed");
  });

  it("logs the wake it would send, and records it as sent", async () => {
    const dry = await run({ it: item(), live: idle(), off: ALL, dryRun: true });
    assert.deepEqual(dry.logs.map((l) => [l.event, l.payload?.status, l.payload?.threadId]), [["notify-dry-run", "completed", "th_1"]]);
    assert.deepEqual(dry.record, { outcome: "dry-run", sentAt: "2026-11-20T12:05:00.000Z", payload: true });
  });

  /** A gate only this test has: it stops a wake whose payload asks it to, when it is planned or right before the send. */
  const testGate = (when) => ({
    name: `test-${when}`,
    ...(when === "send" ? { atSend: true } : {}),
    check: (it) => (it.payload.testStop === when ? { event: "skip-test", fields: { when }, outcome: "test-stopped", reason: when } : null),
  });
  const gates = [testGate("plan"), ...GATES, testGate("send")];

  for (const when of ["plan", "send"]) {
    it(`a gate added only in the test (${when === "plan" ? "when the wake is planned" : "right before the send"}) stops the wake in both`, async () => {
      const input = { it: item({ payload: { testStop: when } }), live: idle(), off: ALL, gates };
      const want = { logs: [{ event: "skip-test", status: "completed", when }], record: { outcome: "test-stopped", reason: when }, effects: [] };
      assert.deepEqual(await run(input), want);
      assert.deepEqual(await run({ ...input, dryRun: true }), want);
    });
  }

  it("a wake the test's gates let on is sent, or logged in a dry run", async () => {
    const input = { it: item(), live: idle(), off: ALL, gates };
    assert.deepEqual((await run(input)).record.outcome, "notified");
    assert.deepEqual((await run({ ...input, dryRun: true })).record.outcome, "dry-run");
  });
});
