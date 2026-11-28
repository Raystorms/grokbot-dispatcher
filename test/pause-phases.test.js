// The low-usage pause's phase changes and drop reasons, one row each, through the controller's plan() with fakes: a
// pause in a given phase, the thread as the watcher sees it, and what one pass does (the phase it moves to or why it
// is dropped, what it holds, the wake it hands out, what it sends).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createPauseController } from "../lib/watcher/core/pause/controller.js";
import {
  BLOCKER_GONE_MS,
  COMPACT_WAIT_MS,
  lowUsage,
  PAUSE_CHECK_MS,
  PAUSE_MESSAGE,
  RESUME_EARLY_MESSAGE,
  RESUME_MARGIN_MS,
  RESUME_MESSAGE,
  RESUME_OFF_MESSAGE,
} from "../lib/usage/pause/policy.js";

const START = Date.parse("2026-10-27T08:00:00.000Z");
const RESET = "2026-10-27T13:00:00.000Z";
const LATER_RESET = "2026-10-27T18:00:00.000Z";
const WEEKLY_RESET = "2026-11-01T00:00:00.000Z";
const iso = (ms) => new Date(ms).toISOString();

const fiveHour = (percentLeft, resetsAt = RESET) => ({ id: "five_hour", label: "Session", kind: "session", percentLeft, resetsAt });
const weekly = (percentLeft, resetsAt = WEEKLY_RESET) => ({ id: "seven_day", label: "Weekly", kind: "weekly", percentLeft, resetsAt });
/** The thread's Claude instance with these windows (one may be left out). */
const usageOf = (...windows) => ({
  at: iso(START),
  claude: { claudeAgent: { name: "Claude", checkedAt: iso(START), windows } },
  self: { instanceId: "claudeAgent", provider: "claude" },
});
const LOW = usageOf(fiveHour(12), weekly(80));
const FINE = usageOf(fiveHour(60), weekly(80));

/** A thread running `runId`, as the shell shows it. */
const running = (runId, extra = {}) => ({
  id: "a",
  providerInstanceId: "claudeAgent",
  status: "running",
  activeRunId: runId,
  latestRunId: runId,
  latestRunCompletedAt: null,
  pendingRuntimeRequest: null,
  settledAt: null,
  archivedAt: null,
  ...extra,
});
const ended = (runId, status = "completed", extra = {}) => ({ ...running(runId), status, activeRunId: null, latestRunCompletedAt: iso(START - 1_000), ...extra });
const QUESTION = { pendingRuntimeRequest: { id: "req_1" } };

/** What the pause holds, as checkUsage records it at 20% (5-hour) and 2% (weekly). */
const low = lowUsage(LOW, { session: 20, weekly: 2 }, { instanceId: "claudeAgent" });
const tripped = {
  bot: "CoreBot",
  pauseAt: 20,
  pauseWindow: "session",
  thresholds: { session: 20, weekly: 2 },
  instanceId: "claudeAgent",
  model: null,
  percentLeft: low.percentLeft,
  resetAt: low.resetAt,
  windows: low.windows,
};
const armed = () => ({ ...tripped, phase: "armed", armedAt: iso(START - 60_000) });
const asked = (extra = {}) => ({ ...tripped, phase: "asked", runId: "run_1", askedAt: iso(START - 60_000), commandId: "c0", messageId: "m0", attempts: 1, asked: "steer", ...extra });
const compacting = (extra = {}) => ({
  ...asked(),
  phase: "compacting",
  endedRunId: "run_1",
  endedAt: iso(START - 1_000),
  compactCommandId: "cc0",
  compactMessageId: "cm0",
  compactRequestedAt: iso(START - 1_000),
  ...extra,
});
const paused = (extra = {}) => ({
  ...compacting(),
  phase: "paused",
  compacted: true,
  wakeKey: "paused-low-usage:run_1",
  lastRunId: "run_2",
  covers: "completed:run_2",
  resumeAt: iso(Date.parse(RESET) + RESUME_MARGIN_MS),
  woken: true,
  ...extra,
});

/**
 * One controller with thread `a` and one plan() pass. `pause`: the pause it holds (none: no pause yet); `live`: the
 * thread; `track`: fields of its launch record (`pauseAt: null` turns the 5-hour threshold off); `usage`: every read;
 * `mode`: how the backend says a message would reach the running turn; `record`: the thread's wake record;
 * `pauseAsked` / `before`: runs asked already / a pass to run first (with its own live and pause); `at`: the clock.
 */
