import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildReadView, stepTitle, USER_TEXT_MAX } from "../lib/backend/t3/thread-read.js";
import { parseLast } from "../lib/cli/flag-values.js";
import { readReadState, saveReadCursor } from "../lib/state/read-state-store.js";

function item(id, type, extra = {}) {
  return { id, type, status: "completed", startedAt: "2026-10-21T00:00:00Z", completedAt: "2026-10-21T00:00:01Z", ...extra };
}

function projection(items, extra = {}) {
  return {
    thread: { title: "T", modelSelection: { model: "m" }, providerInstanceId: "i", settledAt: null, settledOverride: null, archivedAt: null },
    runs: [{ id: "r1", ordinal: 1, status: "completed" }],
    runtimeRequests: [],
    turnItems: [],
    visibleTurnItems: items.map((it, position) => ({ position, item: it })),
    ...extra,
  };
}

const base = [
  item("u1", "user_message", { text: "hello" }),
  item("x1", "reasoning", { text: "thinking" }),
  item("c1", "command_execution", { input: "git status" }),
  item("a1", "assistant_message", { text: "hi there" }),
];

describe("read view", () => {
  it("first read returns every message, no reasoning or tool steps", () => {
    const { view, cursor } = buildReadView(projection(base), undefined, {});
    assert.deepEqual(view.items.map((i) => i.role), ["user", "assistant"]);
    assert.equal(view.count, 2);
    assert.equal(view.state, "completed");
    assert.equal(view.settled, false);
    assert.deepEqual(cursor, { itemId: "a1", position: 3, itemAt: "2026-10-21T00:00:00Z" });
  });

  it("a second read returns only what is new", () => {
    const first = buildReadView(projection(base), undefined, {});
    const more = [...base, item("u2", "user_message", { text: "next" }), item("a2", "assistant_message", { text: "done" })];
    const { view } = buildReadView(projection(more), first.cursor, {});
    assert.deepEqual(view.items.map((i) => i.text), ["next", "done"]);
    const again = buildReadView(projection(more), buildReadView(projection(more), first.cursor, {}).cursor, {});
    assert.equal(again.view.count, 0);
  });

  it("follows the cursor by item id when positions shift", () => {
    const first = buildReadView(projection(base), undefined, {});
    const shifted = [item("old", "user_message", { text: "inserted" }), ...base, item("a2", "assistant_message", { text: "new" })];
    const { view } = buildReadView(projection(shifted), first.cursor, {});
    assert.deepEqual(view.items.map((i) => i.text), ["new"]);
  });

  it("does not skip a new reply after the last-read message was removed (rollback)", () => {
    const at = (m) => ({ startedAt: `2026-10-21T10:0${m}:00Z` });
    const before = [
      item("u1", "user_message", { text: "q1", ...at(0) }),
      item("a1", "assistant_message", { text: "r1", ...at(1) }),
      item("u2", "user_message", { text: "q2", ...at(2) }),
      item("a2", "assistant_message", { text: "r2", ...at(3) }),
    ];
    const { cursor } = buildReadView(projection(before), undefined, {});
    assert.equal(cursor.itemId, "a2");
    // Rolled back to after r1, then a new question and reply: both land at lower positions.
    const after = [...before.slice(0, 2), item("u3", "user_message", { text: "q3", ...at(5) }), item("a3", "assistant_message", { text: "r3", ...at(6) })];
    const { view } = buildReadView(projection(after), cursor, {});
    assert.deepEqual(view.items.map((i) => i.text), ["q3", "r3"]);
  });

  it("--steps adds tool steps as titles only", () => {
    const { view } = buildReadView(projection(base), undefined, { steps: true });
    assert.deepEqual(view.items[1], { step: "git status" });
    assert.equal(view.items.length, 3);
  });

  it("--last N returns the last N messages, --all everything", () => {
    const more = [...base, item("a2", "assistant_message", { text: "two" }), item("a3", "assistant_message", { text: "three" })];
    assert.deepEqual(buildReadView(projection(more), { itemId: "a3", position: 5 }, { last: 2 }).view.items.map((i) => i.text), ["two", "three"]);
    assert.equal(buildReadView(projection(more), { itemId: "a3", position: 5 }, { all: true }).view.count, 4);
  });

  it("cuts long user prompts but keeps assistant text", () => {
    const long = "x".repeat(USER_TEXT_MAX + 50);
    const { view } = buildReadView(projection([item("u", "user_message", { text: long }), item("a", "assistant_message", { text: long })]), undefined, {});
    assert.equal(view.items[0].truncated, true);
    assert.equal(view.items[0].text.length, USER_TEXT_MAX + 1);
    assert.equal(view.items[1].text, long);
  });

  it("does not move the cursor past a message still streaming", () => {
    const items = [...base, item("a2", "assistant_message", { text: "partial", streaming: true, status: "running" })];
    const { view, cursor } = buildReadView(projection(items), undefined, {});
    assert.equal(view.items.at(-1).streaming, true);
    assert.deepEqual(cursor, { itemId: "a1", position: 3, itemAt: "2026-10-21T00:00:00Z" });
  });

  it("shows pending questions with their options and approvals with their decisions", () => {
    const p = projection(base, {
      runtimeRequests: [
        { id: "rq", kind: "user_input", status: "pending", responseCapability: { type: "live" } },
        { id: "ra", kind: "command", status: "pending", responseCapability: { type: "live" } },
      ],
      turnItems: [
        { type: "user_input_request", requestId: "rq", questions: [{ id: "q1", header: "H", question: "Pick?", options: [{ label: "A", description: "" }] }] },
        { type: "approval_request", requestId: "ra", requestKind: "command", prompt: "rm -rf build", options: [{ decision: "accept", label: "Yes" }, { decision: "decline", label: "No" }] },
      ],
    });
    const { view } = buildReadView(p, undefined, {});
    assert.deepEqual(view.waiting, [
      { type: "question", requestId: "rq", questions: [{ id: "q1", header: "H", question: "Pick?", options: ["A"] }] },
      {
        type: "approval",
        requestId: "ra",
        kind: "command",
        detail: "rm -rf build",
        decisions: ["accept", "decline"],
        risk: "high",
        riskReasons: ["recursive delete", "delete files"],
      },
    ]);
  });

  it("reports settled and archived", () => {
    const p = projection(base);
    p.thread.settledOverride = "settled";
    p.thread.archivedAt = "2026-10-21T00:00:00Z";
    const { view } = buildReadView(p, undefined, {});
    assert.equal(view.settled, true);
    assert.equal(view.archived, true);
  });

  it("labels the message T3 posts with a question's answer as from the bot that answered it, else the user", () => {
    const items = ["rq1", "rq2"].map((id) =>
      item(id, "user_message", { text: "Which color?\nBlue", messageId: `async-answer:${id}`, createdBy: "user", creationSource: "web" }));
    const sent = { messages: new Map(), requests: new Map([["rq1", "CoreBot"]]) };
    assert.deepEqual(buildReadView(projection(items), undefined, { sent }).view.items.map((i) => i.from), ["CoreBot", "user"]);
  });

  it("labels each user message as from this bot, another bot, or the user", () => {
    const items = [
      item("u1", "user_message", { text: "launch prompt", messageId: "m-bot", createdBy: "user" }),
      item("u2", "user_message", { text: "typed in the app", messageId: "m-app", createdBy: "user" }),
      item("u3", "user_message", { text: "other bot", messageId: "m-other", createdBy: "user" }),
      item("u4", "user_message", { text: "scheduled", messageId: "m-sys", createdBy: "system" }),
      item("u5", "user_message", { text: "Continue where you left off.", messageId: "m-nudge", createdBy: "user" }),
    ];
    const sent = {
      messages: new Map([["m-bot", "CoreBot"], ["m-other", "ScribeBot"], ["m-nudge", "CoreBot"]]),
      messageKinds: new Map([["m-nudge", "nudge"]]),
    };
    const { view } = buildReadView(projection(items), undefined, { sent });
    assert.deepEqual(view.items.map((i) => [i.from, i.nudge]), [["CoreBot", undefined], ["user", undefined], ["ScribeBot", undefined], ["system", undefined], ["watcher", true]]);
    // Without a sent log every user message counts as the user's.
    assert.deepEqual(buildReadView(projection(items.slice(0, 2)), undefined, {}).view.items.map((i) => i.from), ["user", "user"]);
  });

  it("makes a wait that was resolved since the last read obvious", () => {
    const resolvedQ = {
      id: "rq",
      kind: "user_input",
      status: "resolved",
      createdAt: "2026-10-21T09:00:00.000Z",
      resolvedAt: "2026-10-21T09:05:00.000Z",
      answers: { q1: "Blue" },
    };
    const p = projection(base, { runtimeRequests: [resolvedQ] });
    const before = { itemId: "a1", position: 3, readAt: "2026-10-21T09:01:00.000Z" };
    const { view } = buildReadView(p, before, {});
    assert.deepEqual(view.waiting, []);
    assert.deepEqual(view.answered, [
      { type: "question", requestId: "rq", status: "answered", resolvedAt: "2026-10-21T09:05:00.000Z", by: "user", answers: { q1: "Blue" } },
    ]);
    assert.match(view.note, /Nothing is waiting: the question was already answered by user/);

    const byBot = buildReadView(p, before, { sent: { messages: new Map(), requests: new Map([["rq", "CoreBot"]]) } }).view;
    assert.equal(byBot.answered[0].by, "CoreBot");

    // Already reported: a read after it was resolved shows nothing.
    const later = buildReadView(p, { ...before, readAt: "2026-10-21T09:06:00.000Z" }, {}).view;
    assert.equal(later.answered, undefined);
    assert.equal(later.note, undefined);
  });

  it("a request T3 cancelled is reported without a 'by'", () => {
    const p = projection(base, {
      runtimeRequests: [{ id: "ra", kind: "command", status: "cancelled", resolvedAt: "2026-10-21T09:05:00.000Z" }],
    });
    const { view } = buildReadView(p, undefined, {});
    assert.equal(view.answered[0].by, undefined);
    assert.match(view.note, /approval was cancelled/);
  });

  it("names tool steps briefly", () => {
    assert.equal(stepTitle({ type: "dynamic_tool", toolName: "Bash", input: { description: "Run tests" } }), "Bash: Run tests");
    assert.equal(stepTitle({ type: "file_change", fileName: "a.js" }), "edit a.js");
  });

  it("validates --last", () => {
    assert.equal(parseLast("3"), 3);
    assert.throws(() => parseLast("0"), /positive/);
    assert.throws(() => parseLast("x"), /positive/);
  });
});

