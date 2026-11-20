// `stop` ends a run that is going (T3: interrupt, then detach), and a failed or stalled wake for a run the bot stopped or
// settled after it started says so (`stoppedOnPurpose`, `next: stopped-on-purpose: …`) instead of suggesting a retry.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stopThreadProviderSessions } from "../lib/backend/t3/thread-control.js";
import { CAPABILITIES, registerBackend } from "../lib/backend/index.js";
import { run as runStop } from "../lib/cli/commands/stop.js";
import { getThread, markReopened, markStoppedByBot, trackedThreads, unsettleThreads, settleThreads, upsertThread } from "../lib/state/thread-store.js";
import { stoppedOnPurpose } from "../lib/watcher/core/wake-blocks.js";
import { nextHint, readReason, wakeHints } from "../lib/wake/hints.js";
import { withHome } from "./cli-env.js";
import { BOT_ID } from "./fixtures.js";

/** T3 over a fake WebSocket: answers projection reads with `projection` and records dispatches; `refuse(cmd)` fails one. */
function fakeT3({ projection, refuse = () => false }) {
  const log = { dispatched: [] };
  class FakeWs {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let exit = { _tag: "Success", value: undefined };
      if (msg.tag === "orchestration.getThreadProjection") exit.value = projection;
      else if (msg.tag === "orchestration.dispatchCommand") {
        log.dispatched.push(msg.payload);
        exit = refuse(msg.payload) ? { _tag: "Failure", cause: { message: `Run ${msg.payload.runId} cannot be interrupted.` } } : { _tag: "Success", value: { sequence: 7 } };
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

describe("stop on T3", () => {
  it("interrupts the run that is going before it detaches the provider sessions, and says so", async () => {
    const { log, deps } = fakeT3({ projection: runningThread });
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
    const { log, deps } = fakeT3({ projection: { runs: [{ id: "r1", status: "completed" }], providerSessions: SESSIONS } });
    const out = await stopThreadProviderSessions("tok", "th_1", deps);
    assert.deepEqual(log.dispatched.map((c) => c.type), ["provider-session.detach", "provider-session.detach"]);
    assert.equal(out.interrupted, false);
    assert.equal(out.runId, undefined);
  });

  it("an interrupt T3 refuses: still detaches, and reports the run as still going with a pointer to interrupt", async () => {
    const { log, deps } = fakeT3({ projection: runningThread, refuse: (c) => c.type === "run.interrupt" });
    const out = await stopThreadProviderSessions("tok", "th_1", deps);
    assert.deepEqual(log.dispatched.map((c) => c.type), ["run.interrupt", "provider-session.detach", "provider-session.detach"]);
    assert.equal(out.interrupted, false);
    assert.equal(out.runActive, true);
    assert.equal(out.runId, "r2");
    assert.match(out.interruptError, /cannot be interrupted/);
    assert.match(out.note, /grokbot-dispatcher interrupt --bot <id> --thread th_1/);
  });
});

describe("the stop mark in the thread store", () => {
  const dir = () => {
    const d = path.join(mkdtempSync(path.join(tmpdir(), "gd-stop-")), "data");
    mkdirSync(d, { recursive: true });
    return d;
  };

  it("is set by markStoppedByBot, carried to the watcher, and goes when the bot reopens the thread", () => {
    const deps = { dir: dir(), now: () => Date.parse("2026-11-20T10:00:00.000Z") };
    upsertThread({ bot: "CoreBot", threadId: "th_1", title: "work" }, deps);
    assert.equal(markStoppedByBot("th_1", deps), true);
    assert.equal(markStoppedByBot("th_none", deps), false, "a thread the store doesn't have");
    assert.equal(getThread("th_1", deps).botStoppedAt, "2026-11-20T10:00:00.000Z");
    assert.equal(trackedThreads(deps).find((t) => t.threadId === "th_1").botStoppedAt, "2026-11-20T10:00:00.000Z");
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
  const stops = [];
  const groups = { control: { stop: (threadId) => (stops.push(threadId), { interrupted: true, runId: "r9" }) } };
  const backend = { name: "fakestop", connect: async () => ({}) };
  for (const group of ["threads", "turns", "models", "organize", "control"]) {
    backend[group] = Object.fromEntries(CAPABILITIES[group].map((m) => [m, async (_s, ...args) => groups[group]?.[m]?.(...args) ?? {}]));
  }
  backend.threads.owns = (_s, id) => String(id).startsWith("fakestop_");
  backend.threads.resolveId = async (_s, raw) => raw;
  let unregister;
  before(() => {
    unregister = registerBackend(backend);
  });
  after(() => unregister());

  it("passes on what the backend did and notes the stop in the thread store", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-stop-cli-"));
    mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
    await withHome(home, async () => {
      upsertThread({ bot: BOT_ID, threadId: "fakestop_1", backend: "fakestop", title: "work" });
      const out = await runStop({ values: { bot: BOT_ID, thread: "fakestop_1" }, flags: {} });
      assert.deepEqual(stops, ["fakestop_1"]);
      assert.equal(out.ok, true);
      assert.equal(out.interrupted, true);
      assert.equal(out.runId, "r9");
      assert.equal(typeof getThread("fakestop_1").botStoppedAt, "string");
    });
  });
});

describe("stoppedOnPurpose", () => {
  const live = { latestRunStartedAt: "2026-11-20T10:00:00.000Z" };

  it("marks a failed, interrupted, cancelled or stalled wake whose run started before the bot's stop or settle", () => {
    for (const status of ["failed", "interrupted", "cancelled", "stalled"]) {
      assert.deepEqual(stoppedOnPurpose({ status }, live, { stoppedAt: "2026-11-20T10:01:00.000Z" }), { stoppedOnPurpose: { by: "stop", at: "2026-11-20T10:01:00.000Z" } }, status);
    }
    // The later mark wins.
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, { stoppedAt: "2026-11-20T10:01:00.000Z", settledAt: "2026-11-20T10:02:00.000Z" }), {
      stoppedOnPurpose: { by: "settle", at: "2026-11-20T10:02:00.000Z" },
    });
  });

  it("leaves alone a run started after the mark, other statuses, and a thread with no mark or no known start", () => {
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, { stoppedAt: "2026-11-20T09:59:00.000Z" }), {}, "the bot sent again after its stop");
    assert.deepEqual(stoppedOnPurpose({ status: "completed" }, live, { stoppedAt: "2026-11-20T10:01:00.000Z" }), {});
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, live, undefined), {});
    assert.deepEqual(stoppedOnPurpose({ status: "failed" }, {}, { stoppedAt: "2026-11-20T10:01:00.000Z" }), {});
  });
});

describe("the hint of a wake stopped on purpose", () => {
  it("says the thread was stopped or settled on purpose, never retry; its own end needs no read", () => {
    const failed = { status: "failed", result: { lastMessage: null, error: null } };
    assert.equal(nextHint(failed), "failed: inspect");
    assert.equal(readReason(failed), "no-final-message");
    const stopped = { ...failed, stoppedOnPurpose: { by: "stop", at: "2026-11-20T10:01:00.000Z" } };
    assert.deepEqual(wakeHints(stopped), { readNeeded: false, next: "stopped-on-purpose: you stopped this thread while the run was going; don't resend" });
    const settled = { status: "stalled", stoppedOnPurpose: { by: "settle", at: "2026-11-20T10:01:00.000Z" } };
    assert.match(nextHint(settled), /^stopped-on-purpose: you settled this thread/);
    // An earlier turn folded in that needs a read still asks for one.
    assert.equal(readReason({ ...stopped, foldedEnds: [{ status: "failed", runId: "r0" }] }), "earlier-turns-folded");
  });
});
