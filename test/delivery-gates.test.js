/**
 * The delivery gates (lib/watcher/core/gates/), each on a table of inputs: a wake and a view of its thread, and what the
 * gate returns (null: the wake goes on). The view is a stub where every read lets the wake on unless a row says
 * otherwise. What the gates do through `deliver`, and the order they win in, is test/delivery-gates-golden.test.js.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { firstGate, GATES } from "../lib/watcher/core/gates/index.js";
import { selfSettledInFinalTurn, settledOnMerge } from "../lib/watcher/core/gates/settled-final.js";

const T = "2026-11-20T12:00:00.000Z";
const LATER = "2026-11-20T12:01:00.000Z";
const NOW_MS = Date.parse("2026-11-20T12:05:00.000Z");

const idle = (o = {}) => ({ id: "th_1", status: "completed", latestRunId: "run_1", latestRunStartedAt: "2026-11-20T11:50:00.000Z", pendingRuntimeRequest: null, ...o });
const item = (o = {}) => ({ bot: "CoreBot", threadId: "th_1", key: "completed:run_1", ...o, payload: { status: "completed", at: T, ...o.payload } });

/** A view of the thread where every read lets `it` on; `o` overrides reads (as values: wrapped into functions here). */
function view(it, o = {}) {
  const reads = {
    policy: {},
    botMark: undefined,
    mergeReports: [],
    stillCurrent: true,
    keepsSettled: false,
    inGroup: false,
    carriedEnds: [],
    keptOpen: false,
    mergePending: false,
    woken: null,
    staleBehind: null,
    heldSeen: false,
    holding: false,
    heldWork: [],
    unwokenStallKey: it.key,
    derivedKey: it.key,
    pauseHeld: false,
    jobHoldActive: true,
    takenOver: false,
    snoozed: false,
    checking: false,
    botHas: null,
    heldForJobs: false,
    earlierRunJobs: "send",
    handedBack: false,
    heard: false,
  };
  const { current, rec, takeoverOn = true, ...rest } = o;
  // `current: undefined` is the thread gone: only a row without `current` gets the idle thread.
  const v = { current: "current" in o ? current : idle(), rec, takeoverOn, stallMs: 600_000, nowMs: () => NOW_MS, runOrdinal: (r) => Number(String(r).replace(/\D/g, "")) || 0 };
  for (const [k, val] of Object.entries({ ...reads, ...rest })) v[k] = () => val;
  // A boolean `holding` in a row stands for a non-empty awaited list; `heldWork` overrides explicitly.
  if (!("heldWork" in rest)) v.heldWork = () => (rest.holding ? [{ id: "deleg", kind: "subagent", awaited: true }] : []);
  // The request the thread shows: its own unless a row names one (a delegated helper's).
  if (!("shownRequestId" in rest)) v.shownRequestId = () => v.current?.pendingRuntimeRequest?.id ?? null;
  return v;
}

const gateNamed = (name) => GATES.find((g) => g.name === name);

/** Run each row `[name, item, view overrides, want]` through the gate. */
function table(name, rows) {
  describe(`gate ${name}`, () => {
    for (const [what, wake, o, want] of rows) {
      it(what, () => assert.deepEqual(gateNamed(name).check(wake, view(wake, o)), want));
    }
  });
}

table("overdue-moved-on", [
  ["an overdue notice no longer current", item({ overdue: true }), { stillCurrent: false }, { event: "skip-moved-on", once: true, fields: { overdue: true }, outcome: null }],
  ["an overdue notice still current", item({ overdue: true }), {}, null],
  ["not an overdue notice", item(), { stillCurrent: false }, null],
]);

table("stale-thread", [
  [
    "stopped by the bot after it",
    item(),
    { botMark: { stoppedAt: LATER } },
    { event: "skip-stale-thread", once: true, fields: { reason: "stopped-after" }, outcome: "dropped-stale", reason: "stopped-after", record: { payload: item().payload } },
  ],
  [
    "a finished turn after the bot's stop, under dropAfterStop: keeps when the stop was",
    item({ payload: { at: LATER } }),
    { botMark: { stoppedAt: T }, policy: { dropAfterStop: true } },
    { event: "skip-stale-thread", once: true, fields: { reason: "stopped-thread" }, outcome: "dropped-stale", reason: "stopped-thread", record: { stoppedAt: T, payload: item({ payload: { at: LATER } }).payload } },
  ],
  ["the same without dropAfterStop", item({ payload: { at: LATER } }), { botMark: { stoppedAt: T } }, null],
  ["no mark", item(), {}, null],
  ["the thread gone", item(), { botMark: { stoppedAt: LATER }, current: undefined }, null],
]);