async function pass({ pause, live, track = {}, tracked = true, usage = LOW, mode = "steer", record, pauseAsked = {}, takeover, snoozed = false, heldForWork = false, backgroundWork = false, at = START, before, compactFails = false } = {}) {
  let clock = at;
  const logs = [];
  const sent = [];
  const timers = [];
  const revived = [];
  const state = { threads: record ? { a: record } : {}, pauses: {}, pauseAsked: { ...pauseAsked } };
  const liveById = new Map();
  let n = 0;
  let reads = 0;
  const ctl = createPauseController({
    state,
    persist: () => {},
    log: (event, fields) => logs.push({ event, ...fields }),
    nowMs: () => clock,
    isoNow: () => iso(clock),
    liveById,
    later: (ms) => timers.push(ms),
    evaluate: () => {},
    usageFor: async () => (reads++, usage),
    fetchProjection: async () => ({ thread: { id: "a" }, runs: [] }),
    messageIds: () => ({ commandId: `c${++n}`, messageId: `m${n}` }),
    deliveryFor: async () => ({ mode, ...(mode === "steer" ? { delivery: { into: "turn" } } : {}) }),
    sendMessage: async (threadId, message) => {
      if (compactFails && message.text === "/compact") throw new Error("This provider does not support context compaction.");
      sent.push(message.text);
      return {};
    },
    recordSent: () => {},
    snoozed: () => snoozed,
    heldForWork: () => heldForWork,
    hasBackgroundWork: () => backgroundWork,
    heldByUser: () => false,
    reviveEnd: (threadId, runId) => revived.push(runId),
  });
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const plan = async (thread, p) => {
    liveById.set("a", thread);
    if (p) state.pauses.a = p;
    const track1 = { bot: "CoreBot", threadId: "a", pauseAt: 20, ...track };
    const out = ctl.plan(tracked ? [track1] : [], {}, takeover ? { a: { state: takeover } } : {}, () => false, undefined);
    await flush();
    return out;
  };
  if (before) {
    await plan(before.live, "pause" in before ? before.pause : pause);
    clock += before.advance ?? 0;
    logs.length = 0;
    sent.length = 0;
  }
  const out = await plan(live, pause);
  // The pause as plan() left it: the state the controller keeps (`pauses`) is what says its phase.
  const p = state.pauses.a;
  const dropped = logs.filter((l) => l.event === "pause-dropped").map((l) => l.reason);
  return { p, dropped, hold: out.hold.has("a"), items: out.items, sent, logs: logs.map((l) => l.event), logged: logs, timers, revived, state, reads };
}

