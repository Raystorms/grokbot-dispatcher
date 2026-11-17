// snooze / unsnooze: T3's own snooze driven with no wake time, the commands' checks (own threads, settled threads,
// backends without one), the listings that show it, and the watcher holding a snoozed thread's wakes without
// replaying them after unsnooze.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CAPABILITIES, registerBackend } from "../lib/backend/index.js";
import { threadSummary } from "../lib/backend/t3/backend.js";
import { threadStatus } from "../lib/backend/t3/thread-read.js";
import { buildSnoozeCommand, buildUnsnoozeCommand } from "../lib/backend/t3/thread-manage.js";
import { isLimitSnooze, isSnoozed, isSnoozeHold, SNOOZE_INDEFINITE_UNTIL, snoozeFields } from "../lib/thread-snooze.js";
import { run as runSnooze } from "../lib/cli/commands/snooze.js";
import { run as runThreads } from "../lib/cli/commands/threads.js";
import { liveFields } from "../lib/sessions/overview.js";
import { getThread, settleThreads, upsertThread } from "../lib/state/thread-store.js";
import { createWatcherCore, RESEND_FIRST_MS } from "../lib/watcher/core/index.js";
import { setLimitAutoResume } from "../lib/backend/t3/limits.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { BOT_ID, OTHER_BOT_ID } from "./fixtures.js";
import { withHome } from "./cli-env.js";

const T0 = "2026-11-01T07:00:00.000Z";
const AFTER = "2026-11-01T08:00:00.000Z";
const NOW = Date.parse(AFTER) + 60_000;
const LATER = "2026-11-02T08:00:00.000Z";
const PAST = "2026-11-01T06:00:00.000Z";

