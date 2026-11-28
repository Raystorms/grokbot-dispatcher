// nextPausePhase (lib/watcher/core/pause/phase.js) on its own: the low-usage pause's phase decisions as plain inputs
// and outputs, with no controller, clock, state or sends. The same changes through the controller are in
// pause-phases.test.js.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nextPausePhase, START_LAND_MS } from "../lib/watcher/core/pause/phase.js";
import { BLOCKER_GONE_MS, COMPACT_WAIT_MS, lowUsage, PAUSE_CHECK_MS, RESUME_MARGIN_MS } from "../lib/usage/pause/policy.js";

const NOW = Date.parse("2026-10-27T08:00:00.000Z");
const RESET = "2026-10-27T13:00:00.000Z";
const LATER_RESET = "2026-10-27T18:00:00.000Z";
const iso = (ms) => new Date(ms).toISOString();
const TH = { session: 20, weekly: 2 };

const usageOf = (...windows) => ({
  at: iso(NOW),
  claude: { claudeAgent: { name: "Claude", checkedAt: iso(NOW), windows } },
  self: { instanceId: "claudeAgent", provider: "claude" },
});
const fiveHour = (percentLeft, resetsAt = RESET) => ({ id: "five_hour", label: "Session", kind: "session", percentLeft, resetsAt });
const weekly = (percentLeft) => ({ id: "seven_day", label: "Weekly", kind: "weekly", percentLeft, resetsAt: "2026-11-01T00:00:00.000Z" });
const LOW = usageOf(fiveHour(12), weekly(80));
const FINE = usageOf(fiveHour(60), weekly(80));

const running = (runId, extra = {}) => ({ id: "a", providerInstanceId: "claudeAgent", status: "running", activeRunId: runId, latestRunId: runId, latestRunCompletedAt: null, pendingRuntimeRequest: null, ...extra });
const ended = (runId, status = "completed", extra = {}) => ({ ...running(runId), status, activeRunId: null, latestRunCompletedAt: iso(NOW - 1_000), ...extra });
const QUESTION = { pendingRuntimeRequest: { id: "req_1" } };

const low = lowUsage(LOW, TH, { instanceId: "claudeAgent" });
const tripped = { bot: "CoreBot", pauseAt: 20, pauseWindow: "session", thresholds: TH, instanceId: "claudeAgent", model: null, percentLeft: low.percentLeft, resetAt: low.resetAt, windows: low.windows };
const armed = { ...tripped, phase: "armed" };
const asked = (extra = {}) => ({ ...tripped, phase: "asked", runId: "run_1", messageId: "m0", asked: "steer", ...extra });
const compacting = (extra = {}) => ({ ...asked(), phase: "compacting", endedRunId: "run_1", compactRequestedAt: iso(NOW - 1_000), ...extra });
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

/** Nothing in the way: no takeover, snooze, hold, step in flight; never asked or looked at. */
const facts = (extra = {}) => ({ track: { bot: "CoreBot", threadId: "a" }, pickConfig: null, takeover: false, snoozed: false, heldForWork: false, heldByUser: false, inFlight: false, ready: true, ...extra });
const decide = (p, live, { th = TH, now = NOW, ...f } = {}) => nextPausePhase(p, live, undefined, th, now, facts(f));
const afterLook = (p, usage, { th = TH, now = NOW, due = false, ...f } = {}) => nextPausePhase(p, ended("run_2"), usage, th, now, facts({ due, ...f }));

