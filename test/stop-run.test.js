// `stop` ends a run that is going (T3: interrupt, then detach), and a failed or stalled wake for a run the bot stopped or
// settled while it was going says so (`stoppedOnPurpose`, `next: stopped-on-purpose: …`) instead of suggesting a retry.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stopThreadProviderSessions } from "../lib/backend/t3/thread-control.js";
import { CAPABILITIES, registerBackend } from "../lib/backend/index.js";
import { run as runStop } from "../lib/cli/commands/stop.js";
import { getThread, markReopened, markStoppedByBot, trackedThreads, unsettleThreads, settleThreads, upsertThread } from "../lib/state/thread-store.js";
import { stoppedOnPurpose } from "../lib/watcher/core/wake-blocks.js";
import { nextHint, readReason, wakeHints } from "../lib/wake/hints.js";
import { withHome } from "./cli-env.js";
import { removeAtEnd, tempHome } from "./helpers/temp.js";
import { gitIn, makeRepos } from "./repo-helpers.js";
import { BOT_ID } from "./fixtures.js";

/**
 * T3 over a fake WebSocket: answers projection reads from `projections` (the last one repeats) and records dispatches;
 * `refuse(cmd)` fails a dispatch.
 */
function fakeT3({ projections, refuse = () => false }) {
  const log = { dispatched: [] };
  const queue = [...projections];
  class FakeWs {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let exit = { _tag: "Success", value: undefined };
      if (msg.tag === "orchestration.getThreadProjection") exit.value = queue.length > 1 ? queue.shift() : queue[0];
      else if (msg.tag === "orchestration.dispatchCommand") {
        log.dispatched.push(msg.payload);
        exit = refuse(msg.payload) ? { _tag: "Failure", cause: { message: `Command ${msg.payload.type} refused.` } } : { _tag: "Success", value: { sequence: 7 } };
      } else throw new Error(`unexpected rpc ${msg.tag}`);
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: msg.id, exit }) }), 0);
    }
    close() {}
  }
  const deps = {
    WebSocket: FakeWs,
    serverRuntime: { baseUrl: "http://127.0.0.1:3773" },
    fetch: async () => ({ ok: true, json: async () => ({ ticket: "t" }) }),
  };
  return { log, deps };
}

const SESSIONS = [{ id: "ps_1" }, { id: "ps_2" }];
const runningThread = { runs: [{ id: "r1", status: "completed" }, { id: "r2", status: "running" }], providerSessions: SESSIONS };
const endedThread = { runs: [{ id: "r1", status: "completed" }, { id: "r2", status: "completed" }], providerSessions: SESSIONS };

