import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SESSION_TOKEN } from "./fixtures.js";
import { setThreadModel, assertBetweenTurns, buildAnswers, buildArchiveCommand, buildForkCommand, buildModelSelectionCommand, buildRenameCommand, buildSettleCommand, buildUnarchiveCommand, buildUnsettleCommand, forkThread, isThreadSettled, latestForkableRun, respondToApproval, selectPendingRequest, answerThreadQuestion } from "../lib/backend/t3/thread-manage.js";
import { parseAnswersJson } from "../lib/cli/flag-values.js";
import { botTitle } from "../lib/thread-title.js";

const strip = ({ commandId, ...rest }) => {
  assert.equal(typeof commandId, "string");
  return rest;
};

describe("thread management payloads (match T3's web client)", () => {
  it("settle / archive / unarchive carry only type, commandId, threadId", () => {
    assert.deepEqual(strip(buildSettleCommand("t1")), { type: "thread.settle", threadId: "t1" });
    assert.deepEqual(strip(buildArchiveCommand("t1")), { type: "thread.archive", threadId: "t1" });
    assert.deepEqual(strip(buildUnarchiveCommand("t1")), { type: "thread.unarchive", threadId: "t1" });
  });

  it("unsettle sends reason user", () => {
    assert.deepEqual(strip(buildUnsettleCommand("t1")), { type: "thread.unsettle", threadId: "t1", reason: "user" });
  });

  it("rename is a metadata update with only the title", () => {
    assert.deepEqual(strip(buildRenameCommand("t1", "  New name ")), {
      type: "thread.metadata.update",
      threadId: "t1",
      title: "New name",
    });
    assert.throws(() => buildRenameCommand("t1", "  "), /non-empty/);
  });

  it("fork forks from a run into a fresh thread id", () => {
    const cmd = buildForkCommand({ sourceThreadId: "src", runId: "run-2", title: "X fork" });
    const { targetThreadId, ...rest } = strip(cmd);
    assert.match(targetThreadId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(rest, {
      type: "thread.fork",
      createdBy: "user",
      creationSource: "web",
      sourceThreadId: "src",
      sourcePoint: { type: "run", runId: "run-2" },
      title: "X fork",
    });
  });

  it("model switch is thread.model-selection.set", () => {
    const sel = { instanceId: "claudeAgent", model: "claude-haiku-4-5" };
    assert.deepEqual(strip(buildModelSelectionCommand("t1", sel)), {
      type: "thread.model-selection.set",
      threadId: "t1",
      modelSelection: sel,
    });
  });

  it("settled follows T3: settledAt or a settled override", () => {
    assert.equal(isThreadSettled({ settledAt: "2026-10-01T00:00:00Z" }), true);
    assert.equal(isThreadSettled({ settledAt: null, settledOverride: "settled" }), true);
    assert.equal(isThreadSettled({ settledAt: null, settledOverride: "active" }), false);
    assert.equal(isThreadSettled({ settledAt: null, settledOverride: null }), false);
  });
});

describe("botTitle", () => {
  it("puts the bot's name in front", () => {
    assert.equal(botTitle("CoreBot", "Fix noisy auth token"), "CoreBot · Fix noisy auth token");
    assert.equal(botTitle("CoreBot", "  spaced  "), "CoreBot · spaced");
  });

  it("does not add it twice", () => {
    assert.equal(botTitle("CoreBot", "CoreBot · Fix it"), "CoreBot · Fix it");
    assert.equal(botTitle("CoreBot", "corebot · Fix it"), "corebot · Fix it");
    assert.equal(botTitle("CoreBot", "CoreBot·Fix it"), "CoreBot·Fix it");
    assert.equal(botTitle("CoreBot", "CoreBot · Fix it fork"), "CoreBot · Fix it fork");
  });

  it("only treats the exact bot name as the prefix", () => {
    assert.equal(botTitle("Cor", "CoreBot · x"), "Cor · CoreBot · x");
    assert.equal(botTitle("CoreBot", "CoreBot fixes it"), "CoreBot · CoreBot fixes it");
    assert.equal(botTitle("a.b", "axb · t"), "a.b · axb · t");
  });
});

describe("latestForkableRun", () => {
  it("takes the newest finished run", () => {
    const run = latestForkableRun({
      runs: [
        { id: "r1", ordinal: 1, status: "completed" },
        { id: "r3", ordinal: 3, status: "running" },
        { id: "r2", ordinal: 2, status: "interrupted" },
      ],
    });
    assert.equal(run.id, "r2");
    assert.equal(latestForkableRun({ runs: [{ id: "r", ordinal: 1, status: "running" }] }), null);
  });
});

const QUESTIONS = [
  {
    id: "q1",
    header: "Color",
    question: "Which color?",
    options: [
      { label: "Red", description: "warm", value: "red" },
      { label: "Blue", description: "cool" },
    ],
  },
  {
    id: "q2",
    header: "Extras",
    question: "Which extras?",
    multiSelect: true,
    options: [
      { label: "Cheese", description: "" },
      { label: "Ham", description: "" },
    ],
  },
];

describe("buildAnswers (same shape as the UI's answer form)", () => {
  it("maps an option label to its value, or the label when it has none", () => {
    assert.deepEqual(buildAnswers([QUESTIONS[0]], { answer: "red" }), { q1: "red" });
    assert.deepEqual(buildAnswers([QUESTIONS[0]], { answer: "Red" }), { q1: "red" });
    assert.deepEqual(buildAnswers([QUESTIONS[0]], { answer: "blue" }), { q1: "Blue" });
  });

  it("keeps free text as a custom answer", () => {
    assert.deepEqual(buildAnswers([QUESTIONS[0]], { answer: "green please" }), { q1: "green please" });
  });

  it("refuses free text when custom answers are off", () => {
    const q = { ...QUESTIONS[0], allowCustomAnswer: false };
    assert.throws(() => buildAnswers([q], { answer: "green" }), /not an option/);
  });

  it("multi-select gives an array of option values", () => {
    const out = buildAnswers(QUESTIONS, { answers: { q1: "Blue", Extras: ["ham", "Cheese"] } });
    assert.deepEqual(out, { q1: "Blue", q2: ["Ham", "Cheese"] });
  });

  it("accepts 1-based indexes as keys", () => {
    assert.deepEqual(buildAnswers(QUESTIONS, { answers: { 1: "red", 2: "Ham" } }), { q1: "red", q2: ["Ham"] });
  });

  it("requires every question and refuses --answer for several questions", () => {
    assert.throws(() => buildAnswers(QUESTIONS, { answers: { q1: "red" } }), /Missing answer for question q2/);
    assert.throws(() => buildAnswers(QUESTIONS, { answer: "red" }), /2 questions/);
    assert.throws(() => buildAnswers(QUESTIONS, { answers: { nope: "x" } }), /Unknown question/);
  });

  it("parses --answers JSON objects only", () => {
    assert.deepEqual(parseAnswersJson('{"q1":"x"}'), { q1: "x" });
    assert.throws(() => parseAnswersJson("[1]"), /JSON object/);
    assert.throws(() => parseAnswersJson("{"), /not valid JSON/);
    assert.equal(parseAnswersJson(undefined), undefined);
  });
});

const question = { id: "rq", kind: "user_input", status: "pending", responseCapability: { type: "live", providerSessionId: "s" } };
const approval = { id: "ra", kind: "command", status: "pending", responseCapability: { type: "live", providerSessionId: "s" } };

describe("selectPendingRequest keeps answers and approvals apart", () => {
  it("answer never picks an approval and approve never picks a question", () => {
    const projection = { runtimeRequests: [approval] };
    assert.throws(() => selectPendingRequest(projection, { want: "question" }), /no pending question.*approve/);
    assert.equal(selectPendingRequest(projection, { want: "approval" }).id, "ra");
    const q = { runtimeRequests: [question] };
    assert.throws(() => selectPendingRequest(q, { want: "approval" }), /no pending approval.*answer/);
    assert.throws(() => selectPendingRequest(q, { want: "approval", requestId: "rq" }), /is a question/);
    assert.throws(() => selectPendingRequest(projection, { want: "question", requestId: "ra" }), /is an approval/);
  });

  it("asks for --request when several are pending", () => {
    const p = { runtimeRequests: [question, { ...question, id: "rq2" }] };
    assert.throws(() => selectPendingRequest(p, { want: "question" }), /--request/);
    assert.equal(selectPendingRequest(p, { want: "question", requestId: "rq2" }).id, "rq2");
  });

  it("a question that is no longer pending is reported as already answered", () => {
    const resolved = { ...question, status: "resolved", resolvedAt: "2026-10-21T09:00:00.000Z" };
    assert.throws(
      () => selectPendingRequest({ runtimeRequests: [resolved] }, { want: "question" }),
      (e) => e.code === "already-answered" && /Already answered: the question was already answered at 2026-10-21T09:00:00.000Z/.test(e.message),
    );
    assert.throws(
      () => selectPendingRequest({ runtimeRequests: [resolved] }, { want: "question", requestId: "rq" }),
      (e) => e.code === "already-answered",
    );
    const declined = { ...approval, status: "resolved", decision: "decline", resolvedAt: "2026-10-21T09:00:00.000Z" };
    assert.throws(
      () => selectPendingRequest({ runtimeRequests: [declined] }, { want: "approval" }),
      /the approval request was already answered \(decline\)/,
    );
    assert.throws(
      () => selectPendingRequest({ runtimeRequests: [{ ...question, status: "cancelled" }] }, { want: "question" }),
      /already cancelled/,
    );
  });

  it("an unknown request id is not reported as answered", () => {
    assert.throws(() => selectPendingRequest({ runtimeRequests: [] }, { want: "question", requestId: "zz" }), /No pending request zz/);
  });
});

describe("assertBetweenTurns", () => {
  it("refuses while a run is active or something is pending", () => {
    assert.throws(() => assertBetweenTurns({ runs: [{ id: "r", status: "running" }] }, "switch model"), /turn is running/);
    assert.throws(() => assertBetweenTurns({ runs: [], runtimeRequests: [question] }, "switch model"), /question/);
    assertBetweenTurns({ runs: [{ id: "r", status: "completed" }], runtimeRequests: [] }, "switch model");
  });
});

/**
 * Fake WebSocket RPC: getThreadProjection returns `projection` (or the next of an array of
 * projections, one per call); dispatches are recorded, or fail with `dispatchError`.
 */
function fakeRpc(projection, { dispatchError } = {}) {
  const sent = [];
  const projections = Array.isArray(projection) ? [...projection] : null;
  class FakeWs {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const msg = JSON.parse(raw);
      let exit;
      if (msg.tag === "orchestration.getThreadProjection") {
        const value = projections ? (projections.length > 1 ? projections.shift() : projections[0]) : projection;
        exit = { _tag: "Success", value };
      } else if (dispatchError) {
        exit = { _tag: "Failure", cause: { message: dispatchError } };
      } else {
        sent.push(msg.payload);
        exit = { _tag: "Success", value: { sequence: 7 } };
      }
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ _tag: "Exit", requestId: msg.id, exit }) }), 0);
    }
    close() {}
  }
  const deps = {
    WebSocket: FakeWs,
    serverRuntime: { baseUrl: "http://127.0.0.1:1" },
    fetch: async () => ({ ok: true, json: async () => ({ ticket: "t" }) }),
  };
  return { sent, deps };
}