const drops = { policy: { settledFinal: "drop" }, current: idle({ settledAt: T }) };
const finalWake = item({ final: true });
/** Settled with its last run's end, no bot settle mark: the thread's own settle in that turn. */
const selfSettled = { ...drops, current: idle({ settledAt: T, latestRunCompletedAt: T }) };
const droppedFinal = { event: "skip-settled-final", once: true, fields: {}, clearFolds: true, outcome: "dropped-stale", reason: "settled-final", record: { payload: finalWake.payload } };
table("settled-final", [
  ["a settled thread's final wake the bot drops", finalWake, drops, droppedFinal],
  ["about an earlier end", item({ final: true, earlierEnd: true }), drops, { ...droppedFinal, fields: { earlierEnd: true } }],
  ["not a final wake", item(), drops, null],
  ["the thread not settled", finalWake, { ...drops, current: idle() }, null],
  ["the bot sends settled final wakes", finalWake, { ...drops, policy: {} }, null],
  ["not a completed", item({ final: true, payload: { status: "failed" } }), drops, null],
  ["a completed that awaits the bot", item({ final: true, payload: { awaiting: "asked-you" } }), drops, null],
  ["carrying a failure", finalWake, { ...drops, carriedEnds: [{ status: "failed" }] }, null],
  ["carrying an unstarted failure only", finalWake, { ...drops, carriedEnds: [{ status: "failed", unstarted: true }] }, droppedFinal],
  ["in a wake group that folds its merges", finalWake, { ...drops, policy: { settledFinal: "drop", groupMerges: true }, inGroup: true }, null],
  ["kept open by the bot (or unknown)", finalWake, { ...drops, keptOpen: true }, null],
  ["a merge still to report (or unknown)", finalWake, { ...drops, mergePending: true }, null],
  ["the thread settled itself in the turn it ends", finalWake, selfSettled, null],
  ["the same, settled by the bot", finalWake, { ...selfSettled, botMark: { settledAt: T } }, droppedFinal],
  ["about an earlier end, the thread settled in its last turn", item({ final: true, earlierEnd: true }), selfSettled, { ...droppedFinal, fields: { earlierEnd: true } }],
  ["settled in its last turn by a merge the bot was told of", finalWake, { ...selfSettled, mergeReports: [{ at: LATER, mergedAt: null }] }, droppedFinal],
  ["settled in its last turn, a merge of its PR told long before", finalWake, { ...selfSettled, mergeReports: [{ at: "2026-11-20T11:00:00.000Z", mergedAt: null }] }, null],
]);

describe("selfSettledInFinalTurn", () => {
  const ended = (settledAt) => idle({ latestRunCompletedAt: T, settledAt });
  const cases = [
    ["settled with its last run's end", ended(T), undefined, true],
    ["settled 14 ms after it", ended("2026-11-20T12:00:00.014Z"), undefined, true],
    ["settled just before it ended", ended("2026-11-20T11:59:30.000Z"), undefined, true],
    ["archived well after the turn (a user's)", ended("2026-11-20T12:10:00.000Z"), undefined, false],
    ["settled by the bot", ended(T), { settledAt: T }, false],
    ["a bot settle mark from before that turn (not this settle)", ended(T), { settledAt: "2026-11-20T11:00:00.000Z" }, true],
    ["a stop mark only", ended(T), { stoppedAt: T }, true],
    ["no end recorded", idle({ settledAt: T }), undefined, false],
    ["not settled", idle({ latestRunCompletedAt: T }), undefined, false],
    ["the thread gone", undefined, undefined, false],
  ];
  for (const [what, live, mark, want] of cases) it(what, () => assert.equal(selfSettledInFinalTurn(live, mark), want));
});

