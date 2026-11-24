import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWokenLedger } from "../lib/watcher/core/woken.js";
import { WOKEN_PER_THREAD_MAX } from "../lib/watcher/core/constants.js";
import { ordinalOf } from "../lib/watcher/core/runs.js";

// The wake ledger (lib/watcher/core/woken.js) on its own: what it keeps per thread, its caps, and what it says the bot
// was told. The watcher core's own tests (watcher-single-wake, watcher-wake-spam, …) cover it through delivery.

const at = (min) => new Date(Date.parse("2026-10-21T08:00:00.000Z") + min * 60_000).toISOString();

/** A ledger over `state` (a fresh one unless given): a restart is a second ledger over the same state. */
function ledger(state = { threads: {} }, { readSent } = {}) {
  let persists = 0;
  const ctx = {
    deps: readSent ? { readSent } : {},
    state,
    schedulePersist: () => persists++,
    runOrdinal: ordinalOf,
    folds: { forWake: () => [] },
  };
  return { woken: createWokenLedger(ctx), state, persists: () => persists };
}

describe("wake ledger: what it keeps", () => {
  it("caps each thread at 32 wakes, dropping the oldest first, and keeps other threads apart", () => {
    assert.equal(WOKEN_PER_THREAD_MAX, 32);
    const { woken, state } = ledger();
    for (let i = 1; i <= 40; i++) woken.noteWoken("th_1", `completed:run_${i}`, "completed", at(i), { status: "completed", at: at(i) });
    woken.noteWoken("th_2", "completed:run_1", "completed", at(1), { status: "completed", at: at(1) });
    assert.equal(Object.keys(state.woken.th_1).length, 32);
    for (let i = 1; i <= 8; i++) assert.equal(woken.wasWoken("th_1", `completed:run_${i}`, "completed"), null, `run_${i} dropped`);
    for (let i = 9; i <= 40; i++) assert.ok(woken.wasWoken("th_1", `completed:run_${i}`, "completed"), `run_${i} kept`);
    assert.ok(woken.wasWoken("th_2", "completed:run_1", "completed"));
  });

  it("a wake noted again counts as the newest, so it outlives the ones noted since", () => {
    const { woken } = ledger();
    for (let i = 1; i <= 32; i++) woken.noteWoken("th_1", `completed:run_${i}`, "completed", at(i), {});
    woken.noteWoken("th_1", "completed:run_1", "completed", at(50), {});
    woken.noteWoken("th_1", "completed:run_33", "completed", at(51), {});
    assert.equal(woken.wasWoken("th_1", "completed:run_1", "completed").sentAt, at(50));
    assert.equal(woken.wasWoken("th_1", "completed:run_2", "completed"), null);
  });

  it("is kept in the state, so a restart over it still knows every wake that went out", () => {
    const first = ledger();
    first.woken.noteWoken("th_1", "completed:run_1", "completed", at(1), { status: "completed", at: at(0) });
    assert.ok(first.persists() > 0, "the note is persisted");
    const restarted = ledger(first.state);
    assert.deepEqual(restarted.woken.wasWoken("th_1", "completed:run_1", "completed"), { sentAt: at(1), resends: 0, at: at(0) });
    assert.equal(restarted.woken.wasWoken("th_1", "completed:run_1", "failed"), null, "another status of the run is another wake");
  });

  it("notes the other approvals an approval wake listed, and a re-send's count", () => {
    const { woken } = ledger();
    const payload = { status: "approval-pending", at: at(1), approvals: [{ requestId: "r1" }, { requestId: "r2", answerable: false }] };
    woken.noteWoken("th_1", "approval:r1", "approval-pending", at(1), payload);
    assert.equal(woken.wasWoken("th_1", "approval:r2", "approval-pending").listedIn, "approval:r1");
    assert.equal(woken.wasWoken("th_1", "approval:r2", "approval-pending").userOnly, true);
    woken.noteResends("th_1", "approval:r1", "approval-pending", 2);
    woken.noteResends("th_1", "approval:r1", "approval-pending", 1);
    assert.equal(woken.wasWoken("th_1", "approval:r1", "approval-pending").resends, 2, "a count never goes back");
  });

  it("hands a thread's entries to a settled record and takes them back, never over the thread's own", () => {
    const { woken } = ledger();
    woken.noteWoken("th_1", "completed:run_1", "completed", at(1), {});
    const entries = woken.entriesOf("th_1");
    const other = { "run_9|completed": { sentAt: at(9), resends: 0 } };
    woken.adopt("th_1", other);
    assert.equal(woken.entriesOf("th_1"), entries, "the thread's own entries stay");
    woken.unadopt("th_1", other);
    assert.equal(woken.entriesOf("th_1"), entries, "only the adopted entries are dropped");
    woken.adopt("th_2", other);
    assert.equal(woken.entriesOf("th_2"), other);
    woken.unadopt("th_2", other);
    assert.equal(woken.entriesOf("th_2"), undefined);
  });
});