describe("low-usage pause: every phase change (one plan() pass)", () => {
  const rows = [
    // No pause yet.
    { name: "none -> asked: a running turn under its threshold is asked", pause: null, live: running("run_1"), phase: "asked", sent: [PAUSE_MESSAGE] },
    { name: "none -> armed: a turn held for pending work under its threshold", pause: null, live: ended("run_1"), heldForWork: true, phase: "armed", sent: [] },
    { name: "none -> asked: an idle turn with active background work starts a pause turn", pause: null, live: ended("run_1"), heldForWork: true, backgroundWork: true, mode: "idle", phase: "asked", sent: [PAUSE_MESSAGE] },
    { name: "armed -> asked: an idle turn with active background work starts a pause turn", pause: armed(), live: ended("run_1"), heldForWork: true, backgroundWork: true, mode: "idle", phase: "asked", sent: [PAUSE_MESSAGE] },
    { name: "asked (startTurn) -> compacting: the started pause turn completed", pause: asked({ startTurn: true, asked: "start", pauseRunId: "run_2" }), live: ended("run_2"), phase: "compacting", hold: true, sent: ["/compact"], endedRunId: "run_2" },
    { name: "none: usage above the thresholds keeps the turn going", pause: null, live: running("run_1"), usage: FINE, phase: undefined, sent: [] },
    { name: "none: a turn that ended is not looked at", pause: null, live: ended("run_1"), phase: undefined, sent: [], logs: [] },
    { name: "none: a run asked already is not looked at again", pause: null, live: running("run_1"), pauseAsked: { a: "run_1" }, phase: undefined, sent: [], logs: [] },
    { name: "none: a run that can't take the ask is never asked", pause: null, live: running("run_1"), mode: "none", phase: undefined, sent: [], logs: ["pause-not-asked"] },
    { name: "none: every threshold off", pause: null, live: running("run_1"), track: { pauseAt: null, pauseAtWeekly: null }, phase: undefined, sent: [], logs: [] },
    // Armed.
    { name: "armed -> asked: the next run that starts is asked", pause: armed(), live: running("run_2"), phase: "asked", sent: [PAUSE_MESSAGE] },
    { name: "armed: waits while a question is pending in the run", pause: armed(), live: running("run_2", QUESTION), phase: "armed", sent: [], logs: [] },
    { name: "armed: stays while usage is still low and no run goes", pause: armed(), live: ended("run_1"), phase: "armed", sent: [] },
    // Asked.
    { name: "asked: waits while the asked turn runs", pause: asked(), live: running("run_1"), phase: "asked", hold: false, sent: [] },
    { name: "asked: waits while the ended turn is held for pending work", pause: asked(), live: ended("run_1"), heldForWork: true, phase: "asked", hold: false, sent: [] },
    { name: "asked (not sent yet): the ask goes out again", pause: asked({ asked: undefined }), live: running("run_1"), phase: "asked", sent: [PAUSE_MESSAGE] },
    { name: "asked (not sent yet): not before its retry time", pause: asked({ asked: undefined, retryAt: iso(START + 5_000) }), live: running("run_1"), phase: "asked", sent: [] },
    { name: "asked (not sent yet): not while a question waits", pause: asked({ asked: undefined }), live: running("run_1", QUESTION), phase: "asked", sent: [] },
    { name: "asked -> compacting: the asked turn completed", pause: asked(), live: ended("run_1"), phase: "compacting", hold: true, sent: ["/compact"], endedRunId: "run_1" },
    // Compacting.
    { name: "compacting: asks for the compaction not asked for yet", pause: compacting({ compactRequestedAt: undefined }), live: ended("run_1"), phase: "compacting", hold: true, sent: ["/compact"] },
    { name: "compacting: waits for the compaction, held, with a timer at the cap", pause: compacting(), live: running("run_2"), phase: "compacting", hold: true, sent: [], timers: 1 },
    { name: "compacting: a question in the compaction is not held", pause: compacting(), live: running("run_2", QUESTION), phase: "compacting", hold: false, sent: [] },
    { name: "compacting -> paused: the compaction completed, and the pause wake goes out", pause: compacting(), live: ended("run_2"), phase: "paused", hold: true, items: 1, compacted: true, covers: "completed:run_2", lastRunId: "run_2", logs: ["pause-ready"] },
    { name: "compacting -> paused: the compaction failed to start", pause: compacting({ compactError: "no compaction" }), live: ended("run_1"), phase: "paused", hold: true, items: 1, compacted: false, lastRunId: "run_1" },
    { name: "compacting -> paused: the compaction is still going at the cap, waited for", pause: compacting(), live: running("run_2"), at: START - 1_000 + COMPACT_WAIT_MS, phase: "paused", hold: true, items: 1, compacted: "unknown", awaitRunId: "run_2" },
    { name: "compacting -> paused: the compaction ended other than completed", pause: compacting(), live: ended("run_2", "failed"), phase: "paused", hold: true, items: 1, compacted: false },
    // Paused.
    { name: "paused: the pause wake goes out (held) until it is recorded", pause: paused({ woken: undefined }), live: ended("run_2"), phase: "paused", hold: true, items: 1 },
    { name: "paused: woken once its wake is the thread's record", pause: paused({ woken: undefined }), live: ended("run_2"), record: { key: "paused-low-usage:run_1", status: "paused-low-usage" }, phase: "paused", hold: false, items: 0, woken: true },
    { name: "paused: a question first, the pause wake after it", pause: paused({ woken: undefined }), live: ended("run_2", "completed", QUESTION), phase: "paused", hold: false, items: 0 },
    { name: "paused: waits for a compaction that outlasted the cap", pause: paused({ awaitRunId: "run_2", lastRunId: null }), live: running("run_2"), phase: "paused", awaitRunId: "run_2", sent: [] },
    { name: "paused: goes on from the outlasting compaction's end", pause: paused({ awaitRunId: "run_2", lastRunId: null, covers: undefined, compacted: "unknown" }), live: ended("run_2"), phase: "paused", awaitRunId: undefined, lastRunId: "run_2", covers: "completed:run_2", compacted: true },
    { name: "paused: waits for the reset (usage still low)", pause: paused(), live: ended("run_2"), phase: "paused", sent: [] },
    { name: "paused -> resumed: at the reset", pause: paused(), live: ended("run_2"), usage: FINE, at: Date.parse(RESET) + RESUME_MARGIN_MS, phase: undefined, sent: [RESUME_MESSAGE], resumed: "reset" },
    { name: "paused -> resumed: at the reset with usage unreadable", pause: paused(), live: ended("run_2"), usage: null, at: Date.parse(RESET) + RESUME_MARGIN_MS, phase: undefined, sent: [RESUME_MESSAGE], resumed: "reset" },
    { name: "paused -> rescheduled: still low at the reset, with a later reset", pause: paused(), live: ended("run_2"), usage: usageOf(fiveHour(5, LATER_RESET), weekly(80)), at: Date.parse(RESET) + RESUME_MARGIN_MS, phase: "paused", sent: [], logs: ["pause-rescheduled"], resetAt: LATER_RESET },
    { name: "paused -> rescheduled: a later reset seen before the one it waits for", pause: paused(), live: ended("run_2"), usage: usageOf(fiveHour(5, LATER_RESET), weekly(80)), phase: "paused", sent: [], logs: ["pause-rescheduled"], resetAt: LATER_RESET },
    { name: "paused -> resumed early: back above a threshold lowered since", pause: paused(), live: ended("run_2"), track: { pauseAt: 10 }, phase: undefined, sent: [RESUME_EARLY_MESSAGE], resumed: "recovered" },
    { name: "paused: back above an unchanged threshold by itself waits for the reset", pause: paused(), live: ended("run_2"), usage: FINE, phase: "paused", sent: [] },
    { name: "paused -> resumed early: the threshold that held it turned off", pause: paused(), live: ended("run_2"), track: { pauseAt: null }, phase: undefined, sent: [RESUME_OFF_MESSAGE], resumed: "off" },
    { name: "paused -> resumed early: usage back with no reset time known", pause: paused({ resetAt: null, resumeAt: null }), live: ended("run_2"), usage: FINE, phase: undefined, sent: [RESUME_EARLY_MESSAGE], resumed: "recovered" },
    {
      name: "paused: a holding window missing from the read is noted",
      pause: paused({ resetAt: null, resumeAt: null }),
      live: ended("run_2"),
      usage: usageOf(weekly(80)),
      phase: "paused",
      sent: [],
      blockersMissing: true,
    },
    {
      name: "paused -> resumed: a holding window gone from every read for BLOCKER_GONE_MS",
      pause: paused({ resetAt: null, resumeAt: null, blockersMissingSince: iso(START - BLOCKER_GONE_MS) }),
      live: ended("run_2"),
      usage: usageOf(weekly(80)),
      phase: undefined,
      sent: [RESUME_EARLY_MESSAGE],
      logs: ["pause-blocker-gone", "pause-resumed"],
      resumed: "recovered",
    },
    {
      name: "paused: a holding window back in the read clears the note",
      pause: paused({ resetAt: null, resumeAt: null, blockersMissingSince: iso(START - 1_000) }),
      live: ended("run_2"),
      usage: usageOf(fiveHour(5, null), weekly(80)),
      phase: "paused",
      sent: [],
      blockersMissing: false,
    },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const r = await pass(row);
      assert.deepEqual(r.dropped, [], "not dropped");
      assert.equal(r.p?.phase, row.phase, "phase");
      if ("hold" in row) assert.equal(r.hold, row.hold, "hold");
      if ("items" in row) assert.equal(r.items.length, row.items, "pause wakes");
      if ("sent" in row) assert.deepEqual(r.sent, row.sent, "sent");
      if ("timers" in row) assert.equal(r.timers.length, row.timers, "timers");
      if ("logs" in row) assert.deepEqual(r.logs, row.logs, "logs");
      assert.ok(!r.logs.includes("pause-error"), "no pause-error");
      for (const k of ["endedRunId", "compacted", "covers", "lastRunId", "woken", "resetAt"]) if (k in row) assert.equal(r.p?.[k], row[k], k);
      if ("awaitRunId" in row) assert.equal(r.p?.awaitRunId, row.awaitRunId, "awaitRunId");
      if ("blockersMissing" in row) assert.equal(Boolean(r.p?.blockersMissingSince), row.blockersMissing, "blockersMissingSince");
      if (row.resumed) assert.deepEqual(r.logged.filter((l) => l.event === "pause-resumed").map((l) => l.reason), [row.resumed], "resumed");
      if (row.items) {
        const [item] = r.items;
        assert.equal(item.key, "paused-low-usage:run_1");
        assert.equal(item.payload.status, "paused-low-usage");
      }
    });
  }

  it("paused: rescheduled at the reset moves the folded notice's wake-by with it", async () => {
    const r = await pass({
      pause: paused(),
      live: ended("run_2"),
      usage: usageOf(fiveHour(5, LATER_RESET), weekly(80)),
      record: { key: "paused-low-usage:run_1", status: "paused-low-usage", outcome: "folded", payload: { resetAt: RESET } },
    });
    assert.equal(r.p.resumeAt, iso(Date.parse(LATER_RESET) + RESUME_MARGIN_MS));
    assert.ok(Date.parse(r.state.threads.a.wakeBy) > Date.parse(r.p.resumeAt), "the notice waits past the new resume");
    assert.equal(r.state.threads.a.payload.resetAt, LATER_RESET);
  });

  it("paused: looks at the usage again only every PAUSE_CHECK_MS before the reset", async () => {
    const soon = await pass({ pause: paused(), live: ended("run_2"), before: { live: ended("run_2"), advance: PAUSE_CHECK_MS - 1 } });
    assert.equal(soon.reads, 1, "not again inside PAUSE_CHECK_MS");
    const due = await pass({ pause: paused(), live: ended("run_2"), before: { live: ended("run_2"), advance: PAUSE_CHECK_MS } });
    assert.equal(due.reads, 2, "again once it is up");
    assert.equal(due.p.phase, "paused");
  });
});

