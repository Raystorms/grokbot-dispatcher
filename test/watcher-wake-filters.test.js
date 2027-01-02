// The wake filters (lib/wake/policy.js, on under `act`): a completed held for background work settles again once the
// work ends; a completed waits while a follow-up is queued behind it; a turn that ended mid-step is nudged once instead
// of waking the bot; a thread the bot stopped wakes it no more; a settled thread's final wake is dropped unless the
// bot's merge still reports; a wake group waits for its members' merges and folds them into its one wake. Each can be
// turned off, giving the old behaviour, and every held, dropped or nudged wake is logged.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { endedMidStep } from "../lib/wake/result.js";
import { staleReason } from "../lib/watcher/core/stale.js";
import { withHints } from "../lib/wake/hints.js";
import { NUDGE_MESSAGE } from "../lib/wake/policy.js";
import { PAUSE_MESSAGE } from "../lib/usage/pause/policy.js";
import { THREAD_ID } from "./fixtures.js";
import { coreHarness, isoAt, shellThread, SUBAGENT } from "./helpers/core-harness.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { readNotifyState, writeNotifyState } from "../lib/state/notify-state-store.js";

const T0 = "2026-10-23T09:00:00.000Z";
const at = isoAt(T0, 1000);
const run = (n, id = THREAD_ID) => `run:${id}:ordinal:${n}`;

const shell = shellThread({ id: THREAD_ID, latestRunId: run(1), latestRunRequestedAt: at(0), latestRunStartedAt: at(0), latestRunCompletedAt: at(60), pendingBackgroundTasks: [] });
const running = (n, startSec, o = {}) => shell({ status: "running", latestRunId: run(n, o.id), activeRunId: run(n, o.id), latestRunStartedAt: at(startSec), latestRunCompletedAt: null, ...o });
const completed = (n, startSec, endSec, o = {}) => shell({ latestRunId: run(n, o.id), latestRunStartedAt: at(startSec), latestRunCompletedAt: at(endSec), ...o });
const queued = (n, o = {}) => shell({ status: "queued", latestRunId: run(n, o.id), latestRunStartedAt: null, latestRunCompletedAt: null, ...o });

/** A turn's items: a message, then (`early`) a step with nothing after it; T3 ends every turn with a `checkpoint` item. */
const turn = (n, { early = false, id = THREAD_ID } = {}) => [
  { position: n * 10, item: { id: `m${n}`, type: "assistant_message", runId: run(n, id), text: early ? "Let me fetch the docs." : `Run ${n} done.` } },
  ...(early ? [{ position: n * 10 + 1, item: { id: `c${n}`, type: "command_execution", runId: run(n, id), command: "curl https://example.com/docs" } }] : []),
  { position: n * 10 + 2, item: { id: `k${n}`, type: "checkpoint", runId: run(n, id) } },
];

/**
 * Core with fakes on a fake clock (the `act` policy unless `wake` says otherwise). `items`: the turn items the result
 * read sees; `sends`: what the core sent into threads (nudges); `mergeWake`: a stand-in for merge-watch's bridge.
 */
function setup({ wake = {}, tracked, mergeWake, sendFails = false, stallMs, dryRun = false, checkLanding, post } = {}) {
  const sends = [];
  const sentIds = [];
  const env = { items: [] };
  let ids = 0;
  const h = coreHarness({
    now: Date.parse(T0),
    tracked: tracked ?? [{ bot: "CoreBot", threadId: THREAD_ID }],
    config: { wake: { CoreBot: wake } },
    post,
    extra: {
      pendingWork,
      ...(stallMs ? { stallMs } : {}),
      fetchResultProjection: async () => ({ runs: env.runs ?? [], visibleTurnItems: env.items, messages: env.messages, turnItems: env.turnItems }),
      messageIds: () => ({ commandId: `cmd_${++ids}`, messageId: `msg_${ids}` }),
      recordSent: (bot, threadId, messageId, kind) => sentIds.push({ bot, threadId, messageId, kind }),
      readSent: () => ({
        messages: new Map(sentIds.map(({ messageId, bot }) => [messageId, bot])),
        messageKinds: new Map(sentIds.map(({ messageId, kind }) => [messageId, kind])),
      }),
      sendMessage: async (threadId, message) => {
        if (sendFails) throw new Error("T3 is unreachable");
        sends.push({ threadId, ...message });
        return true;
      },
      ...(mergeWake ? { mergeWake } : {}),
      ...(checkLanding ? { checkLanding } : {}),
      dryRun,
    },
  });
  const show = (sec, ...threads) => h.showAt(Date.parse(at(sec)), ...threads);
  const start = (...threads) => h.snapshot(threads);
  return { ...h, env, sends, sentIds, show, start };
}