describe("settledOnMerge", () => {
  // Its last run started at 11:50 (idle's latestRunStartedAt), settled at 12:00.
  const live = idle({ settledAt: T });
  const told = (at, mergedAt = null) => ({ at, mergedAt });
  const cases = [
    ["the merge told after the settle", live, [told(LATER)], true],
    ["told just before it (the slack)", live, [told("2026-11-20T11:59:30.000Z")], true],
    ["told long before it (an earlier merge)", live, [told("2026-11-20T11:00:00.000Z")], false],
    ["told long after it (a later merge)", live, [told("2026-11-20T13:00:00.000Z")], false],
    ["merged just before the settle, told later", live, [told("2026-11-20T12:20:00.000Z", "2026-11-20T11:59:58.000Z")], true],
    ["merged two minutes after the settle (not its cause)", live, [told(LATER, "2026-11-20T12:02:00.000Z")], false],
    ["merged 40 s after the settle (the bot's merge once the turn ended)", live, [told(LATER, "2026-11-20T12:00:40.000Z")], false],
    ["merged a second after it (clock skew)", live, [told(LATER, "2026-11-20T12:00:01.000Z")], true],
    ["merged in an earlier turn, within ten minutes", live, [told("2026-11-20T11:49:00.000Z", "2026-11-20T11:48:00.000Z")], false],
    ["told in an earlier turn, no merge time", idle({ settledAt: T, latestRunStartedAt: "2026-11-20T11:59:50.000Z" }), [told("2026-11-20T11:59:30.000Z")], false],
    ["one of two merges made it, the other came later", live, [told("2026-11-20T12:00:05.000Z"), told("2026-11-20T12:30:00.000Z")], true],
    ["no merge told", live, [], false],
    ["not settled", idle(), [told(LATER)], false],
  ];
  for (const [what, l, reports, want] of cases) it(what, () => assert.equal(settledOnMerge(l, reports), want));
});

table("settled", [
  ["the thread settled", item(), { current: idle({ settledAt: T }) }, { event: "skip-settled", once: true, outcome: null, noteSettle: true }],
  ["settled by override", item(), { current: idle({ settledOverride: "settled" }) }, { event: "skip-settled", once: true, outcome: null, noteSettle: true }],
  ["a final wake", item({ final: true }), { current: idle({ settledAt: T }) }, null],
  ["a group release its group keeps settled", item({ groupRelease: true }), { current: idle({ settledAt: T }), keepsSettled: true }, null],
  ["a group release its group lets go", item({ groupRelease: true }), { current: idle({ settledAt: T }) }, { event: "skip-settled", once: true, outcome: null, noteSettle: true }],
  ["not settled", item(), {}, null],
  ["the thread gone", item(), { current: undefined }, null],
]);

const question = item({ key: "question-pending:req_1", payload: { status: "question-pending" } });
const approval = item({ key: "approval-pending:req_1", payload: { status: "approval-pending" } });
table("request-gone", [
  ["a question answered", question, {}, { event: "skip-request-gone", once: true, outcome: "request-gone" }],
  ["an approval answered", approval, {}, { event: "skip-request-gone", once: true, outcome: "request-gone" }],
  ["another request shown in its place: left unrecorded", question, { current: idle({ pendingRuntimeRequest: { id: "req_2" } }) }, { event: "skip-request-gone", once: true, outcome: null }],
  ["over a held wake: left unrecorded", question, { rec: { outcome: "cap-held" } }, { event: "skip-request-gone", once: true, outcome: null }],
  ["still waiting", question, { current: idle({ pendingRuntimeRequest: { id: "req_1" } }) }, null],
  ["still waiting on a delegated helper", approval, { shownRequestId: "req_1" }, null],
  ["a helper's other request shown in its place: left unrecorded", approval, { shownRequestId: "req_2" }, { event: "skip-request-gone", once: true, outcome: null }],
  ["not a request", item(), {}, null],
  ["the thread gone", question, { current: undefined }, null],
]);

const sent = { sentAt: LATER, resends: 2 };
table("duplicate", [
  ["sent once already", item(), { woken: sent }, { event: "duplicate-wake-blocked", fields: { key: "completed:run_1" }, outcome: "duplicate", record: { payload: item().payload, sentAt: LATER, resends: 2 } }],
  ["over a wake the cap holds: left unrecorded", item(), { woken: { sentAt: LATER }, rec: { outcome: "cap-held" } }, { event: "duplicate-wake-blocked", fields: { key: "completed:run_1" }, outcome: null, record: { payload: item().payload, sentAt: LATER } }],
  ["never sent", item(), {}, null],
]);