describe("T3's snooze, with no wake time", () => {
  it("is thread.snooze / thread.unsnooze as T3's app sends them, until a time T3 takes as in the future", () => {
    const snooze = buildSnoozeCommand("th_1");
    assert.equal(snooze.type, "thread.snooze");
    assert.equal(snooze.threadId, "th_1");
    assert.equal(typeof snooze.commandId, "string");
    assert.equal(snooze.snoozedUntil, SNOOZE_INDEFINITE_UNTIL);
    // T3 refuses a wake time that isn't a valid date in the future; this one stays ahead for good.
    assert.ok(Date.parse(SNOOZE_INDEFINITE_UNTIL) > Date.parse("9000-01-01T00:00:00.000Z"));
    const unsnooze = buildUnsnoozeCommand("th_1");
    assert.deepEqual({ ...unsnooze, commandId: "x" }, { type: "thread.unsnooze", commandId: "x", threadId: "th_1", reason: "user" });
    assert.notEqual(buildSnoozeCommand("th_1").commandId, snooze.commandId, "a fresh command id each time");
  });

  it("reads snoozed as T3 does: a wake time still ahead; an indefinite one has no wake time to show", () => {
    assert.equal(isSnoozed({ snoozedUntil: null }, NOW), false);
    assert.equal(isSnoozed({}, NOW), false);
    assert.equal(isSnoozed({ snoozedUntil: PAST }, NOW), false, "its time passed: it has woken");
    assert.equal(isSnoozed({ snoozedUntil: "not a date" }, NOW), false);
    assert.equal(isSnoozed({ snoozedUntil: LATER }, NOW), true);
    assert.equal(isSnoozed({ snoozedUntil: SNOOZE_INDEFINITE_UNTIL }, NOW), true);
    assert.deepEqual(snoozeFields({ snoozedUntil: SNOOZE_INDEFINITE_UNTIL }, NOW), { snoozed: true });
    assert.deepEqual(snoozeFields({ snoozedUntil: LATER }, NOW), { snoozed: true, snoozedUntil: LATER });
    assert.deepEqual(snoozeFields({ snoozedUntil: PAST }, NOW), {});
  });

  it("T3's own usage-limit snooze is snoozed but no hold; one set by someone (or after the recovery changed) is", () => {
    const limitSnooze = { snoozedUntil: LATER, limitRecovery: { runId: "run_1", resetAt: LATER, autoResume: false, snooze: true } };
    assert.equal(isSnoozed(limitSnooze, NOW), true);
    assert.equal(isLimitSnooze(limitSnooze), true);
    assert.equal(isSnoozeHold(limitSnooze, NOW), false);
    // Snoozed by hand over it (T3's thread.snooze turns the recovery's snooze off), or to another time: a hold.
    assert.equal(isSnoozeHold({ ...limitSnooze, limitRecovery: { ...limitSnooze.limitRecovery, snooze: false } }, NOW), true);
    assert.equal(isSnoozeHold({ ...limitSnooze, snoozedUntil: SNOOZE_INDEFINITE_UNTIL }, NOW), true);
    assert.equal(isSnoozeHold({ snoozedUntil: SNOOZE_INDEFINITE_UNTIL }, NOW), true);
  });

  it("shows in the thread summary and read's status only while snoozed (settled or not)", () => {
    const base = { id: "th_1", title: "T", projectId: "proj_1", status: "idle", archivedAt: null, settledAt: null };
    assert.equal(threadSummary(base).snoozed, undefined);
    assert.equal(threadSummary({ ...base, snoozedUntil: "2000-01-01T00:00:00.000Z" }).snoozed, undefined);
    const indefinite = threadSummary({ ...base, settledAt: T0, snoozedUntil: SNOOZE_INDEFINITE_UNTIL });
    assert.equal(indefinite.snoozed, true);
    assert.equal(indefinite.settled, true);
    assert.equal(Object.hasOwn(indefinite, "snoozedUntil"), false, "no wake time to show");
    // A snooze set in T3's app has one.
    const timed = threadSummary({ ...base, snoozedUntil: "2999-01-01T00:00:00.000Z" });
    assert.deepEqual([timed.snoozed, timed.snoozedUntil], [true, "2999-01-01T00:00:00.000Z"]);
    assert.equal(threadStatus({ thread: { ...base, snoozedUntil: SNOOZE_INDEFINITE_UNTIL }, runs: [] }).snoozed, true);
    assert.equal(Object.hasOwn(threadStatus({ thread: base, runs: [] }), "snoozed"), false);
  });

  it("sessions shows it from the backend's live thread", () => {
    const read = (live) => ({ live: new Map([["th_1", live]]) });
    const rec = { threadId: "th_1", state: "active" };
    const indefinite = liveFields(rec, read({ id: "th_1", status: "idle", snoozedUntil: SNOOZE_INDEFINITE_UNTIL }), null);
    assert.deepEqual([indefinite.snoozed, indefinite.snoozedUntil], [true, null]);
    const timed = liveFields(rec, read({ id: "th_1", status: "idle", snoozedUntil: "2999-01-01T00:00:00.000Z" }), null);
    assert.deepEqual([timed.snoozed, timed.snoozedUntil], [true, "2999-01-01T00:00:00.000Z"]);
    assert.equal(liveFields(rec, read({ id: "th_1", status: "idle", snoozedUntil: null }), null).snoozed, false);
    assert.equal(liveFields(rec, null, null).snoozed, null);
  });
});

const NAME = "snoozer";
const newHome = () => {
  const home = mkdtempSync(path.join(tmpdir(), "gd-snooze-"));
  mkdirSync(path.join(home, ".grokbot-dispatcher"), { recursive: true });
  return home;
};
const parsed = (bot, thread, flags = {}) => ({ values: { bot, thread }, flags, positional: [], lists: {} });