describe("wake filters: settle again after background work (settleAfterWork)", () => {
  it("a completed whose delegated task just ended waits a settle window from then, so the turn the result starts folds it", async () => {
    const s = setup();
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60, { pendingBackgroundTasks: [SUBAGENT] }));
    assert.ok(s.logs.some((l) => l.event === "hold-pending-work"));
    // The task ends; T3 shows the turn completed for a moment before the result starts the next one.
    await s.show(300, completed(1, 0, 60));
    assert.deepEqual(s.posts, [], "not sent the moment the hold lets go");
    assert.ok(s.logs.some((l) => l.event === "hold-settle" && l.afterWork === true));
    await s.show(310, running(2, 310));
    await s.show(400, completed(2, 310, 400));
    await s.show(446);
    assert.deepEqual(
      s.posts.map((p) => [p.status, p.result?.runId, p.foldedEnds?.map((e) => e.runId)]),
      [["completed", run(2), [run(1)]]],
      "one wake, for the turn that carried on",
    );
  });

  it("goes out a settle window after the work ended when nothing carries on", async () => {
    const s = setup();
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60, { pendingBackgroundTasks: [SUBAGENT] }));
    await s.show(300, completed(1, 0, 60));
    await s.show(340);
    assert.deepEqual(s.posts, []);
    await s.show(346);
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId]), [["completed", run(1)]]);
  });

  it("off: the completed goes out as soon as the hold lets go, as before", async () => {
    const s = setup({ wake: { settleAfterWork: false } });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60, { pendingBackgroundTasks: [SUBAGENT] }));
    await s.show(300, completed(1, 0, 60));
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId]), [["completed", run(1)]]);
  });
});

describe("wake filters: hold while a follow-up is queued (holdWhileQueued)", () => {
  it("a completed with a follow-up queued behind it waits for that run, which carries it in its own wake", async () => {
    const s = setup();
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(70, queued(2));
    await s.show(106, queued(2));
    await s.show(300, queued(2));
    assert.deepEqual(s.posts, [], "held past its settle window while the follow-up waits");
    assert.ok(s.logs.some((l) => l.event === "hold-queued" && l.status === "completed"));
    await s.show(310, running(2, 310));
    await s.show(400, completed(2, 310, 400));
    await s.show(446);
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId, p.foldedEnds?.map((e) => e.runId)]), [["completed", run(2), [run(1)]]]);
  });

  it("a follow-up that never starts: the completed goes out a stall window after the end", async () => {
    const s = setup({ stallMs: 10 * 60_000 });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(70, queued(2));
    await s.show(600, queued(2));
    assert.deepEqual(s.posts, []);
    await s.show(661, queued(2));
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId]), [["completed", run(1)]]);
  });

  it("a failed end never waits for a queued follow-up", async () => {
    const s = setup();
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60, { status: "failed" }));
    await s.show(70, queued(2));
    await s.show(106, queued(2));
    assert.deepEqual(s.posts.map((p) => p.status), ["failed"]);
  });
});

