// `send --fold` (T3): a follow-up appended to the bot's own message still queued in the thread (T3's `queued-run.edit`),
// so both run as one turn and the thread ends in one wake instead of two; anything else is sent as usual.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FOLD_SEPARATOR, foldTarget, sendThreadFollowUp } from "../lib/backend/t3/thread-control.js";
import { parseArgv } from "../lib/cli/parse-args.js";
import { commandHelpFor } from "../lib/cli/help.js";
import { CLAUDE_TOGGLE_CACHE, CODEX_FAST_CACHE, SESSION_TOKEN } from "./fixtures.js";

/** T3 over a fake WebSocket: answers projection reads from `projections` (the last one repeats) and records dispatches. */
function fakeT3({ projections, refuseEdit = false }) {
  const log = { rpc: [], dispatched: [] };
  const queue = [...projections];
  class FakeWs {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      log.rpc.push(msg.tag);
      let exit = { _tag: "Success", value: undefined };
      if (msg.tag === "orchestration.getThreadProjection") exit.value = queue.length > 1 ? queue.shift() : queue[0];
      else if (msg.tag === "orchestration.dispatchCommand") {
        log.dispatched.push(msg.payload);
        if (msg.payload.type === "queued-run.edit" && refuseEdit) exit = { _tag: "Failure", cause: { message: `Run ${msg.payload.runId} is not queued.` } };
        else exit.value = { sequence: 9 };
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

/** A thread whose run r2 is going and whose run r3 (message m3) waits queued behind it. */
const steering = (o = {}) => ({
  runs: [
    { id: "r2", status: "running", providerThreadId: "pt", userMessageId: "m2" },
    { id: "r3", status: "queued", userMessageId: "m3", ...o.run },
  ],
  messages: [
    { id: "m2", role: "user", text: "Fix the tests." },
    { id: "m3", role: "user", text: "Then open a PR.", ...o.message },
  ],
  providerThreads: [{ id: "pt", providerSessionId: "ps" }],
  providerSessions: [{ id: "ps", capabilities: { turns: { supportsActiveSteering: true, supportsQueuedMessages: true } } }],
});
const mine = (id) => id === "m2" || id === "m3";

describe("send --fast over T3", () => {
  it("queues a new turn with Fast and the existing options while a plain send still steers", async () => {
    const options = [{ id: "reasoningEffort", value: "high" }, { id: "anotherOption", value: true }];
    const selection = { instanceId: "codex", model: "m1", options: [...options, { id: "serviceTier", value: "default" }] };
    const { log, deps } = fakeT3({ projections: [{ ...steering(), thread: { modelSelection: selection } }] });

    await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Plain follow-up", deps);
    const fast = await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Fast follow-up", { ...deps, fast: true, caches: { codex: CODEX_FAST_CACHE } });
    assert.equal(log.dispatched[0].dispatchMode.type, "steer_active");
    assert.equal(Object.hasOwn(log.dispatched[0], "modelSelection"), false);
    assert.equal(log.dispatched[1].type, "message.dispatch");
    assert.equal(fast.queued, true);
    assert.equal(log.dispatched[1].dispatchMode.type, "queue_after_active");
    assert.deepEqual(log.dispatched[1].modelSelection, { ...selection, options: [...options, { id: "serviceTier", value: "priority" }] });
  });

  it("uses the latest selection after upload and keeps unrequested booleans and effort", async () => {
    const thread = (fast) => ({ ...steering(), thread: { modelSelection: { instanceId: "claudeAgent", model: "both", options: [
      { id: "effort", value: "high" }, { id: "fastMode", value: fast }, { id: "ultracode", value: true },
    ] } } });
    const { log, deps } = fakeT3({ projections: [thread(false), thread(true)] });
    const options = { ...deps, ultracode: false, caches: { claudeAgent: CLAUDE_TOGGLE_CACHE } };
    await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...options, attachments: [{}], uploadAttachments: async () => [{ id: "file", name: "a.txt" }] });
    assert.equal(log.dispatched[0].dispatchMode.type, "queue_after_active");
    assert.deepEqual(log.dispatched[0].modelSelection.options, [
      { id: "effort", value: "high" }, { id: "fastMode", value: true }, { id: "ultracode", value: false },
    ]);
    const preview = await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...options, fast: false, dryRun: true });
    assert.deepEqual(preview.modelSelection.options.slice(1), [{ id: "fastMode", value: false }, { id: "ultracode", value: false }]);
    assert.equal(log.dispatched.length, 1);
  });

  it("builds a second change on the previous queued selection, skipping messages that follow the thread", async () => {
    const current = { instanceId: "claudeAgent", model: "both", options: [{ id: "fastMode", value: false }] };
    const active = steering();
    active.runs.pop();
    const { log, deps } = fakeT3({ projections: [{ ...active, thread: { modelSelection: current } }] });
    const caches = { claudeAgent: CLAUDE_TOGGLE_CACHE };
    await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...deps, caches, fast: true });
    const first = log.dispatched[0].modelSelection;
    const queued = steering({ run: { modelSelection: first, ordinal: 3, queuePosition: 4 } });
    queued.thread = { modelSelection: { instanceId: "codex", model: "m2" } };
    queued.runs.push({ status: "queued", ordinal: 4, queuePosition: 3, userMessageId: "m4", modelSelection: current });
    queued.runs.push({ status: "queued", ordinal: 5, userMessageId: "m5", modelSelection: current });
    queued.messages.push({ id: "m5", followsThreadSelection: true });
    const second = fakeT3({ projections: [queued] });
    await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Again", { ...second.deps, caches, ultracode: true });
    assert.deepEqual(second.log.dispatched[0].modelSelection, {
      ...current, options: [{ id: "fastMode", value: true }, { id: "ultracode", value: true }],
    });
    queued.providerSessions[0].capabilities.turns.supportsActiveSteering = false;
    const preview = await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...second.deps, dryRun: true });
    assert.deepEqual(preview.modelSelection, first);
    assert.equal(second.log.dispatched.length, 1);
  });

  it("previews a queued edit without dispatching or uploading", async () => {
    const modelSelection = { instanceId: "codex", model: "m1" };
    const { log, deps } = fakeT3({ projections: [steering({ run: { modelSelection } })] });
    const preview = (attachments) => sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...deps, attachments, dryRun: true, fold: true, ownMessage: mine });
    assert.deepEqual(await preview([]), { dryRun: true, dispatchMode: "queued-run.edit", foldedInto: "r3", modelSelection });
    assert.equal((await preview([{}])).dispatchMode, "steer_active");
    assert.deepEqual(log.dispatched, []);
  });

  it("starts on the thread model ahead of a held queue, including when a turn ends during upload", async () => {
    const current = { instanceId: "claudeAgent", model: "both" };
    const held = { queueHeld: true, modelSelection: { instanceId: "codex", model: "m1" } };
    const active = { ...steering({ run: held }), thread: { modelSelection: current } };
    const idle = { ...active, runs: [{ ...active.runs[0], status: "interrupted" }, active.runs[1]] };
    const caches = { claudeAgent: CLAUDE_TOGGLE_CACHE, codex: CODEX_FAST_CACHE };
    const { log, deps } = fakeT3({ projections: [active, idle] });
    await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", {
      ...deps, caches, fast: true, attachments: [{}], uploadAttachments: async () => [{ id: "file", name: "a.txt" }],
    });
    assert.equal(log.dispatched[0].dispatchMode.type, "start_immediately");
    assert.deepEqual(log.dispatched[0].modelSelection, { ...current, options: [{ id: "fastMode", value: true }] });
    const preview = await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...deps, dryRun: true });
    assert.deepEqual(preview.modelSelection, current);
    await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Again", { ...deps, caches, ultracode: false });
    assert.deepEqual(log.dispatched[1].modelSelection, { ...current, options: [{ id: "ultracode", value: false }] });
  });

  it("inherits a runnable queued change between turns but leaves a usage-blocked queue alone", async () => {
    const current = { instanceId: "claudeAgent", model: "both", options: [{ id: "fastMode", value: false }] };
    const pending = { ...current, options: [{ id: "fastMode", value: true }] };
    const queued = { id: "r2", status: "queued", userMessageId: "m2", modelSelection: pending };
    const previous = { id: "r1", status: "completed", providerInstanceId: current.instanceId };
    const projection = { thread: { modelSelection: current }, runs: [previous, queued] };
    const { log, deps } = fakeT3({ projections: [projection] });
    const options = { ...deps, caches: { claudeAgent: CLAUDE_TOGGLE_CACHE }, ultracode: true };
    const preview = await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...options, dryRun: true });
    assert.equal(preview.dispatchMode, "queue_after_active");
    assert.deepEqual(preview.modelSelection.options, [...pending.options, { id: "ultracode", value: true }]);
    await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", options);
    assert.deepEqual(log.dispatched[0].modelSelection, preview.modelSelection);
    assert.equal(log.dispatched[0].dispatchMode.type, preview.dispatchMode);

    previous.status = "failed";
    projection.turnItems = [{ type: "error", runId: previous.id, failure: { class: "usage_limit" } }];
    await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", options);
    assert.equal(log.dispatched[1].dispatchMode.type, "start_immediately");
    assert.deepEqual(log.dispatched[1].modelSelection.options, [...current.options, { id: "ultracode", value: true }]);
  });

  it("previews a restart on the current model", async () => {
    const current = { instanceId: "claudeAgent", model: "both" };
    const projection = steering({ run: { modelSelection: { instanceId: "codex", model: "m1" } } });
    projection.thread = { modelSelection: current };
    projection.providerSessions[0].capabilities.turns = { supportsSteeringByInterruptRestart: true };
    const { deps } = fakeT3({ projections: [projection] });
    const preview = await sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...deps, dryRun: true });
    assert.equal(preview.dispatchMode, "restart_active");
    assert.deepEqual(preview.modelSelection, current);
  });

  it("never steers an off request when the active provider cannot queue", async () => {
    const projection = { ...steering(), thread: { modelSelection: { instanceId: "codex", model: "m1" } } };
    projection.providerSessions[0].capabilities.turns.supportsQueuedMessages = false;
    const { log, deps } = fakeT3({ projections: [projection] });
    await assert.rejects(sendThreadFollowUp(SESSION_TOKEN, "th_1", "Go", { ...deps, fast: false, caches: { codex: CODEX_FAST_CACHE } }), /cannot queue/);
    assert.deepEqual(log.dispatched, []);
  });

  it("sends nothing if the thread's current Codex model has no Fast tier", async () => {
    const { log, deps } = fakeT3({ projections: [{ thread: { modelSelection: { instanceId: "codex", model: "m2" } } }] });
    await assert.rejects(sendThreadFollowUp(SESSION_TOKEN, "th_1", "Fast follow-up", { ...deps, fast: true, caches: { codex: CODEX_FAST_CACHE } }), /does not offer the Fast service tier/);
    assert.deepEqual(log.dispatched, []);
  });
});