/** A backend with a snooze of its own (calls recorded; `snz_…` ids are its own), and one without (`plain`). */
function snoozer() {
  const calls = [];
  const snoozed = new Set();
  const backend = { name: NAME, connect: async () => ({}) };
  backend.threads = Object.fromEntries(CAPABILITIES.threads.map((m) => [m, async () => null]));
  backend.threads.owns = (_s, id) => String(id).startsWith("snz_");
  backend.threads.resolveId = async (_s, raw) => raw;
  backend.threads.list = async () =>
    [...new Set(["snz_1", "snz_2", ...snoozed])].map((id) => ({ id, title: id, status: "idle", settled: false, archived: false, ...(snoozed.has(id) ? { snoozed: true } : {}) }));
  backend.snooze = {
    snooze: async (_s, id) => {
      calls.push(["snooze", id]);
      snoozed.add(id);
      return { snoozed: true };
    },
    unsnooze: async (_s, id) => {
      calls.push(["unsnooze", id]);
      snoozed.delete(id);
      return { snoozed: false };
    },
  };
  const plain = { name: "plain", connect: async () => ({}) };
  plain.threads = { ...backend.threads, owns: (_s, id) => String(id).startsWith("pln_") };
  return { backend, plain, calls };
}

describe("snooze / unsnooze commands", () => {
  const fake = snoozer();
  let removers;
  before(() => (removers = [registerBackend(fake.backend), registerBackend(fake.plain)]));
  after(() => removers.forEach((r) => r()));

  function seed() {
    for (const [id, bot, backend] of [["snz_1", BOT_ID, NAME], ["snz_2", BOT_ID, NAME], ["snz_other", OTHER_BOT_ID, NAME], ["pln_1", BOT_ID, "plain"]]) {
      upsertThread({ bot, threadId: id, backend, title: `CoreBot · ${id}`, createdAt: T0 });
    }
  }

  it("snooze and unsnooze the bot's own thread: one backend call each", async () => {
    fake.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      assert.deepEqual(await runSnooze(parsed(BOT_ID, "snz_1"), "snooze"), { ok: true, threadId: "snz_1", action: "snooze", snoozed: true });
      assert.deepEqual(await runSnooze(parsed(BOT_ID, "snz_1"), "unsnooze"), { ok: true, threadId: "snz_1", action: "unsnooze", snoozed: false });
      assert.deepEqual(fake.calls, [["snooze", "snz_1"], ["unsnooze", "snz_1"]]);
    });
  });

  it("another bot's thread only with --any-thread", async () => {
    fake.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      await assert.rejects(runSnooze(parsed(BOT_ID, "snz_other"), "snooze"), /not one of this bot's threads/);
      await assert.rejects(runSnooze(parsed(BOT_ID, "snz_other"), "unsnooze"), /not one of this bot's threads/);
      assert.deepEqual(fake.calls, [], "nothing sent");
      assert.equal((await runSnooze(parsed(BOT_ID, "snz_other", { "any-thread": true }), "snooze")).snoozed, true);
      assert.equal((await runSnooze(parsed(BOT_ID, "snz_other", { "any-thread": true }), "unsnooze")).snoozed, false);
    });
  });

  it("works on a settled thread, which stays settled in the thread store", async () => {
    fake.calls.length = 0;
    await withHome(newHome(), async () => {
      seed();
      settleThreads([{ threadId: "snz_2", settledAt: T0 }]);
      assert.equal((await runSnooze(parsed(BOT_ID, "snz_2"), "snooze")).snoozed, true);
      assert.deepEqual(fake.calls, [["snooze", "snz_2"]]);
      assert.equal(getThread("snz_2").state, "settled");
      assert.equal(getThread("snz_2").reopenedAt, undefined, "a snooze reopens nothing");
      assert.equal((await runSnooze(parsed(BOT_ID, "snz_2"), "unsnooze")).snoozed, false);
      assert.equal(getThread("snz_2").state, "settled");
    });
  });

  it("a backend with no snooze of its own refuses it (unsupported-capability)", async () => {
    await withHome(newHome(), async () => {
      seed();
      await assert.rejects(runSnooze(parsed(BOT_ID, "pln_1"), "snooze"), (e) => e.code === "unsupported-capability" && /does not support snooze/.test(e.message));
    });
  });

  it("threads --bot shows a snoozed thread as snoozed", async () => {
    await withHome(newHome(), async () => {
      seed();
      process.env.GROKBOT_DISPATCHER_BACKEND = NAME;
      await runSnooze(parsed(BOT_ID, "snz_1"), "snooze");
      const out = await runThreads({ values: { bot: BOT_ID } });
      const byId = Object.fromEntries(out.threads.map((t) => [t.threadId, t]));
      assert.equal(byId.snz_1.snoozed, true);
      assert.equal(Object.hasOwn(byId.snz_2, "snoozed"), false);
      const all = await runThreads({ values: {} });
      assert.equal(all.threads.find((t) => t.id === "snz_1").snoozed, true);
      await runSnooze(parsed(BOT_ID, "snz_1"), "unsnooze");
      const again = await runThreads({ values: { bot: BOT_ID } });
      assert.equal(Object.hasOwn(again.threads.find((t) => t.threadId === "snz_1"), "snoozed"), false);
    });
  });
});