describe("low-usage pause: every drop reason (one plan() pass)", () => {
  const rows = [
    { reason: "untracked", pause: asked(), live: running("run_1"), tracked: false },
    { reason: "takeover", pause: paused(), live: ended("run_2"), takeover: "taken-over" },
    { reason: "takeover", name: "takeover (paused by the user)", pause: armed(), live: ended("run_1"), takeover: "paused" },
    { reason: "deleted", pause: compacting(), live: running("run_2", { deletedAt: iso(START) }) },
    { reason: "archived", pause: asked(), live: running("run_1", { archivedAt: iso(START) }) },
    { reason: "settled", pause: paused(), live: ended("run_2", "completed", { settledAt: iso(START) }) },
    { reason: "snoozed", pause: asked(), live: running("run_1"), snoozed: true },
    { reason: "off", name: "off (armed: no threshold that tripped it is on)", pause: armed(), live: running("run_2"), track: { pauseAt: null } },
    { reason: "already-asked", pause: armed(), live: running("run_1"), pauseAsked: { a: "run_1" } },
    { reason: "cannot-steer", pause: armed(), live: running("run_1"), before: { live: running("run_1"), pause: null }, mode: "none" },
    { reason: "recovered", name: "recovered (armed: usage back above every threshold)", pause: armed(), live: ended("run_1"), usage: FINE },
    { reason: "moved-on", name: "moved-on (asked: a later run is the latest)", pause: asked(), live: running("run_2") },
    { reason: "off", name: "off (asked, not sent yet, threshold off)", pause: asked({ asked: undefined }), live: running("run_1"), track: { pauseAt: null } },
    { reason: "ended-failed", pause: asked(), live: ended("run_1", "failed") },
    { reason: "ended-interrupted", pause: asked(), live: ended("run_1", "interrupted") },
    { reason: "ended-on-its-own", name: "ended-on-its-own (the ask never went in)", pause: asked({ asked: undefined }), live: ended("run_1") },
    { reason: "ended-on-its-own", name: "ended-on-its-own (an ask queued by an older version)", pause: asked({ asked: "queue" }), live: ended("run_1") },
    { reason: "compaction-hit-limit", pause: compacting(), live: ended("run_2", "failed", { lastErrorClass: "usage_limit" }), hold: false },
    { reason: "compaction-hit-limit", name: "compaction-hit-limit (after the cap)", pause: paused({ awaitRunId: "run_2", lastRunId: null }), live: ended("run_2", "failed", { lastErrorClass: "usage_limit" }) },
    { reason: "moved-on", name: "moved-on (paused: a follow-up runs)", pause: paused(), live: running("run_3") },
    { reason: "moved-on", name: "moved-on (paused: a later run ended)", pause: paused(), live: ended("run_3") },
    { reason: "moved-on", name: "moved-on (paused: a question waits)", pause: paused(), live: ended("run_2", "completed", QUESTION) },
  ];
  for (const row of rows) {
    it(row.name ?? row.reason, async () => {
      const r = await pass(row);
      assert.deepEqual(r.dropped, [row.reason]);
      assert.equal(r.p, undefined, "the pause is gone");
      assert.deepEqual(r.sent, [], "nothing sent");
      if ("hold" in row) assert.equal(r.hold, row.hold, "hold");
      assert.ok(!r.logs.includes("pause-error"), "no pause-error");
    });
  }
});