describe("stop on T3", () => {
  it("interrupts the run that is going before it detaches the provider sessions, and says so", async () => {
    const { log, deps } = fakeT3({ projections: [runningThread] });
    const out = await stopThreadProviderSessions("tok", "th_1", deps);
    assert.deepEqual(log.dispatched.map((c) => [c.type, c.runId ?? c.providerSessionId]), [
      ["run.interrupt", "r2"],
      ["provider-session.detach", "ps_1"],
      ["provider-session.detach", "ps_2"],
    ]);
    assert.equal(out.interrupted, true);
    assert.equal(out.runId, "r2");
    assert.equal(out.detachedSessions, 2);
    assert.equal(out.runActive, undefined);
  });

  it("with no run going only detaches", async () => {
    const { log, deps } = fakeT3({ projections: [endedThread] });
    const out = await stopThreadProviderSessions("tok", "th_1", deps);
    assert.deepEqual(log.dispatched.map((c) => c.type), ["provider-session.detach", "provider-session.detach"]);
    assert.equal(out.interrupted, false);
    assert.equal(out.runId, undefined);
  });

  it("an interrupt T3 refuses while the run still goes: detaches nothing (that would leave it to fail by itself) and points to interrupt", async () => {
    const { log, deps } = fakeT3({ projections: [runningThread], refuse: (c) => c.type === "run.interrupt" });
    const out = await stopThreadProviderSessions("tok", "th_1", deps);
    assert.deepEqual(log.dispatched.map((c) => c.type), ["run.interrupt"]);
    assert.deepEqual([out.interrupted, out.runActive, out.runId, out.detachedSessions], [false, true, "r2", 0]);
    assert.match(out.interruptError, /refused/);
    assert.match(out.note, /nothing was detached; end it with: grokbot-dispatcher interrupt --bot <id> --thread th_1/);
  });

  it("an interrupt refused because the run ended meanwhile: says it ended, and detaches", async () => {
    const { log, deps } = fakeT3({ projections: [runningThread, endedThread], refuse: (c) => c.type === "run.interrupt" });
    const out = await stopThreadProviderSessions("tok", "th_1", deps);
    assert.deepEqual([out.interrupted, out.runEnded, out.runActive, out.note, out.detachedSessions], [false, true, undefined, undefined, 2]);
    assert.deepEqual(log.dispatched.map((c) => c.type), ["run.interrupt", "provider-session.detach", "provider-session.detach"]);
  });

  it("an interrupt refused while a queued follow-up started meanwhile: that run is going, so nothing is detached", async () => {
    const next = { runs: [...endedThread.runs, { id: "r3", status: "running" }], providerSessions: SESSIONS };
    const { log, deps } = fakeT3({ projections: [runningThread, next], refuse: (c) => c.type === "run.interrupt" });
    const out = await stopThreadProviderSessions("tok", "th_1", deps);
    assert.deepEqual([out.runActive, out.runId, out.runEnded, out.detachedSessions], [true, "r3", undefined, 0]);
    assert.deepEqual(log.dispatched.map((c) => c.type), ["run.interrupt"]);
  });

  it("holds a follow-up queued behind the stopped run, as interrupt does", async () => {
    const { log, deps } = fakeT3({ projections: [runningThread] });
    await stopThreadProviderSessions("tok", "th_1", deps);
    assert.equal(log.dispatched[0].holdQueue, true);
  });

  it("a thread with no provider sessions keeps the interrupt's sequence", async () => {
    const { deps } = fakeT3({ projections: [{ ...runningThread, providerSessions: [] }] });
    const out = await stopThreadProviderSessions("tok", "th_1", deps);
    assert.deepEqual([out.interrupted, out.detachedSessions, out.sequence], [true, 0, 7]);
  });

  it("a detach that fails after the interrupt landed says the run was ended all the same", async () => {
    const { deps } = fakeT3({ projections: [runningThread], refuse: (c) => c.type === "provider-session.detach" });
    await assert.rejects(stopThreadProviderSessions("tok", "th_1", deps), (e) => e.stopInterrupted === true);
    // The interrupt's answer lost, but the run did end: the same.
    const lost = fakeT3({ projections: [runningThread, endedThread], refuse: (c) => c.type === "run.interrupt" || c.type === "provider-session.detach" });
    await assert.rejects(stopThreadProviderSessions("tok", "th_1", lost.deps), (e) => e.stopInterrupted === true);
    const idle = fakeT3({ projections: [endedThread], refuse: (c) => c.type === "provider-session.detach" });
    await assert.rejects(stopThreadProviderSessions("tok", "th_1", idle.deps), (e) => e.stopInterrupted === undefined);
  });
});

describe("the stop mark in the thread store", () => {
  const dir = () => {
    const d = path.join(mkdtempSync(path.join(tmpdir(), "gd-stop-")), "data");
    mkdirSync(d, { recursive: true });
    return d;
  };

  it("is set by markStoppedByBot, carried to the watcher, put back or taken off on request, and goes when the bot reopens the thread", () => {
    const deps = { dir: dir(), now: () => Date.parse("2026-11-20T10:00:00.000Z") };
    upsertThread({ bot: "CoreBot", threadId: "th_1", title: "work" }, deps);
    assert.equal(markStoppedByBot("th_1", deps), true);
    assert.equal(markStoppedByBot("th_none", deps), false, "a thread the store doesn't have");
    assert.equal(getThread("th_1", deps).botStoppedAt, "2026-11-20T10:00:00.000Z");
    assert.equal(trackedThreads(deps).find((t) => t.threadId === "th_1").botStoppedAt, "2026-11-20T10:00:00.000Z");
    markStoppedByBot("th_1", deps, "2026-11-19T09:00:00.000Z");
    assert.equal(getThread("th_1", deps).botStoppedAt, "2026-11-19T09:00:00.000Z");
    markStoppedByBot("th_1", deps, false);
    assert.equal(getThread("th_1", deps).botStoppedAt, undefined);
    markStoppedByBot("th_1", deps);
    markReopened("th_1", deps);
    assert.equal(getThread("th_1", deps).botStoppedAt, undefined);
  });

  it("goes when a settled thread moves back to Active", () => {
    const deps = { dir: dir() };
    upsertThread({ bot: "CoreBot", threadId: "th_1", title: "work" }, deps);
    markStoppedByBot("th_1", deps);
    settleThreads([{ threadId: "th_1" }], deps);
    assert.equal(typeof getThread("th_1", deps).botStoppedAt, "string", "kept while Settled");
    unsettleThreads(["th_1"], deps);
    assert.equal(getThread("th_1", deps).botStoppedAt, undefined);
  });
});

