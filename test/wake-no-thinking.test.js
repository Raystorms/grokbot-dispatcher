// An agent's thinking never reaches a wake or `read`: per backend (T3, Claude Code, Codex), a turn that interleaves
// thinking and text, or ends on a thinking block, gives only the assistant's visible final message.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { CLAUDE_SESSION_UUID } from "./fixtures.js";
import { withHome } from "./cli-env.js";
import { setup, shell, projection, RUN, T_DONE, at, MIN } from "./wake-helpers.js";
import { approvalBlock, buildWakeResult } from "../lib/wake/result.js";
import { readableItems } from "../lib/backend/t3/thread-read.js";
import { transcriptItems } from "../lib/backend/claude/transcript.js";
import { run as runHook, visibleMessageText } from "../lib/cli/commands/hook.js";
import { claimHookEvents } from "../lib/sessions/hook-events.js";
import { applyHookEvent, sessionProjection } from "../lib/sessions/session-feed.js";
import { lastAgentMessage, notificationEvents, turnsEvents } from "../lib/backend/codex/feed.js";
import { readEntries } from "../lib/backend/codex/read.js";

const THOUGHT = "THINKING-not-for-the-bot";
const noThought = (value) => assert.equal(JSON.stringify(value).includes(THOUGHT), false, JSON.stringify(value).slice(0, 300));

describe("no thinking in wakes: T3", () => {
  const item = (position, type, extra) => ({ position, item: { id: `i${position}`, type, runId: RUN, completedAt: T_DONE, ...extra } });

  it("a run that interleaves reasoning and text, then ends on reasoning, wakes with its last visible message", async () => {
    const proj = projection({
      visibleTurnItems: [
        item(1, "reasoning", { text: `${THOUGHT} 1` }),
        item(2, "assistant_message", { text: "Looking at the tests." }),
        item(3, "reasoning", { text: `${THOUGHT} 2` }),
        item(4, "assistant_message", { text: "All green: opened the PR." }),
        item(5, "reasoning", { text: `${THOUGHT} 3` }),
      ],
    });
    const { core, posts } = setup({ fetchResultProjection: async () => proj });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].result.lastMessage.text, "All green: opened the PR.");
    noThought(posts[0]);
  });

  it("a run with nothing but reasoning has no message, not its thinking nor an older run's text", () => {
    const proj = projection({
      visibleTurnItems: [
        { position: 1, item: { type: "assistant_message", runId: "run:thread:a:ordinal:2", text: "older", completedAt: at(-MIN) } },
        item(2, "reasoning", { text: THOUGHT }),
      ],
    });
    const r = buildWakeResult({ status: "completed", shellThread: {}, projection: proj, runId: RUN });
    assert.equal(r.lastMessage, null);
    noThought(r);
  });

  it("read leaves reasoning out, with steps too", () => {
    const proj = { visibleTurnItems: [item(1, "reasoning", { text: THOUGHT }), item(2, "assistant_message", { text: "Done." })] };
    noThought(readableItems(proj, { steps: true }));
  });

  it("an approval's detail never takes a reasoning item that shares the request's native id", () => {
    const proj = {
      runtimeRequests: [{ id: "req_1", kind: "command", status: "pending", nativeRequestRef: { nativeId: "n1" } }],
      turnItems: [
        { type: "reasoning", nativeItemRef: { nativeId: "n1" }, input: THOUGHT, text: THOUGHT },
        { type: "command_execution", nativeItemRef: { nativeId: "n1" }, input: "npm test" },
        { type: "approval_request", requestId: "req_1", prompt: "Run a command?" },
      ],
    };
    const block = approvalBlock({ projection: proj, requestId: "req_1" });
    assert.match(block.detail, /npm test/);
    noThought(block);
  });
});