describe("nextPausePhase: one pass", () => {
  const rows = [
    // [name, pause, live, facts and options, the decision (its fields that matter)]
    ["no pause: a running turn's usage is looked at", null, running("run_1"), {}, { next: null, check: true }],
    ["no pause: not again inside PAUSE_CHECK_MS", null, running("run_1"), { lastCheck: NOW - PAUSE_CHECK_MS + 1 }, { next: null }],
    ["no pause: a turn held for pending work is looked at", null, ended("run_1"), { heldForWork: true }, { next: null, check: true }],
    ["no pause: idle with background work already asked is not looked at again", null, ended("run_1"), { heldForWork: true, backgroundWork: true, pauseAsked: "run_1" }, { next: null }],
    ["no pause: idle with background work ignores notSteerable (it starts a turn)", null, ended("run_1"), { heldForWork: true, backgroundWork: true, notSteerable: "run_1" }, { next: null, check: true }],
    ["no pause: an ended turn is not", null, ended("run_1"), {}, { next: null }],
    ["no pause: nor a run already asked", null, running("run_1"), { pauseAsked: "run_1" }, { next: null }],
    ["no pause: nor one that can't take the ask", null, running("run_1"), { notSteerable: "run_1" }, { next: null }],
    ["no pause: nor with every threshold off", null, running("run_1"), { th: { session: null, weekly: null } }, { next: null }],
    ["armed: a new run is looked at at once (and remembered)", armed, running("run_2"), { lastCheck: NOW - 1 }, { next: "armed", look: "run_2|running|run_2", check: true }],
    ["armed: idle with background work is looked at at once (even if notSteerable)", armed, ended("run_1"), { lastCheck: NOW - 1, heldForWork: true, backgroundWork: true, notSteerable: "run_1" }, { next: "armed", look: "run_1|completed||bg", check: true }],
    ["armed: idle with background work waits while a question is pending", armed, ended("run_1", "completed", QUESTION), { heldForWork: true, backgroundWork: true }, { next: "armed" }],
    ["armed: the same run again within ARMED_RETRY_MS is not", armed, running("run_2"), { lastCheck: NOW - 1, armedLooked: "run_2|running|run_2" }, { next: "armed", look: "run_2|running|run_2", check: false }],
    ["armed: waits while a question is pending", armed, running("run_2", QUESTION), {}, { next: "armed" }],
    ["armed: nothing while a step is in flight", armed, running("run_2"), { inFlight: true }, { next: "armed" }],
    ["in flight: a non-asked pause keeps the wake held", compacting(), running("run_2"), { inFlight: true }, { next: "compacting", hold: true }],
    ["in flight: startTurn reconciliation keeps the wake held before START_LAND_MS (unless question pending)", asked({ startTurn: true, asked: "start", askedAt: iso(NOW - 1_000) }), ended("run_2"), { inFlight: true }, { next: "asked", hold: true }],
    ["in flight: startTurn reconciliation does not hold a pending question", asked({ startTurn: true, asked: "start", askedAt: iso(NOW - 1_000) }), ended("run_2", "completed", QUESTION), { inFlight: true }, { next: "asked", hold: false }],
    ["in flight: startTurn reconciliation releases hold past START_LAND_MS", asked({ startTurn: true, asked: "start", askedAt: iso(NOW - START_LAND_MS) }), ended("run_2"), { inFlight: true }, { next: "asked", hold: false }],
    ["asked: waits for the turn", asked(), running("run_1"), {}, { next: "asked", ask: false }],
    ["asked (startTurn, not sent): sends while idle with background work", asked({ startTurn: true, asked: undefined }), ended("run_1"), { heldForWork: true, backgroundWork: true }, { next: "asked", ask: true }],
    ["asked (startTurn, attempted): reconciles against projection when a new run appears", asked({ startTurn: true, asked: undefined, attempts: 1 }), running("run_2"), {}, { next: "asked", resolveStart: true }],
    ["asked (startTurn, sent): waits with bounded deadline while new turn has not appeared yet", asked({ startTurn: true, asked: "start", askedAt: iso(NOW - 1_000) }), ended("run_1"), { heldForWork: true, backgroundWork: true }, { next: "asked", hold: true, ask: false, scheduleAt: NOW - 1_000 + START_LAND_MS }],
    ["asked (startTurn, sent): releases hold and resolves at landing deadline", asked({ startTurn: true, asked: "start", askedAt: iso(NOW - START_LAND_MS) }), ended("run_1"), { heldForWork: true, backgroundWork: true }, { next: "asked", hold: false, resolveStart: true }],
    ["asked (startTurn, sent): resolves against projection when a new run appears", asked({ startTurn: true, asked: "start", askedAt: iso(NOW - 1_000) }), running("run_2"), {}, { next: "asked", hold: true, resolveStart: true, scheduleAt: NOW - 1_000 + START_LAND_MS }],
    ["asked (startTurn, adopted): waits while pause turn runs", asked({ startTurn: true, asked: "start", pauseRunId: "run_2" }), running("run_2"), {}, { next: "asked", ask: false }],
    ["asked (startTurn, adopted): waits while shell snapshot still shows original run", asked({ startTurn: true, asked: "start", pauseRunId: "run_2", askedAt: iso(NOW - 1_000) }), ended("run_1"), { heldForWork: true, backgroundWork: true }, { next: "asked", hold: true, ask: false, scheduleAt: NOW - 1_000 + START_LAND_MS }],
    ["asked (startTurn, adopted): shell catch-up counts from adoptedAt, not an older askedAt", asked({ startTurn: true, asked: "start", pauseRunId: "run_2", askedAt: iso(NOW - START_LAND_MS - 5_000), adoptedAt: iso(NOW - 1_000) }), ended("run_1"), { heldForWork: true, backgroundWork: true }, { next: "asked", hold: true, ask: false, scheduleAt: NOW - 1_000 + START_LAND_MS }],
    ["asked (startTurn, exhausted): reconciles without sending again", asked({ startTurn: true, asked: undefined, attempts: 3, askExhaustedAt: iso(NOW - 1_000) }), ended("run_1"), { heldForWork: true, backgroundWork: true }, { next: "asked", hold: false, resolveStart: true, scheduleAt: NOW - 1_000 + START_LAND_MS }],
    ["asked (startTurn, adopted) -> compacting when pause turn completes", asked({ startTurn: true, asked: "start", pauseRunId: "run_2" }), ended("run_2"), {}, { next: "compacting", hold: true, ended: { runId: "run_2", at: iso(NOW - 1_000) }, compact: true }],
    ["asked (not sent): sends again", asked({ asked: undefined }), running("run_1"), {}, { next: "asked", ask: true }],
    ["asked (not sent): not during a back-off", asked({ asked: undefined }), running("run_1"), { ready: false }, { next: "asked", ask: false }],
    ["asked (not sent): not before retryAt", asked({ asked: undefined, retryAt: iso(NOW + 1) }), running("run_1"), {}, { next: "asked", ask: false }],
    ["asked -> compacting", asked(), ended("run_1"), {}, { next: "compacting", hold: true, ended: { runId: "run_1", at: iso(NOW - 1_000) }, compact: true }],
    ["compacting: asks for it", compacting({ compactRequestedAt: undefined }), ended("run_1"), {}, { next: "compacting", hold: true, compact: true }],
    ["compacting: waits until the cap", compacting(), running("run_2"), {}, { next: "compacting", hold: true, scheduleAt: NOW - 1_000 + COMPACT_WAIT_MS }],
    ["compacting: a question is not held", compacting(), running("run_2", QUESTION), {}, { next: "compacting", hold: false, scheduleAt: NOW - 1_000 + COMPACT_WAIT_MS }],
    ["paused: wake goes out", paused({ woken: undefined }), ended("run_2"), {}, { next: "paused", hold: true, wake: true }],
    ["paused: woken by its record", paused({ woken: undefined }), ended("run_2"), { record: { key: "paused-low-usage:run_1" }, lastCheck: NOW }, { next: "paused", woken: true, scheduleAt: Date.parse(RESET) + RESUME_MARGIN_MS }],
    ["paused: a question first", paused({ woken: undefined }), ended("run_2", "completed", QUESTION), {}, { next: "paused" }],
    ["paused: waits for the outlasting compaction", paused({ awaitRunId: "run_2", lastRunId: null }), running("run_2"), {}, { next: "paused" }],
    ["paused: looks at the usage before the reset", paused(), ended("run_2"), {}, { next: "paused", scheduleAt: Date.parse(RESET) + RESUME_MARGIN_MS, lookAt: { due: false } }],
    ["paused: not again inside PAUSE_CHECK_MS", paused(), ended("run_2"), { lastCheck: NOW - 1 }, { next: "paused", scheduleAt: Date.parse(RESET) + RESUME_MARGIN_MS }],
    ["paused: at resumeAt, the last look", paused(), ended("run_2"), { now: Date.parse(RESET) + RESUME_MARGIN_MS, lastCheck: NOW }, { next: "paused", lookAt: { due: true } }],
    ["paused: in the minute after the reset, no early look", paused(), ended("run_2"), { now: Date.parse(RESET) + 1 }, { next: "paused", scheduleAt: Date.parse(RESET) + RESUME_MARGIN_MS }],
  ];
  for (const [name, p, live, opts, want] of rows) {
    it(name, () => {
      const d = decide(p, live, opts);
      assert.deepEqual(Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)), want);
    });
  }

  it("compacting -> paused: the pause's new fields, and the paused pass that follows in the same look", () => {
    const d = decide(compacting(), ended("run_2"));
    assert.equal(d.next, "paused");
    assert.deepEqual(d.fields, { compacted: true, phase: "paused", wakeKey: "paused-low-usage:run_1", lastRunId: "run_2", covers: "completed:run_2", resumeAt: iso(Date.parse(RESET) + RESUME_MARGIN_MS) });
    assert.deepEqual(d.then, { next: "paused", hold: true, wake: true });
  });

  it("compacting -> paused: still compacting at the cap waits for that run; a failed one is compacted: false", () => {
    const capped = decide(compacting(), running("run_2"), { now: NOW - 1_000 + COMPACT_WAIT_MS });
    assert.deepEqual([capped.fields.compacted, capped.fields.awaitRunId, capped.fields.lastRunId], ["unknown", "run_2", null]);
    const failed = decide(compacting({ compactError: "no" }), ended("run_1"));
    assert.deepEqual([failed.fields.compacted, failed.fields.lastRunId, failed.fields.covers], [false, "run_1", "completed:run_1"]);
  });

  it("paused: the outlasting compaction's end, and its record's covers while the pause wake is the record", () => {
    const d = decide(paused({ awaitRunId: "run_2", lastRunId: null, covers: undefined }), ended("run_2"), { record: { key: "paused-low-usage:run_1" } });
    assert.deepEqual(d.awaited, { lastRunId: "run_2", compacted: true, covers: "completed:run_2", recordCovers: "completed:run_2" });
    assert.equal(d.next, "paused");
  });

  it("paused: the compaction's end stands in for a question recorded over it", () => {
    const d = decide(paused(), ended("run_2"), { record: { key: "question-pending:run_2", status: "question-pending" } });
    assert.equal(d.pendingRecord, "completed:run_2");
  });
});