describe("wake filters: a turn that ended mid-step (nudgeEarlyEnd)", () => {
  it("reads an early end from the turn's own items: a step with no message after it", () => {
    const p = (items) => ({ visibleTurnItems: items });
    assert.equal(endedMidStep(p(turn(1, { early: true })), run(1)), true);
    assert.equal(endedMidStep(p(turn(1)), run(1)), false);
    assert.equal(endedMidStep(p([...turn(1), { item: { type: "system_notice", runId: run(1) } }]), run(1)), false);
    // The fixture ends every turn with T3's checkpoint item, which is no step: message → checkpoint is a finished turn,
    // step → checkpoint is still mid-step.
    assert.equal(turn(1).at(-1).item.type, "checkpoint");
    assert.equal(turn(1, { early: true }).at(-1).item.type, "checkpoint");
    // An empty message after the step says nothing; thinking doesn't count either.
    const empty = [...turn(1, { early: true }), { item: { type: "reasoning", runId: run(1), text: "hmm" } }, { item: { type: "assistant_message", runId: run(1), text: "  " } }];
    assert.equal(endedMidStep(p(empty), run(1)), true);
    // Another run's items, no items at all, or a compaction: no early end.
    assert.equal(endedMidStep(p(turn(2, { early: true })), run(1)), false);
    assert.equal(endedMidStep(p([]), run(1)), false);
    assert.equal(endedMidStep(p([{ item: { type: "compaction", runId: run(1) } }]), run(1)), false);
    assert.equal(endedMidStep(null, run(1)), false);
  });

  it("nudges the thread once instead of waking the bot; the turn that carries on wakes it, listing the nudged end", async () => {
    const s = setup();
    s.env.items = turn(1, { early: true });
    s.env.messages = [{ id: "monitor", role: "user", createdBy: "agent", creationSource: "server", createdAt: at(25) }];
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60, { latestUserMessageAt: at(25) }));
    await s.show(106);
    assert.deepEqual(s.posts, [], "no wake for the cut-off turn");
    assert.deepEqual(s.sends.map((m) => [m.threadId, m.text]), [[THREAD_ID, NUDGE_MESSAGE]]);
    assert.deepEqual(s.sentIds, [{ bot: "CoreBot", messageId: s.sends[0].messageId, kind: "nudge", threadId: THREAD_ID }]);
    assert.ok(s.logs.some((l) => l.event === "wake-nudged" && l.runId === run(1)));

    s.env.items = [...turn(1, { early: true }), ...turn(2)];
    await s.show(110, running(2, 110));
    await s.show(200, completed(2, 110, 200));
    await s.show(246);
    assert.equal(s.posts.length, 1);
    const [w] = s.posts;
    assert.deepEqual([w.result.runId, w.earlyEnd], [run(2), undefined]);
    assert.deepEqual(
      w.foldedEnds.map(({ lastMessage, ...e }) => [e, lastMessage?.text]),
      [[{ status: "completed", runId: run(1), at: at(60), nudged: true }, "Let me fetch the docs."]],
    );
    assert.equal(withHints(w).readNeeded, false, "the nudged end has nothing of its own to read");
    assert.equal(s.sends.length, 1);
  });

  for (const toolAfter of [false, true]) {
    it(`wakes the bot for a mid-run pause answered with a handoff${toolAfter ? " followed by a tool" : ""}`, async () => {
      const s = setup();
      const [reply, ...tail] = turn(1, { early: toolAfter });
      const handoff = "Paused here. The review findings are ready for handoff.";
      s.sentIds.push({ bot: "CoreBot", messageId: "pause", threadId: THREAD_ID });
      s.env.items = [
        { item: { type: "user_message", messageId: "pause", runId: run(1), createdBy: "user", startedAt: at(25), text: "Pause here and reply with a handoff." } },
        { item: { ...reply.item, text: handoff, completedAt: at(59) } },
        ...tail.slice(0, -1),
        { item: { type: "system_notice", runId: run(1) } },
        tail.at(-1),
      ].map(({ item }, position) => ({ item, position }));
      await s.start(running(1, 0));
      await s.show(60, completed(1, 0, 60));
      await s.show(106);
      assert.deepEqual(s.sends, []);
      assert.deepEqual(s.posts.map((p) => [p.status, p.result.lastMessage.text, p.earlyEnd]), [["completed", handoff, undefined]]);
    });
  }

  it("wakes the bot when a reply to the starting prompt is followed by a tool", async () => {
    const s = setup();
    s.env.runs = [{ id: run(1), userMessageId: "prompt" }];
    const [reply, ...tail] = turn(1, { early: true });
    s.env.messages = [{ id: "prompt", role: "user", createdBy: "user", createdAt: at(-1) }];
    s.env.items = [{ item: { ...reply.item, completedAt: at(59) } }, ...tail];
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(106);
    assert.deepEqual(s.sends, []);
    assert.deepEqual(s.posts.map((p) => [p.status, p.earlyEnd]), [["completed", undefined]]);
  });

  it("uses raw run items when a user message was queued before the run and steered into it later", async () => {
    const s = setup();
    s.env.runs = [{ id: run(1), userMessageId: "prompt" }];
    s.env.turnItems = [{ type: "user_message", messageId: "steer", runId: run(1), createdBy: "user", startedAt: at(-1) }];
    s.env.items = turn(1, { early: true }).slice(1);
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(106);
    assert.deepEqual(s.sends, []);
    assert.deepEqual(s.posts.map((p) => [p.status, p.earlyEnd]), [["completed", undefined]]);
  });

  for (const [label, fields, shellFields] of [
    ["a T3 bot message", { id: "steer", createdBy: "agent", creationSource: "mcp" }],
    ["a relayed user answer", { id: "async-answer:req_1", createdBy: "user", creationSource: "server" }],
    ["a message outside the projection", null],
    ["a native bot message outside the projection", null, { latestUserMessageAt: at(25) }],
  ]) {
    it(`wakes the bot when a run took ${label} without replying`, async () => {
      const s = setup();
      s.env.items = turn(1, { early: true }).slice(1);
      s.env.messages = fields ? [{ ...fields, role: "user", createdAt: at(25) }] : [];
      await s.start(running(1, 0));
      await s.show(60, completed(1, 0, 60, shellFields ?? (fields ? {} : { latestUserAuthoredMessageAt: at(25) })));
      await s.show(106);
      assert.deepEqual(s.sends, []);
      assert.deepEqual(s.posts.map((p) => [p.status, p.earlyEnd]), [["completed", undefined]]);
    });
  }

  for (const kind of ["pause", undefined]) {
    it(`wakes the bot when a turn starts from a ${kind ? "" : "legacy "}dispatcher pause and ends before replying`, async () => {
      const s = setup();
      s.sentIds.push({ bot: "CoreBot", messageId: "pause", kind, threadId: THREAD_ID });
      s.env.runs = [{ id: run(1), userMessageId: "pause" }];
      s.env.messages = [{ id: "pause", role: "user", createdBy: "user", createdAt: at(-1), ...(kind ? {} : { text: PAUSE_MESSAGE }) }];
      s.env.items = turn(1, { early: true }).slice(1);
      await s.start(running(1, 0));
      await s.show(60, completed(1, 0, 60));
      await s.show(106);
      assert.deepEqual(s.sends, []);
      assert.deepEqual(s.posts.map((p) => [p.status, p.earlyEnd]), [["completed", undefined]]);
    });
  }

  it("a dry run never nudges (only posting the nudge tells whether it lands): it goes the way of a nudge that could not be sent", async () => {
    const script = async (s) => {
      s.env.items = turn(1, { early: true });
      await s.start(running(1, 0));
      await s.show(60, completed(1, 0, 60));
      await s.show(106);
    };
    const failed = setup({ sendFails: true });
    const dry = setup({ dryRun: true });
    await script(failed);
    await script(dry);
    assert.deepEqual([dry.sends, dry.sentIds, dry.posts], [[], [], []], "nothing in the thread, nor in the bot's sent log");
    assert.deepEqual(failed.posts.map((p) => p.earlyEnd), [true]);
    assert.deepEqual(dry.logs.filter((l) => l.event === "notify-dry-run").map((l) => l.payload.earlyEnd), [true]);
    // The whole state, read directly on purpose: the claim is that every store ends the same (but for `dry-run`), which
    // no one reader shows.
    const told = (state) => JSON.parse(JSON.stringify(state).replaceAll('"outcome":"notified"', '"outcome":"dry-run"'));
    assert.deepEqual(dry.state, told(failed.state));
  });

  for (const kind of ["recorded", "truncated", "legacy"]) {
    it(`ending early again after a ${kind} nudge wakes the bot, saying so`, async () => {
      const s = setup();
      s.env.items = turn(1, { early: true });
      await s.start(running(1, 0));
      await s.show(60, completed(1, 0, 60));
      await s.show(106);
      const { messageId } = s.sends[0];
      const nudge = { type: "user_message", messageId, runId: run(2), startedAt: at(109), text: NUDGE_MESSAGE };
      s.env.runs = [{ id: run(2), userMessageId: messageId }];
      if (kind === "legacy") delete s.sentIds[0].kind;
      const [reply, ...tail] = turn(2, { early: true });
      s.env.items = [...turn(1, { early: true }), ...(kind === "truncated" ? [] : [{ item: nudge }]), { item: { ...reply.item, completedAt: at(180) } }, ...tail];
      await s.show(110, running(2, 110));
      await s.show(200, completed(2, 110, 200, { latestUserAuthoredMessageAt: at(109) }));
      await s.show(246);
      assert.equal(s.sends.length, 1, "nudged once only");
      assert.equal(s.posts.length, 1);
      assert.deepEqual([s.posts[0].earlyEnd, s.posts[0].nudged?.runId], [true, run(1)]);
      assert.match(withHints(s.posts[0]).next, /^ended-early-again:/);
    });
  }

  it("a nudge that starts nothing: the turn still wakes the bot a stall window later", async () => {
    const s = setup({ stallMs: 10 * 60_000 });
    s.env.items = turn(1, { early: true });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(106);
    assert.deepEqual(s.posts, []);
    await s.show(720);
    assert.deepEqual(s.posts.map((p) => [p.status, p.unwoken]), [["stalled", true]]);
  });

  it("a nudge that can't be sent: the wake goes out with earlyEnd", async () => {
    const s = setup({ sendFails: true });
    s.env.items = turn(1, { early: true });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(106);
    assert.deepEqual(s.posts.map((p) => [p.status, p.earlyEnd]), [["completed", true]]);
    assert.ok(s.logs.some((l) => l.event === "nudge-failed" && !/T3 is unreachable.*key/i.test(l.error)));
    assert.equal(s.sentIds.length, 1, "the nudge's id stays recorded: one that landed after all never reads as the user typing");
  });

  it("a nudge is kept in the state file, so a restarted watcher never nudges the thread twice", async () => {
    const s = setup();
    s.env.items = turn(1, { early: true });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(106);
    assert.equal(s.sends.length, 1);
    const dir = mkdtempSync(path.join(tmpdir(), "gd-nudge-"));
    const stateFile = path.join(dir, "notify-state.json");
    writeNotifyState(s.state, { stateFile });
    assert.deepEqual(readNotifyState({ stateFile }).state.nudges, s.state.nudges);
  });

  it("off: the bot is woken at once, with earlyEnd and a hint to continue the thread", async () => {
    const s = setup({ wake: { nudgeEarlyEnd: false } });
    s.env.items = turn(1, { early: true });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(106);
    assert.deepEqual(s.sends, []);
    assert.deepEqual(s.posts.map((p) => [p.status, p.earlyEnd]), [["completed", true]]);
    assert.match(withHints(s.posts[0]).next, /^ended-early:/);
  });

  it("a nudge long past (its run's end told some other way) doesn't make a later early end count as again (review fix)", async () => {
    const s = setup();
    s.state.nudges = { [THREAD_ID]: { runId: run(1), at: at(0) } };
    s.env.items = turn(5, { early: true });
    await s.start(running(5, 500));
    await s.show(560, completed(5, 500, 560));
    await s.show(606);
    assert.deepEqual(s.posts, [], "nudged, not woken as ended-early-again");
    assert.equal(s.sends.length, 1);
    assert.equal(s.state.nudges[THREAD_ID].runId, run(5));
  });

  it("a turn with its final message goes out as usual", async () => {
    const s = setup();
    s.env.items = turn(1);
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(106);
    assert.deepEqual(s.sends, []);
    assert.deepEqual(s.posts.map((p) => [p.status, p.earlyEnd]), [["completed", undefined]]);
  });
});