describe("send --fold: what it folds into (foldTarget)", () => {
  it("the latest queued run, when its message is the bot's own plain message", () => {
    assert.equal(foldTarget(steering(), mine)?.run.id, "r3");
    assert.equal(foldTarget(steering(), () => false), null, "a message the user typed is never edited");
    assert.equal(foldTarget(steering({ message: { delegatedCompletion: { taskId: "t" } } }), mine), null, "a delegated task's result");
    assert.equal(foldTarget(steering({ message: { notification: { kind: "monitor" } } }), mine), null, "T3's own notification");
    assert.equal(foldTarget(steering({ message: { context: { guest: { name: "x" } } } }), mine), null, "a guest's message");
    assert.equal(foldTarget(steering({ run: { queueHeld: true } }), mine), null, "a held queue won't start");
    assert.equal(foldTarget(steering({ message: { truncated: true } }), mine), null, "a text shown cut would lose its end");
    // Never an earlier queued run: the follow-up would run ahead of what was queued after it.
    const twoQueued = steering();
    twoQueued.runs.push({ id: "r4", status: "queued", userMessageId: "m4", queueHeld: true });
    twoQueued.messages.push({ id: "m4", role: "user", text: "Then tag a release." });
    assert.equal(foldTarget(twoQueued, (id) => mine(id) || id === "m4"), null);
    assert.equal(foldTarget({ runs: [{ id: "r1", status: "running", userMessageId: "m1" }], messages: [{ id: "m1", text: "x" }] }, () => true), null, "nothing queued");
  });
});