describe("T3 model changes", () => {
  it("previews without dispatch and sends explicit booleans when applied", async () => {
    const previous = { instanceId: "codex", model: "m1" };
    const modelSelection = { instanceId: "claudeAgent", model: "both", options: [{ id: "fastMode", value: false }, { id: "ultracode", value: true }] };
    const { sent, deps } = fakeRpc({ thread: { modelSelection: previous }, runs: [] });
    const args = { threadId: "th_1", modelSelection };
    const preview = await setThreadModel(SESSION_TOKEN, { ...args, dryRun: true }, deps);
    assert.deepEqual(preview, { previous, modelSelection, dryRun: true });
    assert.deepEqual(sent, []);
    await setThreadModel(SESSION_TOKEN, args, deps);
    assert.deepEqual(strip(sent[0]), { type: "thread.model-selection.set", ...args });
  });
});

describe("fork dispatch", () => {
  it("forks the latest finished run under the bot's title", async () => {
    const projection = { thread: { title: "Fix noisy auth token" }, runs: [{ id: "run-1", ordinal: 1, status: "completed" }, { id: "run-2", ordinal: 2, status: "running" }] };
    const { sent, deps } = fakeRpc(projection);
    const out = await forkThread("tok", { threadId: "t1", botName: "CoreBot" }, deps);
    assert.equal(out.runId, "run-1");
    assert.equal(out.title, "CoreBot · Fix noisy auth token fork");
    assert.equal(sent[0].type, "thread.fork");
    assert.equal(sent[0].title, "CoreBot · Fix noisy auth token fork");
    const named = await forkThread("tok", { threadId: "t1", botName: "CoreBot", title: "CoreBot · Retry" }, deps);
    assert.equal(named.title, "CoreBot · Retry");
  });
});