const skipStale = (behind) => ({ event: "skip-stale", once: true, fields: { key: "completed:run_1", behind }, outcome: null });
const newerRec = { key: "stalled:run_1", status: "stalled", outcome: "notified" };
table("stale-behind", [
  ["behind a newer wake, nothing recorded", item(), { staleBehind: "run_2|completed" }, { ...skipStale("run_2|completed"), outcome: "superseded" }],
  ["over its own record", item(), { staleBehind: "run_2|completed", rec: { key: "completed:run_1" } }, { ...skipStale("run_2|completed"), outcome: "superseded" }],
  ["a run end looked up behind a newer run", item({ hidden: {} }), { staleBehind: "run_2|completed", rec: newerRec }, { ...skipStale("run_2|completed"), outcome: "superseded" }],
  ["an earlier end of a final wake", item({ earlierEnd: true }), { staleBehind: "run_2|completed", rec: newerRec }, { ...skipStale("run_2|completed"), outcome: "superseded" }],
  ["behind the record's wake of the same run: covered by it", item(), { staleBehind: "run_1|stalled", rec: newerRec }, { ...skipStale("run_1|stalled"), cover: newerRec }],
  ["behind a record that covers another key already", item(), { staleBehind: "run_1|stalled", rec: { ...newerRec, covers: "x" } }, skipStale("run_1|stalled")],
  ["behind another wake than the record's", item(), { staleBehind: "run_2|completed", rec: newerRec }, skipStale("run_2|completed")],
  ["behind nothing", item(), {}, null],
]);

const dropped = (uncovered) => ({ event: "hold-pending-work", fields: { dropped: true }, fold: true, outcome: "delegated-pending", uncovered });
const unstartedNext = idle({ status: "cancelled", latestRunId: "run_2", latestRunStartedAt: null });
table("pending-work", [
  ["still held, the thread still on this completion", item(), { heldSeen: true, holding: true }, { event: "hold-pending-work", outcome: null }],
  ["the work ended, the thread still on this completion", item(), { heldSeen: true }, null],
  ["the thread moved on", item(), { heldSeen: true, current: idle({ status: "running", latestRunId: "run_2" }) }, dropped(false)],
  ["still held behind a follow-up stopped unstarted", item(), { heldSeen: true, holding: true, current: unstartedNext }, dropped(true)],
  ["the work ended, the run right after stopped unstarted", item(), { heldSeen: true, current: unstartedNext }, null],
  ["a later run stopped unstarted, not the next", item(), { heldSeen: true, current: { ...unstartedNext, latestRunId: "run_3" } }, dropped(true)],
  ["not seen held", item(), {}, null],
  ["a final wake", item({ final: true }), { heldSeen: true, holding: true }, null],
  ["the thread gone", item(), { heldSeen: true, current: undefined }, null],
]);

const queuedNext = idle({ status: "queued", latestRunId: "run_2", latestRunStartedAt: null });
const until = Date.parse(T) + 600_000;
table("queued", [
  ["a follow-up queued behind it", item(), { policy: { holdWhileQueued: true }, current: queuedNext }, { event: "hold-queued", once: true, fields: { until: new Date(until).toISOString() }, outcome: null, hold: { until } }],
  ["past a stall window after its end", item({ payload: { at: "2026-11-20T11:00:00.000Z" } }), { policy: { holdWhileQueued: true }, current: queuedNext }, null],
  ["the bot doesn't hold", item(), { current: queuedNext }, null],
  ["the follow-up started", item(), { policy: { holdWhileQueued: true }, current: { ...queuedNext, latestRunStartedAt: LATER } }, null],
  ["something running", item(), { policy: { holdWhileQueued: true }, current: { ...queuedNext, activeRunId: "run_2" } }, null],
  ["the queued run is its own", item(), { policy: { holdWhileQueued: true }, current: { ...queuedNext, latestRunId: "run_1" } }, null],
  ["a final wake", item({ final: true }), { policy: { holdWhileQueued: true }, current: queuedNext }, null],
  ["a release", item({ groupRelease: true }), { policy: { holdWhileQueued: true }, current: queuedNext }, null],
  ["not a completed", item({ key: "failed:run_1", payload: { status: "failed" } }), { policy: { holdWhileQueued: true }, current: queuedNext }, null],
]);