describe("send --fold: sendThreadFollowUp", () => {
  it("appends the follow-up to the bot's queued message: one queued-run.edit, no new run", async () => {
    const { log, deps } = fakeT3({ projections: [steering()] });
    const before = [];
    const out = await sendThreadFollowUp("tok", "th", "And update the docs.", { ...deps, fold: true, ownMessage: mine, beforeDispatch: (id) => before.push(id) });
    assert.equal(log.dispatched.length, 1);
    assert.deepEqual({ ...log.dispatched[0], commandId: undefined }, { type: "queued-run.edit", commandId: undefined, threadId: "th", runId: "r3", text: `Then open a PR.${FOLD_SEPARATOR}And update the docs.` });
    assert.deepEqual(before, ["m3"], "the message keeps its id, recorded as the bot's before the edit");
    assert.equal(out.foldedInto, "r3");
    assert.equal(out.messageId, "m3");
    assert.equal(out.followUpMode, "fold");
  });

  it("nothing of the bot's queued: sent as usual (steered into the running turn here)", async () => {
    const { log, deps } = fakeT3({ projections: [steering()] });
    const out = await sendThreadFollowUp("tok", "th", "x", { ...deps, fold: true, ownMessage: () => false });
    assert.equal(log.dispatched[0].type, "message.dispatch");
    assert.equal(log.dispatched[0].dispatchMode.type, "steer_active");
    assert.equal(out.foldedInto, undefined);
    assert.equal(out.foldRefused, undefined);
    assert.equal(log.rpc.filter((t) => t === "orchestration.getThreadProjection").length, 1, "nothing tried: the thread is read once");
  });

  it("T3 refuses the edit (the run started meanwhile): sent as usual against the thread as it is now", async () => {
    const started = { ...steering(), runs: [{ id: "r2", status: "completed", userMessageId: "m2" }, { id: "r3", status: "running", providerThreadId: "pt", userMessageId: "m3" }] };
    const { log, deps } = fakeT3({ projections: [steering(), started], refuseEdit: true });
    const out = await sendThreadFollowUp("tok", "th", "x", { ...deps, fold: true, ownMessage: mine });
    assert.deepEqual(log.dispatched.map((d) => d.type), ["queued-run.edit", "message.dispatch"]);
    assert.deepEqual(log.dispatched[1].dispatchMode, { type: "steer_active", targetRunId: "r3" });
    assert.equal(out.foldedInto, undefined);
    assert.match(out.foldRefused, /is not queued/, "says why it wasn't folded");
  });

  it("without --fold, or with attachments, a queued message is left alone", async () => {
    const { log, deps } = fakeT3({ projections: [steering()] });
    await sendThreadFollowUp("tok", "th", "x", { ...deps, ownMessage: mine });
    assert.equal(log.dispatched[0].type, "message.dispatch");
  });

  it("is a flag of send, in its help", () => {
    assert.equal(parseArgv(["send", "--fold", "--bot", "b"]).flags.fold, true);
    assert.match(commandHelpFor("send"), /--fold/);
  });
});