describe("answer / approve dispatch", () => {
  const items = [
    { type: "user_input_request", requestId: "rq", questions: [QUESTIONS[0]] },
    { type: "approval_request", requestId: "ra", requestKind: "command", options: [{ decision: "accept", label: "Yes" }, { decision: "decline", label: "No" }] },
  ];

  it("answer sends runtime-request.respond with answers only", async () => {
    const { sent, deps } = fakeRpc({ runs: [], runtimeRequests: [question], turnItems: items });
    const out = await answerThreadQuestion("tok", { threadId: "t1", answer: "Blue" }, deps);
    assert.equal(out.requestId, "rq");
    assert.deepEqual(strip(sent[0]), { type: "runtime-request.respond", threadId: "t1", requestId: "rq", answers: { q1: "Blue" } });
  });

  it("approve sends runtime-request.respond with a decision only, and checks offered decisions", async () => {
    const { sent, deps } = fakeRpc({ runs: [], runtimeRequests: [approval], turnItems: items });
    await respondToApproval("tok", { threadId: "t1", decision: "accept" }, deps);
    assert.deepEqual(strip(sent[0]), { type: "runtime-request.respond", threadId: "t1", requestId: "ra", decision: "accept" });
    await assert.rejects(respondToApproval("tok", { threadId: "t1", decision: "acceptAlways" }, deps), /not offered/);
    await assert.rejects(respondToApproval("tok", { threadId: "t1" }, deps), /--decision/);
  });

  it("approve --all answers every pending approval, oldest first, and leaves questions alone", async () => {
    const a2 = { ...approval, id: "rb", createdAt: "2026-10-21T09:00:02.000Z" };
    const a1 = { ...approval, createdAt: "2026-10-21T09:00:01.000Z" };
    const both = [...items, { type: "approval_request", requestId: "rb", requestKind: "command", options: [{ decision: "accept" }] }];
    const { sent, deps } = fakeRpc({ runs: [], runtimeRequests: [a2, question, a1], turnItems: both });
    const out = await respondToApproval("tok", { threadId: "t1", decision: "accept", all: true }, deps);
    assert.deepEqual(sent.map((c) => [c.requestId, c.decision]), [["ra", "accept"], ["rb", "accept"]]);
    assert.deepEqual([out.requestIds, out.answered], [["ra", "rb"], 2]);
    await assert.rejects(respondToApproval("tok", { threadId: "t1", decision: "accept", all: true, requestId: "ra" }, deps), /--request <id> or --all/);
  });

  it("approve --all runs beforeDispatch before each answer: one that throws (a takeover partway) stops the rest", async () => {
    const a2 = { ...approval, id: "rb", createdAt: "2026-10-21T09:00:02.000Z" };
    const a1 = { ...approval, createdAt: "2026-10-21T09:00:01.000Z" };
    const both = [...items, { type: "approval_request", requestId: "rb", requestKind: "command", options: [{ decision: "accept" }] }];
    const { sent, deps } = fakeRpc({ runs: [], runtimeRequests: [a2, a1], turnItems: both });
    let calls = 0;
    const beforeDispatch = () => {
      if (++calls === 2) throw Object.assign(new Error("The user has taken it over"), { code: "session-taken-over" });
    };
    await assert.rejects(respondToApproval("tok", { threadId: "t1", decision: "accept", all: true, beforeDispatch }, deps), (e) => e.code === "session-taken-over" && /answered before it: ra/.test(e.message));
    assert.deepEqual(sent.map((c) => c.requestId), ["ra"], "the second was never sent");
    // answer too: nothing sent when it throws.
    const q = fakeRpc({ runs: [], runtimeRequests: [question], turnItems: items });
    await assert.rejects(answerThreadQuestion("tok", { threadId: "t1", answer: "Blue", beforeDispatch: () => { throw new Error("taken over"); } }, q.deps), /taken over/);
    assert.deepEqual(q.sent, []);
  });

  it("checks again right before sending: answered in the app meanwhile → already answered, nothing sent", async () => {
    const answeredInApp = { ...question, status: "resolved", resolvedAt: "2026-10-21T09:00:00.000Z", answers: { q1: "red" } };
    const { sent, deps } = fakeRpc([
      { runs: [], runtimeRequests: [question], turnItems: items },
      { runs: [], runtimeRequests: [answeredInApp], turnItems: items },
    ]);
    await assert.rejects(
      answerThreadQuestion("tok", { threadId: "t1", answer: "Blue" }, deps),
      (e) => e.code === "already-answered" && /Nothing was sent/.test(e.message),
    );
    assert.equal(sent.length, 0);

    const approvedInApp = { ...approval, status: "resolved", decision: "accept", resolvedAt: "2026-10-21T09:00:00.000Z" };
    const second = fakeRpc([
      { runs: [], runtimeRequests: [approval], turnItems: items },
      { runs: [], runtimeRequests: [approvedInApp], turnItems: items },
    ]);
    await assert.rejects(
      respondToApproval("tok", { threadId: "t1", decision: "decline" }, second.deps),
      /Already answered: the approval request was already answered \(accept\)/,
    );
    assert.equal(second.sent.length, 0);
  });

  it("the server's own 'is resolved' rejection is reported as already answered", async () => {
    const { deps } = fakeRpc({ runs: [], runtimeRequests: [question], turnItems: items }, {
      dispatchError: "Runtime request rq is resolved.",
    });
    await assert.rejects(answerThreadQuestion("tok", { threadId: "t1", answer: "Blue" }, deps), (e) => e.code === "already-answered");
  });

  it("a send that fails because it was answered at that moment is reported as already answered, even with a cut-off error", async () => {
    const { deps } = fakeRpc(
      [
        { runs: [], runtimeRequests: [question], turnItems: items },
        { runs: [], runtimeRequests: [question], turnItems: items },
        { runs: [], runtimeRequests: [{ ...question, status: "resolved", resolvedAt: "2026-10-21T09:00:01.000Z" }], turnItems: items },
      ],
      { dispatchError: "{\"_tag\":\"OrchestratorDispatchError\",\"cause\":\"Runtime request runtime-request:provider:…" },
    );
    await assert.rejects(answerThreadQuestion("tok", { threadId: "t1", answer: "Blue" }, deps), (e) => e.code === "already-answered");
  });

  it("other send failures are passed on unchanged", async () => {
    const { deps } = fakeRpc({ runs: [], runtimeRequests: [question], turnItems: items }, { dispatchError: "provider offline" });
    await assert.rejects(answerThreadQuestion("tok", { threadId: "t1", answer: "Blue" }, deps), /provider offline/);
  });

  it("answer refuses when only an approval is pending (no accidental approval)", async () => {
    const { sent, deps } = fakeRpc({ runs: [], runtimeRequests: [approval], turnItems: items });
    await assert.rejects(answerThreadQuestion("tok", { threadId: "t1", answer: "yes" }, deps), /no pending question/);
    assert.equal(sent.length, 0);
  });
});