describe("nextPausePhase: every drop reason", () => {
  const rows = [
    ["takeover", paused(), ended("run_2"), { takeover: true }],
    ["deleted", asked(), running("run_1", { deletedAt: iso(NOW) })],
    ["archived", asked(), running("run_1", { archivedAt: iso(NOW) })],
    ["settled", paused(), ended("run_2", "completed", { settledAt: iso(NOW) })],
    ["snoozed", compacting(), running("run_2"), { snoozed: true }],
    ["off", armed, running("run_2"), { th: { session: null, weekly: 2 } }],
    ["already-asked", armed, running("run_1"), { pauseAsked: "run_1" }],
    ["already-asked", armed, ended("run_1"), { heldForWork: true, backgroundWork: true, pauseAsked: "run_1" }],
    ["cannot-steer", armed, running("run_1"), { notSteerable: "run_1" }],
    ["moved-on", asked(), running("run_2")],
    ["moved-on", asked({ startTurn: true, asked: undefined }), running("run_2")],
    ["ended-on-its-own", asked({ startTurn: true, asked: undefined }), ended("run_1")],
    ["moved-on", asked({ startTurn: true, asked: "start", pauseRunId: "run_2" }), running("run_3")],
    ["ended-failed", asked({ startTurn: true, asked: "start", pauseRunId: "run_2" }), ended("run_2", "failed")],
    ["off", asked({ asked: undefined }), running("run_1"), { th: { session: null, weekly: 2 } }],
    ["ended-failed", asked(), ended("run_1", "failed")],
    ["ended-on-its-own", asked({ asked: undefined }), ended("run_1")],
    ["compaction-hit-limit", compacting(), ended("run_2", "failed", { lastErrorClass: "usage_limit" })],
    ["compaction-hit-limit", paused({ awaitRunId: "run_2", lastRunId: null }), ended("run_2", "failed", { lastErrorClass: "usage_limit" })],
    ["moved-on", paused(), running("run_3")],
    ["moved-on", paused(), ended("run_2", "completed", QUESTION)],
  ];
  for (const [reason, p, live, opts = {}] of rows) {
    it(`${reason} (${p.phase})`, () => {
      const d = decide(p, live, opts);
      assert.deepEqual([d.next, d.reason], ["drop", reason]);
    });
  }

  it("a compaction that hit the limit holds nothing", () => {
    assert.equal(decide(compacting(), ended("run_2", "failed", { lastErrorClass: "usage_limit" })).hold, false);
  });
});