describe("the stop command", () => {
  /** What the fake backend's stop does; it records the thread's mark as the backend saw it. */
  let stopImpl;
  const seen = [];
  const backend = { name: "fakestop", connect: async () => ({}) };
  for (const group of ["threads", "turns", "models", "organize", "control"]) backend[group] = Object.fromEntries(CAPABILITIES[group].map((m) => [m, async () => ({})]));
  backend.control.stop = async (_s, threadId) => {
    seen.push(getThread(threadId)?.botStoppedAt ?? null);
    return stopImpl(threadId);
  };
  backend.threads.owns = (_s, id) => String(id).startsWith("fakestop_");
  backend.threads.resolveId = async (_s, raw) => raw;
  let unregister;
  before(() => {
    unregister = registerBackend(backend);
  });
  after(() => unregister());
  beforeEach(() => {
    seen.length = 0;
  });

  const home = () => tempHome("gd-stop-cli-");
  const stop = (bot, flags = {}) => runStop({ values: { bot, thread: "fakestop_1" }, flags });

  it("notes the stop on the bot's own thread before the backend ends the run, and passes on what it did", async () => {
    stopImpl = () => ({ interrupted: true, runId: "r9" });
    await withHome(home(), async () => {
      upsertThread({ bot: BOT_ID, threadId: "fakestop_1", backend: "fakestop", title: "work" });
      const out = await stop(BOT_ID);
      assert.deepEqual([out.ok, out.interrupted, out.runId], [true, true, "r9"]);
      assert.equal(typeof seen[0], "string", "marked before the backend's stop, so the run's end can't beat it to the watcher");
      assert.equal(getThread("fakestop_1").botStoppedAt, seen[0]);
    });
  });

  it("saves what the thread's worktree holds uncommitted before the backend ends the run", async () => {
    const r = makeRepos();
    removeAtEnd(r.root);
    writeFileSync(path.join(r.wt, "draft.txt"), "half done\n");
    let savedFirst = null;
    stopImpl = () => {
      savedFirst = gitIn(r.app, "for-each-ref", "refs/grokbot-dispatcher/saved") !== "";
      return { interrupted: true, runId: "r9" };
    };
    await withHome(home(), async () => {
      upsertThread({ bot: BOT_ID, threadId: "fakestop_1", backend: "fakestop", title: "work", worktreePath: r.wt });
      const out = await stop(BOT_ID);
      assert.equal(savedFirst, true);
      assert.deepEqual([out.savedWork.branch, out.savedWork.reason], ["feature", "stop"]);
      assert.equal(gitIn(r.app, "cat-file", "-p", `${out.savedWork.ref}/work:draft.txt`), "half done");
      assert.equal(gitIn(r.wt, "status", "--porcelain"), "?? draft.txt");
    });
  });

  it("another bot's stop (--any-thread) is not noted: it says nothing of what the thread's own bot wants", async () => {
    stopImpl = () => ({ interrupted: true, runId: "r9" });
    await withHome(home(), async () => {
      upsertThread({ bot: "GuideBot", threadId: "fakestop_1", backend: "fakestop", title: "work" });
      const out = await stop(BOT_ID, { "any-thread": true });
      assert.equal(out.ok, true);
      assert.equal(getThread("fakestop_1").botStoppedAt, undefined);
    });
  });

  it("a stop that left the run going, or failed, puts the mark back as it was", async () => {
    await withHome(home(), async () => {
      upsertThread({ bot: BOT_ID, threadId: "fakestop_1", backend: "fakestop", title: "work" });
      markStoppedByBot("fakestop_1", {}, "2026-11-19T09:00:00.000Z");
      stopImpl = () => ({ interrupted: false, runId: "r9", runActive: true });
      const out = await stop(BOT_ID);
      assert.equal(out.runActive, true);
      assert.equal(getThread("fakestop_1").botStoppedAt, "2026-11-19T09:00:00.000Z");
      markStoppedByBot("fakestop_1", {}, false);
      stopImpl = () => {
        throw new Error("unreachable");
      };
      await assert.rejects(stop(BOT_ID), /unreachable/);
      assert.equal(getThread("fakestop_1").botStoppedAt, undefined);
      // Failed after the run was ended: the mark stays.
      stopImpl = () => {
        throw Object.assign(new Error("detach failed"), { stopInterrupted: true });
      };
      await assert.rejects(stop(BOT_ID), /detach failed/);
      assert.equal(typeof getThread("fakestop_1").botStoppedAt, "string");
    });
  });
});