const stall = item({ key: "stalled:run_1", payload: { status: "stalled" } });
const movedOn = (now) => ({ event: "skip-moved-on", once: true, fields: { now }, fold: true, outcome: null });
table("moved-on", [
  ["a run end, the thread busy again", item(), { current: idle({ status: "running", activeRunId: "run_2" }) }, movedOn("running")],
  ["a run end no longer the thread's state", item(), { derivedKey: "completed:run_2" }, movedOn("completed")],
  ["a run end still the thread's state", item(), {}, null],
  ["a run end with a follow-up only queued", item(), { current: idle({ status: "queued", latestRunStartedAt: null }) }, null],
  ["a final wake", item({ final: true }), { derivedKey: "completed:run_2" }, null],
  ["a run end looked up behind a newer run", item({ hiddenEnd: true }), { derivedKey: "completed:run_2" }, null],
  ["a group release its group keeps settled", item({ groupRelease: true }), { derivedKey: "completed:run_2", keepsSettled: true }, null],
  ["a stall no longer the thread's state: logged with its status now, not folded", stall, { derivedKey: "completed:run_1" }, { event: "skip-stalled-moved-on", fields: { status: "completed" }, outcome: null }],
  ["a worktree stall, a new run started", item({ key: "stalled:run_1", worktreeStall: true, payload: { status: "stalled" } }), { current: idle({ latestRunId: "run_2" }) }, { event: "skip-stalled-moved-on", fields: { status: "completed" }, outcome: null }],
  ["a worktree stall, the same run", item({ key: "stalled:run_1", worktreeStall: true, payload: { status: "stalled" } }), { derivedKey: "completed:run_1" }, null],
  ["an unwoken stall still due", item({ key: "stalled:run_1", unwoken: true, payload: { status: "stalled" } }), { derivedKey: "completed:run_1" }, null],
  ["an unwoken stall no longer due", item({ key: "stalled:run_1", unwoken: true, payload: { status: "stalled" } }), { derivedKey: "completed:run_1", unwokenStallKey: undefined }, { event: "skip-stalled-moved-on", fields: { status: "completed" }, outcome: null }],
  ["not a run end or stall", question, { derivedKey: "x" }, null],
  ["the thread gone", item(), { current: undefined }, null],
]);

table("pause-pending", [
  ["a run end the pause took over", item(), { pauseHeld: true }, { event: "skip-pause-pending", outcome: null }],
  ["a limit stop (a failed end)", item({ key: "limit:run_1", payload: { status: "limit" } }), { pauseHeld: true }, { event: "skip-pause-pending", outcome: null }],
  ["the pause wake itself", item({ key: "paused-low-usage:run_1", payload: { status: "paused-low-usage" } }), { pauseHeld: true }, null],
  ["not a run end", stall, { pauseHeld: true }, null],
  ["no pause", item(), {}, null],
]);

const jobs = item({ key: "job-running:run_1#1", runId: "run_1", payload: { status: "job-running" } });
table("jobs-ended", [
  ["a job-running wake, its jobs ended", jobs, { jobHoldActive: false }, { event: "skip-jobs-ended", outcome: null }],
  ["its jobs still run", jobs, {}, null],
  ["not a job-running wake", item(), { jobHoldActive: false }, null],
]);

table("taken-over", [
  ["the user stepped in", item(), { takenOver: true }, { event: "skip-paused", once: true, outcome: "paused" }],
  ["takeover off", item(), { takenOver: true, takeoverOn: false }, null],
  ["nobody stepped in", item(), {}, null],
]);

table("snoozed", [
  ["snoozed", item(), { snoozed: true }, { event: "skip-snoozed", once: true, outcome: "paused" }],
  ["not snoozed", item(), {}, null],
]);

table("checking", [
  ["a user message being checked", item(), { checking: true }, { event: "skip-checking", once: true, outcome: null }],
  ["takeover off", item(), { checking: true, takeoverOn: false }, null],
  ["nothing being checked", item(), {}, null],
]);