describe("read positions", () => {
  it("are stored per bot and per thread", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-read-"));
    const deps = { readStateFile: path.join(dir, "Grok.read.json") };
    saveReadCursor("Grok", "t1", { itemId: "a1", position: 3 }, deps);
    saveReadCursor("Grok", "t2", { itemId: "b1", position: 1 }, deps);
    const state = readReadState("Grok", deps);
    assert.equal(state.threads.t1.itemId, "a1");
    assert.equal(state.threads.t2.position, 1);
    assert.deepEqual(readReadState("Other", { readStateFile: path.join(dir, "Other.read.json") }), { threads: {}, readAt: {} });
  });

  it("still report a request answered while the previous read was in flight", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-read-"));
    const deps = { readStateFile: path.join(dir, "Grok.read.json") };
    const pending = { id: "rq", kind: "user_input", status: "pending", createdAt: "2020-01-01T00:00:00.000Z" };
    const first = buildReadView(projection(base, { runtimeRequests: [pending] }), undefined, {});
    assert.equal(first.view.waiting.length, 1);
    saveReadCursor("Grok", "t1", first.cursor, deps);
    // Answered in the app after the projection was fetched but before the cursor was saved.
    const resolved = { ...pending, status: "resolved", resolvedAt: "2020-01-01T00:00:05.000Z", answers: { q1: "Red" } };
    const second = buildReadView(projection(base, { runtimeRequests: [resolved] }), readReadState("Grok", deps).threads.t1, {});
    assert.equal(second.view.answered?.[0]?.requestId, "rq");
    assert.match(second.view.note, /already answered by user/);
    saveReadCursor("Grok", "t1", second.cursor, deps);
    const third = buildReadView(projection(base, { runtimeRequests: [resolved] }), readReadState("Grok", deps).threads.t1, {});
    assert.equal(third.view.answered, undefined, "reported once");
  });
});