describe("nextPausePhase: a paused pause's usage look", () => {
  it("at resumeAt: resumes, after a reschedule to the low windows' reset when one is under its threshold", () => {
    assert.deepEqual(afterLook(paused(), FINE, { due: true }), { reschedule: null, resume: "reset" });
    const still = afterLook(paused(), usageOf(fiveHour(5, LATER_RESET), weekly(80)), { due: true });
    assert.equal(still.reschedule.resetAt, LATER_RESET);
    assert.equal(still.resume, "reset", "resumes when the reschedule changes nothing");
  });

  it("before the reset: early only for a threshold lowered or turned off since", () => {
    assert.deepEqual(afterLook(paused(), FINE), {});
    assert.deepEqual(afterLook(paused(), LOW, { th: { session: 10, weekly: 2 } }), { thresholds: { session: 10, weekly: 2 }, resume: "recovered" });
    assert.deepEqual(afterLook(paused(), LOW, { th: { session: null, weekly: 2 } }), { thresholds: { session: null, weekly: 2 }, resume: "off" });
    assert.deepEqual(afterLook(paused({ resetAt: null, resumeAt: null }), FINE), { resume: "recovered" }, "no reset known");
  });

  it("follows a later reset, and a sooner one only for a lowered threshold with every holding window read", () => {
    assert.equal(afterLook(paused(), usageOf(fiveHour(5, LATER_RESET), weekly(80))).reschedule.resetAt, LATER_RESET);
    const sooner = "2026-10-27T10:00:00.000Z";
    assert.equal(afterLook(paused(), usageOf(fiveHour(5, sooner), weekly(80))).reschedule, undefined, "unchanged threshold");
    assert.equal(afterLook(paused(), usageOf(fiveHour(5, sooner), weekly(80)), { th: { session: 10, weekly: 2 } }).reschedule.resetAt, sooner);
  });

  it("notes a holding window missing from the read, and takes it as gone after BLOCKER_GONE_MS with no reset known", () => {
    const open = paused({ resetAt: null, resumeAt: null });
    const missing = usageOf(weekly(80));
    assert.deepEqual(afterLook(open, missing), { blockersMissing: "set" });
    assert.deepEqual(afterLook({ ...open, blockersMissingSince: iso(NOW - 1) }, missing), {});
    const since = iso(NOW - BLOCKER_GONE_MS);
    assert.deepEqual(afterLook({ ...open, blockersMissingSince: since }, missing), { blockerGone: since, resume: "recovered" });
    const back = afterLook({ ...open, blockersMissingSince: since }, usageOf(fiveHour(5, null), weekly(80)));
    assert.equal(back.blockersMissing, "clear", "the window is back in the read");
    assert.equal(back.resume, undefined);
  });

  it("an unreadable usage at resumeAt resumes, whether the read came back null or undefined", () => {
    assert.deepEqual(afterLook(paused(), null, { due: true }), { reschedule: null, resume: "reset" });
    assert.deepEqual(afterLook(paused(), undefined, { due: true }), { reschedule: null, resume: "reset" });
  });
});