describe("no thinking in wakes: Claude Code", () => {
  const line = (uuid, parentUuid, type, content) => ({ uuid, parentUuid, type, timestamp: T_DONE, message: { role: type, content } });

  it("the transcript gives text blocks only: thinking and redacted thinking are dropped, also at the turn's end", () => {
    const records = [
      line("u1", null, "user", "Fix the build"),
      line("a1", "u1", "assistant", [{ type: "thinking", thinking: THOUGHT, signature: "sig" }]),
      line("a2", "a1", "assistant", [{ type: "text", text: "Checking the logs." }]),
      line("a3", "a2", "assistant", [{ type: "redacted_thinking", data: THOUGHT }, { type: "tool_use", name: "Bash", input: { command: "npm test" } }]),
      line("a4", "a3", "assistant", [{ type: "text", text: "Fixed." }, { type: "thinking", thinking: THOUGHT }]),
      line("a5", "a4", "assistant", [{ type: "thinking", thinking: THOUGHT }]),
    ];
    const items = transcriptItems(records, { steps: true });
    assert.deepEqual(items.filter((i) => i.kind === "assistant").map((i) => i.text), ["Checking the logs.", "Fixed."]);
    noThought(items);
  });

  it("the Stop hook's message keeps only its text, whatever shape it comes in", () => {
    assert.equal(visibleMessageText("Plain text."), "Plain text.");
    assert.equal(visibleMessageText([{ type: "thinking", thinking: THOUGHT }, { type: "text", text: "Visible." }]), "Visible.");
    assert.equal(visibleMessageText({ content: [{ type: "text", text: "A" }, { type: "redacted_thinking", data: THOUGHT }, { type: "text", text: "B" }] }), "A\nB");
    assert.equal(visibleMessageText([{ type: "thinking", thinking: THOUGHT }]), undefined, "a turn that ends on thinking has no message");
    assert.equal(visibleMessageText({ thinking: THOUGHT }), undefined);
  });

  it("a hook given thinking blocks writes no thinking, and the wake built from it has none", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "gd-nothink-"));
    await withHome(home, async () => {
      const stdin = (input) => ({ stdin: Readable.from([JSON.stringify({ session_id: CLAUDE_SESSION_UUID, ...input })]) });
      const values = { backend: "claude", event: "turn-ended" };
      await runHook({ values }, "hook", stdin({ last_assistant_message: [{ type: "thinking", thinking: THOUGHT }, { type: "text", text: "Shipped." }] }));
      await runHook({ values }, "hook", stdin({ last_assistant_message: [{ type: "thinking", thinking: THOUGHT }] }));
      const { events } = claimHookEvents("claude");
      assert.deepEqual(events.map((e) => e.message ?? null), ["Shipped.", null]);
      noThought(events);
      let rec = { threadId: "th_1", backend: "claude", state: "busy", activity: { turn: 1, runStatus: "running", runStartedAt: T_DONE } };
      rec = applyHookEvent(rec, { ...events[0], id: "e1" });
      const r = buildWakeResult({ status: "completed", shellThread: {}, projection: sessionProjection(rec), runId: "th_1:turn:1" });
      assert.equal(r.lastMessage.text, "Shipped.");
    });
  });
});

describe("no thinking in wakes: Codex", () => {
  const reasoning = (id) => ({ id, type: "reasoning", summary: [THOUGHT], content: [THOUGHT] });
  const agent = (id, text, phase) => ({ id, type: "agentMessage", text, ...(phase ? { phase } : {}) });

  it("a turn's end carries its final agent message, never its reasoning, also when it ends on reasoning", () => {
    const items = [reasoning("r1"), agent("m1", "Working on it.", "commentary"), reasoning("r2"), agent("m2", "Merged-ready.", "final_answer"), reasoning("r3")];
    assert.equal(lastAgentMessage(items), "Merged-ready.");
    const batch = notificationEvents("turn/completed", { threadId: "s1", turn: { id: "t1", status: "completed", completedAt: 1, items } }, () => false);
    assert.equal(batch.candidates[0].event.message, "Merged-ready.");
    noThought(batch);
  });

  it("a turn with only reasoning ends with no message", () => {
    const batch = notificationEvents("turn/completed", { threadId: "s1", turn: { id: "t1", status: "completed", completedAt: 1, items: [reasoning("r1")] } }, () => false);
    assert.equal("message" in batch.candidates[0].event, false);
    const caught = turnsEvents("s1", [{ id: "t1", status: "completed", startedAt: 1, items: [reasoning("r1"), agent("m1", "Visible.")] }], () => false);
    assert.equal(caught.candidates.at(-1).event.message, "Visible.");
    noThought(caught);
  });

  it("read shows agent messages and steps, never reasoning", () => {
    const turns = [{ id: "t1", status: "completed", startedAt: 1, completedAt: 2, items: [reasoning("r1"), agent("m1", "Done."), reasoning("r2")] }];
    const entries = readEntries(turns, { steps: true });
    assert.deepEqual(entries.map((e) => e.entry.text), ["Done."]);
    noThought(entries);
  });
});