describe("wake ledger: failed delivery rounds", () => {
  it("counts per wake, clears at zero, caps each thread at 32 and drops threads that are gone", () => {
    const { woken } = ledger();
    woken.setRoundsFailed("th_1", "completed:run_1", 2);
    assert.equal(woken.roundsFailed("th_1", "completed:run_1"), 2);
    assert.equal(woken.roundsFailed("th_1", "completed:run_2"), 0);
    woken.setRoundsFailed("th_1", "completed:run_1", 0);
    assert.equal(woken.roundsFailed("th_1", "completed:run_1"), 0);
    for (let i = 1; i <= 40; i++) woken.setRoundsFailed("th_1", `completed:run_${i}`, 1);
    assert.equal(woken.roundsFailed("th_1", "completed:run_8"), 0, "the oldest dropped past 32");
    assert.equal(woken.roundsFailed("th_1", "completed:run_9"), 1);
    woken.prune((id) => id === "th_1");
    assert.equal(woken.roundsFailed("th_1", "completed:run_40"), 0);
  });
});

describe("wake ledger: what the bot was told", () => {
  it("a run's end, a stall that stood for it, a pending-work stall and a pause", () => {
    const { woken } = ledger();
    assert.equal(woken.toldOfRun("th_1", "run_1"), false);
    woken.noteWoken("th_1", "stalled:run_1", "stalled", at(1), { status: "stalled", at: at(1), idleSince: at(0) });
    assert.equal(woken.toldOfRun("th_1", "run_1"), true, "a stall about the run told the bot of it");
    assert.equal(woken.toldOfRun("th_1", "run_1", true), false, "a pending-work stall is not the run's end");
    assert.equal(woken.toldByUnwokenStall("th_1", "run_1"), false);
    woken.noteWoken("th_1", "stalled:run_2", "stalled", at(2), { status: "stalled", at: at(2), unwoken: true });
    assert.equal(woken.toldByUnwokenStall("th_1", "run_2"), true);
    assert.equal(woken.toldOfRun("th_1", "run_2", true), true, "an unwoken stall stands for the end");
    woken.noteWoken("th_1", "limit:run_3", "limit", at(3), { status: "limit" });
    assert.equal(woken.toldOfEnd("th_1", "failed:run_3"), true, "a limit wake is the failed end");
    woken.noteWoken("th_1", "paused-low-usage:run_4", "paused-low-usage", at(4), { status: "paused-low-usage" });
    assert.deepEqual(woken.runsWokenWith("th_1", "paused-low-usage"), ["run_4"]);
  });

  it("an end that came late behind a later wake of its run is stale; one before it is not", () => {
    const { woken } = ledger();
    woken.noteWoken("th_1", "failed:run_1", "failed", at(10), { status: "failed", at: at(10) });
    const late = { threadId: "th_1", key: "completed:run_1", payload: { status: "completed", at: at(5) } };
    assert.equal(woken.staleBehind(late), "run_1|failed");
    assert.equal(woken.staleBehind({ ...late, payload: { status: "completed", at: at(15) } }), null);
    assert.equal(woken.staleBehind({ ...late, final: true }), null, "a final wake is never stale");
  });

  it("a bot's --wait that returned the run's end told it, and an unreadable sent log tells nothing", () => {
    const seen = ledger(undefined, { readSent: () => ({ seen: new Map([["m1", ["completed:run_1"]]]) }) });
    assert.equal(seen.woken.toldOfRun("th_1", "run_1"), true);
    const broken = ledger(undefined, {
      readSent: () => {
        throw new Error("unreadable");
      },
    });
    assert.equal(broken.woken.toldOfRun("th_1", "run_1"), false);
  });
});