describe("watcher: a snoozed thread sends no wake", () => {
  const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
  const thread = (o = {}) => ({ id: "a", projectId: "proj_1", title: "T a", status: "completed", latestRunId: "run_1", latestRunCompletedAt: AFTER, pendingRuntimeRequest: null, ...o });
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };

  function setup({ respond, armLimitResume } = {}) {
    const clock = { now: NOW };
    const posts = [];
    const logs = [];
    const arms = [];
    const state = { createdAt: T0, threads: {} };
    const core = createWatcherCore({
      pendingWork,
      wakeDefaults: { wakePolicy: "all" },
      state,
      baseline: false,
      persist: () => {},
      readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
      readConfig: () => ({ bots: { CoreBot: ENTRY } }),
      post: async (_e, payload) => {
        posts.push(payload);
        return respond ? respond(posts.length) : { ok: true, status: 200, attempts: 1 };
      },
      log: (event, fields) => logs.push({ event, ...fields }),
      now: () => clock.now,
      lastReadAt: () => null,
      armLimitResume:
        armLimitResume ??
        (async (threadId) => {
          arms.push(threadId);
          return { runId: "run_1", resetAt: LATER, autoResume: true };
        }),
      readAutoResumeOptOuts: () => ({}),
    });
    return { core, posts, logs, state, arms, clock };
  }

  it("holds its run ends (recorded as seen), replays none of them after unsnooze, and wakes for what comes after", async () => {
    const { core, posts, state } = setup();
    core.applyHttpSnapshot({ threads: [thread({ snoozedUntil: SNOOZE_INDEFINITE_UNTIL })] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a.outcome, "paused");
    assert.equal(state.threads.a.key, "completed:run_1");
    // A question while snoozed: held too.
    core.applyHttpSnapshot({ threads: [thread({ status: "running", latestRunId: "run_2", latestRunCompletedAt: null, snoozedUntil: SNOOZE_INDEFINITE_UNTIL, pendingRuntimeRequest: { id: "rq", kind: "user_input", createdAt: AFTER } })] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0);
    // Unsnoozed (unsnooze, or a send into it): the state it is in was seen while snoozed, so nothing is replayed.
    core.applyHttpSnapshot({ threads: [thread({ status: "running", latestRunId: "run_2", latestRunCompletedAt: null, snoozedUntil: null, pendingRuntimeRequest: { id: "rq", kind: "user_input", createdAt: AFTER } })] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 0, "nothing replayed");
    // The next state after the unsnooze wakes as usual.
    core.applyHttpSnapshot({ threads: [thread({ latestRunId: "run_2", latestRunCompletedAt: new Date(NOW - 1000).toISOString(), snoozedUntil: null })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.threadId]), [["completed", "a"]]);
  });

  it("T3's own usage-limit snooze holds nothing: the limit wake goes out", async () => {
    const { core, posts } = setup();
    const limited = thread({
      status: "failed",
      lastErrorClass: "usage_limit",
      usageLimitResetAt: LATER,
      lastError: "limit",
      snoozedUntil: LATER,
      limitRecovery: { runId: "run_1", resetAt: LATER, autoResume: true, snooze: true },
    });
    core.applyHttpSnapshot({ threads: [limited] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["limit"]);
  });

  it("an unread wake sent before the snooze is re-sent no more, during the snooze or after it", async () => {
    const { core, posts, state, clock } = setup();
    const asking = thread({ status: "running", latestRunCompletedAt: null, pendingRuntimeRequest: { id: "rq", kind: "user_input", createdAt: AFTER } });
    core.applyHttpSnapshot({ threads: [asking] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["question-pending"]);
    core.applyHttpSnapshot({ threads: [{ ...asking, snoozedUntil: SNOOZE_INDEFINITE_UNTIL }] });
    await core.evaluate();
    await flush();
    assert.equal(state.threads.a.resendEnded, "snoozed");
    clock.now += RESEND_FIRST_MS + 60_000;
    core.applyHttpSnapshot({ threads: [asking] }); // unsnoozed, the question still unread
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["question-pending"], "not re-sent");
  });

  it("an arm into a thread T3 shows snoozed on the last read before sending is cancelled", async () => {
    const limited = { id: "a", status: "failed", latestRunId: "run_1", lastErrorClass: "usage_limit", usageLimitResetAt: LATER, lastError: "limit" };
    let sent = false;
    const dispatch = async (_token, _command, { beforeSend }) => {
      await beforeSend();
      sent = true;
      return {};
    };
    await assert.rejects(
      setLimitAutoResume("tok", limited, { runId: "run_1" }, { dispatch, recheck: async () => ({ ...limited, snoozedUntil: SNOOZE_INDEFINITE_UNTIL }) }),
      (e) => e.code === "cancelled" && /snoozed/.test(e.message),
    );
    assert.equal(sent, false);
    // A disarm still goes out: turning a resume off never wakes the thread.
    await setLimitAutoResume("tok", limited, { off: true, runId: "run_1" }, { dispatch, recheck: async () => ({ ...limited, snoozedUntil: SNOOZE_INDEFINITE_UNTIL }) });
    assert.equal(sent, true);
  });

  it("a snooze whose wake time has passed holds nothing", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ threads: [thread({ snoozedUntil: PAST })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("arms no limit resume for it, and sends no limit wake", async () => {
    const { core, posts, arms } = setup();
    const limited = thread({ status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: LATER, lastError: "limit", snoozedUntil: SNOOZE_INDEFINITE_UNTIL });
    core.applyHttpSnapshot({ threads: [limited] });
    await core.evaluate();
    await flush();
    assert.deepEqual(arms, []);
    assert.equal(posts.length, 0);
  });

  it("a wake queued behind a delivery is held when the thread was snoozed meanwhile", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts, state } = setup({ respond: (n) => (n === 1 ? gate : Promise.resolve()).then(() => ({ ok: true, status: 200, attempts: 1 })) });
    const running = { status: "running", latestRunCompletedAt: null };
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread()] });
    const first = core.evaluate(); // completed:run_1 in flight
    await flush();
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, location: "active", thread: thread({ ...running, latestRunId: "run_2", pendingRuntimeRequest: { id: "rq", kind: "user_input", createdAt: AFTER } }) },
    ]);
    await new Promise((r) => setImmediate(r)); // question-pending queued behind the delivery
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 3, location: "active", thread: thread({ ...running, latestRunId: "run_2", snoozedUntil: SNOOZE_INDEFINITE_UNTIL, pendingRuntimeRequest: { id: "rq", kind: "user_input", createdAt: AFTER } }) },
    ]);
    release();
    await first;
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(state.threads.a.outcome, "paused");
    assert.equal(state.threads.a.key, "question:rq");
  });
});