table("bot-has-it", [
  ["the bot waits on the thread", item(), { botHas: "waiting" }, { event: null, outcome: null, hold: { botWait: true } }],
  ["its wait returned this state", item(), { botHas: "seen" }, { event: "skip-seen-by-bot", outcome: "seen-by-bot" }],
  ["a delegated helper's request, which the wait doesn't watch", item({ key: "approval:req_1", payload: { status: "approval-pending", helper: { threadId: "th_h" } } }), { botHas: "waiting" }, null],
  ["no wait", item(), {}, null],
]);

table("jobs-held", [
  ["held for background jobs", item(), { heldForJobs: true }, { event: null, outcome: null }],
  ["not held", item(), {}, null],
]);

table("earlier-run-jobs", [
  ["still looking", item(), { earlierRunJobs: "wait" }, { event: null, outcome: null }],
  ["an earlier run's jobs still run", item(), { earlierRunJobs: "drop" }, { event: "hold-background-jobs", fields: { dropped: true }, fold: true, outcome: "jobs-pending" }],
  ["none", item(), {}, null],
]);

const absorbed = { event: "skip-absorbed", outcome: null };
const told = { key: "completed:run_1", status: "completed", outcome: "notified" };
table("absorbed", [
  ["handed back meanwhile", item(), { handedBack: true }, absorbed],
  ["a record that woke the bot covers it", item(), { rec: told }, absorbed],
  ["a failed delivery's record covers it", item(), { rec: { ...told, outcome: "failed" } }, null],
  ["a record of another run", item(), { rec: { ...told, key: "completed:run_2" } }, null],
  ["an overdue notice over its own folded record", item({ overdue: true }), { rec: { ...told, outcome: "folded" } }, null],
  ["a group release over its own hold", item({ groupRelease: true }), { rec: { ...told, outcome: "group-held" } }, null],
  ["a pool release over its own hold", item({ poolRelease: true }), { rec: { ...told, outcome: "pool-held" } }, null],
  ["a cap release over its own hold", item({ capRelease: true }), { rec: { ...told, outcome: "cap-held" } }, null],
  ["a final wake whose end the bot heard of", item({ final: true }), { heard: true }, absorbed],
  ["a final wake not heard of, whatever is recorded", item({ final: true }), { rec: told }, null],
  ["an unwoken stall no longer due", item({ key: "stalled:run_1", unwoken: true, payload: { status: "stalled" } }), { unwokenStallKey: undefined }, absorbed],
  ["an unwoken stall still due", item({ key: "stalled:run_1", unwoken: true, payload: { status: "stalled" } }), {}, null],
  ["a worktree stall a record covers: only the handback counts", item({ key: "stalled:run_1", worktreeStall: true, payload: { status: "stalled" } }), { rec: told }, null],
  ["a worktree stall handed back", item({ key: "stalled:run_1", worktreeStall: true, payload: { status: "stalled" } }), { handedBack: true }, absorbed],
  ["nothing meanwhile", item(), {}, null],
]);

describe("firstGate", () => {
  it("lets on a wake no gate stops, before and right before the POST", () => {
    assert.equal(firstGate(item(), view(item())), null);
    assert.equal(firstGate(item(), view(item()), { atSend: true }), null);
  });

  it("returns the first gate that stops the wake, with its name, and asks no gate after it", () => {
    const it0 = item();
    const v = view(it0, { snoozed: true, heldForJobs: true });
    let asked = false;
    v.heldForJobs = () => {
      asked = true;
      return true;
    };
    assert.deepEqual(firstGate(it0, v), { gate: "snoozed", event: "skip-snoozed", once: true, outcome: "paused" });
    assert.equal(asked, false, "a gate after the one that stopped the wake reads nothing (the jobs scan isn't started)");
  });

  it("asks the atSend gates only right before the POST", () => {
    assert.equal(firstGate(item(), view(item(), { handedBack: true })), null);
    assert.deepEqual(firstGate(item(), view(item(), { handedBack: true }), { atSend: true }), { gate: "absorbed", event: "skip-absorbed", outcome: null });
    assert.deepEqual(
      GATES.filter((g) => g.atSend).map((g) => g.name),
      ["absorbed"],
    );
  });
});