describe("wake filters: a thread the bot stopped (dropAfterStop)", () => {
  it("a stale reason for a finished turn's wake while the stop stands, nothing runs and nobody wrote since", () => {
    const live = completed(2, 100, 200);
    const mark = { stoppedAt: at(30) };
    const item = (status, n = 2) => ({ key: `${status}:${run(n)}`, payload: { status, at: at(200) } });
    assert.equal(staleReason(item("completed"), live, mark), null, "without the filter, a later run's end isn't stale");
    assert.equal(staleReason(item("completed"), live, mark, { afterStop: true }), "stopped-thread");
    assert.equal(staleReason(item("job-running"), live, mark, { afterStop: true }), "stopped-thread");
    for (const status of ["failed", "interrupted", "stalled"]) assert.equal(staleReason(item(status), live, mark, { afterStop: true }), null, `a ${status} still wakes the bot`);
    assert.equal(staleReason(item("completed"), { ...live, latestUserAuthoredMessageAt: at(90) }, mark, { afterStop: true }), null, "the user wrote after the stop: their run's end goes out");
    assert.equal(staleReason({ key: "question-pending:req_1", payload: { status: "question-pending", at: at(200) } }, live, mark, { afterStop: true }), null);
    assert.equal(staleReason(item("completed"), live, {}, { afterStop: true }), null, "no stop, nothing stale");
    assert.equal(staleReason(item("completed"), running(3, 300), mark, { afterStop: true }), null, "a run still going: the stop may have failed");
  });

  it("a run that starts after the bot's stop (not the bot's: a send takes the stop off) wakes nobody; a question still does", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.tracked[0].botStoppedAt = at(30);
    await s.show(31, completed(1, 0, 31, { status: "interrupted" }));
    await s.show(100, running(2, 100));
    await s.show(200, completed(2, 100, 200));
    await s.show(300);
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "skip-stale-thread" && l.reason === "stopped-thread" && l.status === "completed"));
    await s.show(400, running(3, 400, { status: "waiting", pendingRuntimeRequest: { id: "req_1", kind: "user_input", createdAt: at(400) } }));
    assert.deepEqual(s.posts.map((p) => p.status), ["question-pending"]);
  });

  it("every check agrees: a stopped thread's held end is not carried in another thread's pooled wake (review fix)", () => {
    const live = completed(2, 100, 200);
    const item = { key: `completed:${run(2)}`, payload: { status: "completed", at: at(200) } };
    assert.equal(staleReason(item, live, { stoppedAt: at(30), afterStop: true }), "stopped-thread", "from the mark, as every caller passes it");
    assert.equal(staleReason(item, live, { stoppedAt: at(30), afterStop: true }, { afterStop: false }), null);
  });

  it("a drop on the stop stands once the bot sends into the thread, though the thread still shows that end (review fix)", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.tracked[0].botStoppedAt = at(30);
    await s.show(31, completed(1, 0, 31, { status: "interrupted" }));
    await s.show(100, running(2, 100));
    await s.show(200, completed(2, 100, 200));
    await s.show(300);
    assert.deepEqual(s.posts, []);
    // The bot's send takes the mark off; T3 doesn't show the new run yet.
    delete s.tracked[0].botStoppedAt;
    s.tracked[0].reopenedAt = at(400);
    await s.show(401);
    await s.show(500);
    assert.deepEqual(s.posts, []);
    assert.equal(s.logs.some((l) => l.event === "stale-drop-undone"), false);
  });

  it("off, it holds from the watcher's first pass: the marks read this pass's config (review fix)", async () => {
    const s = setup({ wake: { dropAfterStop: false } });
    s.tracked[0].botStoppedAt = at(-300);
    // An end folded for the thread's next wake, kept across the restart: the first pass must keep it too.
    s.state.foldedEnds = { [THREAD_ID]: [{ key: `completed:${run(1)}`, runId: run(1), status: "completed", at: at(-200) }] };
    await s.start(completed(2, -50, -10));
    await s.show(60);
    await s.show(120);
    assert.deepEqual(s.posts.map((p) => p.foldedEnds?.map((e) => e.runId)), [[run(1)]]);
  });

  it("a drop on the stop stands when the mark goes long after the stop, reopen time or not (review fix)", async () => {
    const s = setup();
    await s.start(running(1, 0));
    s.tracked[0].botStoppedAt = at(30);
    await s.show(31, completed(1, 0, 31, { status: "interrupted" }));
    await s.show(100, running(2, 100));
    await s.show(200, completed(2, 100, 200));
    await s.show(300);
    // `unsettle` took the mark off, and the lane's move back to Active cleared `reopenedAt` too.
    delete s.tracked[0].botStoppedAt;
    await s.show(1000);
    await s.show(1100);
    assert.deepEqual(s.posts, []);
    assert.equal(s.logs.some((l) => l.event === "stale-drop-undone"), false);
  });

  it("off: a later run's end goes out as before", async () => {
    const s = setup({ wake: { dropAfterStop: false } });
    await s.start(running(1, 0));
    s.tracked[0].botStoppedAt = at(30);
    await s.show(31, completed(1, 0, 31, { status: "interrupted" }));
    await s.show(100, running(2, 100));
    await s.show(200, completed(2, 100, 200));
    await s.show(300);
    assert.deepEqual(s.posts.map((p) => [p.status, p.result?.runId]), [["completed", run(2)]]);
  });
});