describe("stoppedOnPurpose", () => {
  const live = { latestRunId: "r2", latestRunStartedAt: "2026-11-20T10:00:00.000Z", latestRunCompletedAt: "2026-11-20T10:05:00.000Z" };
  const mark = (stoppedAt, settledAt) => ({ stoppedAt, settledAt });

  it("marks a failed, interrupted, cancelled or stalled wake of the latest run when the bot stopped or settled it while it went", () => {
    for (const status of ["failed", "interrupted", "cancelled", "stalled"]) {
      assert.deepEqual(stoppedOnPurpose({ status }, live, mark("2026-11-20T10:01:00.000Z"), "r2"), { stoppedOnPurpose: { by: "stop", at: "2026-11-20T10:01:00.000Z" } }, status);
    }
    // The later mark wins.
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, mark("2026-11-20T10:01:00.000Z", "2026-11-20T10:02:00.000Z"), "r2"), {
      stoppedOnPurpose: { by: "settle", at: "2026-11-20T10:02:00.000Z" },
    });
  });

  it("leaves alone an earlier run's wake, a mark from before the run or after it ended, other statuses, and missing data", () => {
    const during = mark("2026-11-20T10:01:00.000Z");
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, during, "r1"), {}, "a wake about an earlier run than the one stopped");
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, during, null), {}, "no run named");
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, mark("2026-11-20T09:59:00.000Z"), "r2"), {}, "the bot sent again after its stop");
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, mark(undefined, "2026-11-20T10:06:00.000Z"), "r2"), {}, "settled after the failure was over");
    assert.deepEqual(stoppedOnPurpose({ status: "stalled" }, live, mark("2026-11-20T10:06:00.000Z"), "r2"), {}, "a stall of a run that was over when the bot stopped it: its stop did nothing to it");
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, { ...live, latestRunCompletedAt: null }, during, "r2"), {}, "no known end");
    assert.deepEqual(stoppedOnPurpose({ status: "completed" }, live, during, "r2"), {});
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, undefined, "r2"), {});
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, { latestRunId: "r2" }, during, "r2"), {}, "no known start");
  });
});

describe("the hint of a wake stopped on purpose", () => {
  it("says the thread was stopped or settled on purpose, never retry; its own end needs no read", () => {
    const failed = { status: "failed", result: { lastMessage: null, error: null } };
    assert.equal(nextHint(failed), "failed: inspect");
    assert.equal(readReason(failed), "no-final-message");
    const stopped = { ...failed, stoppedOnPurpose: { by: "stop", at: "2026-11-20T10:01:00.000Z" } };
    assert.deepEqual(wakeHints(stopped), { readNeeded: false, readNote: "Complete: this wake holds everything needed to act. No read is needed.", next: "stopped-on-purpose: you stopped this thread while the run was going; don't resend" });
    // A settle doesn't end a run: a run that failed after it still has its error to read and report.
    const settled = { ...failed, stoppedOnPurpose: { by: "settle", at: "2026-11-20T10:01:00.000Z" } };
    assert.deepEqual(wakeHints(settled), {
      readNeeded: true,
      readReason: "no-final-message",
      readNote: "Read the thread before acting (readReason: no-final-message).",
      next: "stopped-on-purpose: you settled this thread while the run was going; don't resend, report the outcome if it matters",
    });
    // An earlier turn folded in that needs a read still asks for one.
    assert.equal(readReason({ ...stopped, foldedEnds: [{ status: "failed", runId: "r0" }] }), "earlier-turns-folded");
  });
});