describe("wake filters: a settled thread's final wake (settledFinal)", () => {
  const settledNow = (sec) => completed(1, 0, sec, { settledAt: at(sec) });

  it("drop: a thread archived after its turn, its last end unheard, gets no final wake, and is logged", async () => {
    // A settle window long enough that the archive lands before the turn's own wake.
    const s = setup({ wake: { settleSeconds: 300 } });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60));
    await s.show(200, completed(1, 0, 60, { settledAt: at(200) }));
    await s.show(600);
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "skip-settled-final" && l.status === "completed"));
  });

  it("drop, but the thread settled itself in its last turn: the final wake goes out", async () => {
    const s = setup();
    await s.start(running(1, 0));
    await s.show(60, settledNow(60));
    await s.show(200);
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["completed", true]]);
    assert.ok(!s.logs.some((l) => l.event === "skip-settled-final"));
  });

  it("drop, but the thread settled itself in its last turn after stall wakes only: the final wake still goes out", async () => {
    const s = setup({ stallMs: 10 * 60_000 });
    await s.start(running(1, 0));
    // Its first turn waits on a helper and stalls: the bot hears of that stall, never of an end.
    await s.show(60, completed(1, 0, 60, { pendingBackgroundTasks: [SUBAGENT] }));
    await s.show(700);
    await s.show(760);
    assert.deepEqual(s.posts.map((p) => p.status), ["stalled"]);
    // The last turn settles the thread (and its helpers) as it ends, 14 ms after its last item, with no bot settle.
    await s.show(800, running(2, 800));
    const end = 900;
    await s.show(end + 1, completed(2, 800, end, { settledAt: new Date(Date.parse(at(end)) + 14).toISOString() }));
    await s.show(1200);
    assert.deepEqual(s.posts.map((p) => [p.status, p.final, p.result?.runId]), [["stalled", undefined, run(1)], ["completed", true, run(2)]]);
    assert.ok(!s.logs.some((l) => l.event === "skip-settled-final"));
  });

  it("drop: the bot settled the thread itself as its last turn ended: no final wake", async () => {
    const tracked = [{ bot: "CoreBot", threadId: THREAD_ID }];
    const s = setup({ tracked });
    await s.start(running(1, 0));
    tracked[0].botSettledAt = at(60);
    await s.show(61, settledNow(60));
    await s.show(200);
    assert.deepEqual(s.posts, []);
  });

  it("drop, but an end it carries failed: the final wake goes out with it (review fix)", async () => {
    const s = setup({ wake: { settleSeconds: 120 } });
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60, { status: "failed" }));
    await s.show(70, running(2, 70));
    await s.show(100, completed(2, 70, 100, { settledAt: at(100) }));
    await s.show(300);
    const final = s.posts.find((p) => p.final);
    assert.ok(final, "the final wake went out");
    assert.ok(final.foldedEnds?.some((e) => e.status === "failed"));
  });

  it("drop, but the last turn failed: its final wake still goes out", async () => {
    const s = setup();
    await s.start(running(1, 0));
    await s.show(60, completed(1, 0, 60, { status: "failed", settledAt: at(60) }));
    await s.show(200);
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["failed", true]]);
  });

  it("drop, but a merge the bot queued still to report: the final wake goes out", async () => {
    const mergeWake = { defers: () => null, pendingFor: () => true, claimForThread: () => null, prune() {} };
    const s = setup({ mergeWake });
    await s.start(running(1, 0));
    await s.show(60, settledNow(60));
    await s.show(200);
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("send: the final wake goes out as before", async () => {
    const s = setup({ wake: { settledFinal: "send" } });
    await s.start(running(1, 0));
    await s.show(60, settledNow(60));
    await s.show(200);
    assert.deepEqual(s.posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });
});

describe("wake filters: a wake group waits for its merges (groupMerges)", () => {
  const A = "th_a";
  const B = "th_b";
  const groupTracked = () => [
    { bot: "CoreBot", threadId: A, group: "ship" },
    { bot: "CoreBot", threadId: B, group: "ship" },
  ];
  /** merge-watch's bridge, faked: `merging` threads have a merge not finished; `done` threads one finished, to fold. */
  function fakeMerges() {
    const merging = new Set();
    const done = new Map();
    const delivered = [];
    const take = (threadId) => {
      const m = done.get(threadId);
      if (!m) return null;
      done.delete(threadId);
      return { entry: { pr: m.pr }, merge: m };
    };
    return {
      merging,
      done,
      delivered,
      bridge: {
        defers: () => null,
        inProgressFor: (threadId) => merging.has(threadId),
        pendingFor: (threadId) => merging.has(threadId) || done.has(threadId),
        claimForThread: (threadId) => take(threadId),
        claimAllForThread: (threadId) => [take(threadId)].filter(Boolean),
        delivered: (c) => delivered.push(c.merge.pr),
        failed() {},
        prune() {},
      },
    };
  }

  it("a member whose merge runs holds the group; settled by its merge it stays held; one wake carries every result and merge", async () => {
    const m = fakeMerges();
    const s = setup({ wake: { settleSeconds: 0 }, tracked: groupTracked(), mergeWake: m.bridge });
    await s.start(running(1, 0, { id: A }), running(1, 0, { id: B }));
    m.merging.add(A);
    await s.show(60, completed(1, 0, 60, { id: A }));
    await s.show(90, completed(1, 0, 90, { id: B }));
    assert.deepEqual(s.posts, [], "B's end waits for A's merge");
    // A's merge lands: GitHub merged it, and its thread is settled.
    m.merging.delete(A);
    m.done.set(A, { outcome: "merged", pr: 7 });
    await s.show(120, completed(1, 0, 60, { id: A, settledAt: at(120) }));
    await s.show(130);
    assert.equal(s.posts.length, 1, "one wake for the group");
    const [w] = s.posts;
    assert.equal(w.threadId, A);
    assert.equal(w.group.complete, true);
    assert.deepEqual(w.group.members.map((x) => [x.threadId, x.state]), [[B, "carried"]]);
    assert.deepEqual(w.merges.map((x) => x.pr), [7]);
    assert.deepEqual(m.delivered, [7]);
    assert.match(withHints(w).next, /^group-done: act on every member's result and merge/);
    assert.ok(!s.logs.some((l) => l.event === "skip-settled-final"), "the settled member isn't dropped: the group carries it");
    await s.show(400);
    assert.equal(s.posts.length, 1, "nothing goes out for either thread again");
  });

  it("off: the last member's end goes out at once, merge or not", async () => {
    const m = fakeMerges();
    const s = setup({ wake: { settleSeconds: 0, groupMerges: false }, tracked: groupTracked(), mergeWake: m.bridge });
    await s.start(running(1, 0, { id: A }), running(1, 0, { id: B }));
    m.merging.add(A);
    await s.show(60, completed(1, 0, 60, { id: A }));
    await s.show(90, completed(1, 0, 90, { id: B }));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.group?.members.map((x) => x.state)]), [[B, ["carried"]]]);
  });
});

describe("wake filters: finished work that conflicts with what landed (nudgeEarlyEnd)", () => {
  const conflict = { target: "origin/main", conflicts: [{ file: "src/cart.js", lines: [4, 9] }] };
  const clean = { target: "origin/main", conflicts: [] };
  /** A thread in a worktree whose turns' work is checked with the answers of `landings`, one per turn. */
  function inWorktree(landings, opts) {
    const s = setup({ ...opts, checkLanding: async () => landings.shift() ?? null });
    const at1 = { worktreePath: "/repo-wt-CoreBot-1" };
    s.env.items = [...turn(1), ...turn(2), ...turn(3)];
    return { ...s, first: async () => {
      await s.start(running(1, 0, at1));
      await s.show(60, completed(1, 0, 60, at1));
      await s.show(106);
    }, next: async (n, sec) => {
      await s.show(sec, running(n, sec, at1));
      await s.show(sec + 50, completed(n, sec, sec + 50, at1));
      await s.show(sec + 96);
    } };
  }

  it("the thread is told once to resolve it, and its bot is woken with how that went", async () => {
    const s = inWorktree([conflict, clean]);
    await s.first();
    assert.deepEqual(s.posts, []);
    assert.equal(s.sends.length, 1);
    assert.match(s.sends[0].text, /conflicts with what has landed on origin\/main meanwhile: src\/cart\.js \(lines 4-9\)/);
    assert.equal(s.sentIds[0].kind, "nudge", "never read as the user typing");
    await s.next(2, 110);
    assert.deepEqual(s.posts.map((p) => [p.result.runId, p.result.landing]), [[run(2), { ...clean, resolved: true }]]);
    assert.equal(s.posts[0].earlyEnd, undefined);
  });

  it("one it didn't resolve goes to the bot; a later one, after a clean check, is told again", async () => {
    const s = inWorktree([conflict, conflict, clean]);
    await s.first();
    await s.next(2, 110);
    assert.equal(s.sends.length, 1, "told once only");
    assert.deepEqual(s.posts[0].result.landing, { ...conflict, told: true });
    assert.match(withHints(s.posts[0]).next, /^landing-conflict: .*the thread was told once/);
    await s.next(3, 300);
    assert.deepEqual(s.posts[1].result.landing, { ...clean, resolved: true });
  });

  it("a conflict after one that was resolved is a new one: the thread is told again", async () => {
    const s = inWorktree([conflict, clean, conflict]);
    await s.first();
    await s.next(2, 110);
    await s.next(3, 300);
    assert.equal(s.sends.length, 2);
    assert.equal(s.posts.length, 1);
  });

  it("still says it was resolved when the wake's first send failed", async () => {
    const tries = [];
    const post = async (_entry, payload) => (tries.push(payload.result.landing.resolved), tries.length === 1 ? { ok: false, attempts: 1, error: "HTTP 503" } : { ok: true, status: 200, attempts: 1 });
    const s = inWorktree([conflict, clean, clean], { post });
    await s.first();
    await s.next(2, 110);
    await s.show(400);
    assert.deepEqual(tries, [true, true]);
  });

  it("wakes the bot at once when the thread can't be told: nudges off, a failed send, a dry run", async () => {
    for (const opts of [{ wake: { nudgeEarlyEnd: false } }, { sendFails: true }]) {
      const s = inWorktree([conflict], opts);
      await s.first();
      assert.deepEqual([s.sends.length, s.posts[0]?.result.landing], [0, conflict]);
      assert.match(withHints(s.posts[0]).next, /^landing-conflict: .*have the thread resolve it$/);
    }
    const dry = inWorktree([conflict], { dryRun: true });
    await dry.first();
    assert.equal(dry.sends.length, 0);
  });

  it("a check that fails or finds nothing to land leaves the wake as it was", async () => {
    const s = setup({ checkLanding: async () => Promise.reject(new Error("no git")) });
    s.env.items = turn(1);
    await s.start(running(1, 0, { worktreePath: "/repo-wt-CoreBot-1" }));
    await s.show(60, completed(1, 0, 60, { worktreePath: "/repo-wt-CoreBot-1" }));
    await s.show(106);
    assert.deepEqual([s.posts.length, s.posts[0].result.landing], [1, undefined]);
  });
});
