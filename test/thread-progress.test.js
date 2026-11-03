// `threads --bot`'s `progress` line: what a busy thread's current turn is doing (lib/backend/t3/progress.js), read
// only for busy threads, each read bounded (lib/cli/commands/threads.js addProgress).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { threadProgress } from "../lib/backend/t3/progress.js";
import { addProgress, PROGRESS_MAX, PROGRESS_TIMEOUT_MS } from "../lib/cli/commands/threads.js";

const RUN1 = "run:th_1:ordinal:1";
const RUN2 = "run:th_1:ordinal:2";
const item = (position, o) => ({ position, item: { id: `i${position}`, runId: RUN2, ...o } });

const projection = (items, runs) => ({
  runs: runs ?? [
    { id: RUN1, ordinal: 1, status: "completed", startedAt: "2026-10-23T09:00:00.000Z" },
    { id: RUN2, ordinal: 2, status: "running", startedAt: "2026-10-23T09:10:00.000Z" },
  ],
  visibleTurnItems: items,
});

describe("threadProgress", () => {
  it("names the step running now, the delegated task still out and the turn's latest message, for the current run only", () => {
    const p = threadProgress(
      projection([
        item(1, { runId: RUN1, type: "assistant_message", text: "an older turn" }),
        item(2, { type: "assistant_message", text: "\nFixing the two failing fixtures.\nThen the docs." }),
        item(3, { type: "file_change", fileName: "a.js", status: "completed", startedAt: "2026-10-23T09:11:00.000Z" }),
        item(4, { type: "subagent", title: "Codex review: fixtures", status: "running" }),
        item(5, { type: "command_execution", input: "npm test", status: "running", startedAt: "2026-10-23T09:12:00.000Z" }),
      ]),
    );
    assert.deepEqual(p, {
      runId: RUN2,
      state: "running",
      since: "2026-10-23T09:10:00.000Z",
      steps: 2,
      step: { title: "npm test", open: true, since: "2026-10-23T09:12:00.000Z" },
      waitingOn: ["Codex review: fixtures"],
      lastMessage: "Fixing the two failing fixtures.",
    });
  });

  it("falls back to the turn's last step, redacts secrets in step titles, and is null without a run", () => {
    const secret = `ghp_${"a".repeat(36)}`;
    const p = threadProgress(projection([item(1, { type: "command_execution", input: `GH_TOKEN=${secret} gh pr view`, status: "completed" })]));
    assert.equal(p.step.open, false);
    assert.ok(!p.step.title.includes(secret), p.step.title);
    assert.equal(p.lastMessage, undefined);
    assert.equal(threadProgress({ runs: [], visibleTurnItems: [] }), null);
  });

  it("a queued run with nothing shown yet is the current one; a latest run that ended is not passed off as current", () => {
    const queued = threadProgress(projection([], [{ id: RUN1, ordinal: 1, status: "completed" }, { id: RUN2, ordinal: 2, status: "queued" }]));
    assert.deepEqual([queued.runId, queued.steps, queued.step], [RUN2, 0, undefined]);
    const ended = projection([item(1, { type: "assistant_message", text: "All done." })], [{ id: RUN2, ordinal: 2, status: "completed" }]);
    assert.equal(threadProgress(ended), null);
  });

  it("redacts before it clips: a token cut at the title's limit leaks no part of it", () => {
    const token = "Q7f".repeat(14);
    const input = `run ${"word ".repeat(15)}${token}`;
    const p = threadProgress(projection([item(1, { type: "command_execution", input, status: "running" })]));
    assert.ok(!p.step.title.includes(token.slice(0, 12)), p.step.title);
    const msg = threadProgress(projection([item(1, { type: "assistant_message", text: `${"done ".repeat(29)}${token}` })]));
    assert.ok(!msg.lastMessage.includes(token.slice(0, 12)), msg.lastMessage);
  });
});

describe("addProgress", () => {
  it("reads only busy, unsettled threads of a backend it has, at most PROGRESS_MAX, and leaves out a read that fails", async () => {
    const asked = [];
    const opts = [];
    const worker = {
      supports: (group) => group === "progress",
      progress: {
        of: async (id, o) => {
          asked.push(id);
          if (id === "th_run") opts.push(o);
          if (id === "th_bad") throw new Error("projection unreadable");
          return { runId: `run:${id}`, steps: 1 };
        },
      },
    };
    const records = [
      { threadId: "th_run", backend: "t3", status: "running" },
      { threadId: "th_done", backend: "t3", status: "completed" },
      { threadId: "th_settled", backend: "t3", status: "running", settled: true },
      { threadId: "th_other", backend: "gone", status: "running" },
      { threadId: "th_cli", backend: "claude", status: "running" },
      { threadId: "th_bad", backend: "t3", status: "queued" },
      ...Array.from({ length: PROGRESS_MAX + 2 }, (_, i) => ({ threadId: `th_${i}`, backend: "t3", status: "running" })),
    ];
    // A backend without the group takes no slot.
    const cli = { supports: () => false, progress: { of: async (id) => (asked.push(id), null) } };
    await addProgress(records, (b) => (b === "t3" ? worker : b === "claude" ? cli : undefined));
    assert.deepEqual(opts, [{ timeoutMs: PROGRESS_TIMEOUT_MS }], "the read itself gives up too");
    assert.deepEqual(records[0].progress, { runId: "run:th_run", steps: 1 });
    for (const r of records.slice(1, 6)) assert.equal(r.progress, undefined, r.threadId);
    assert.equal(asked.length, PROGRESS_MAX);
    assert.ok(!asked.includes("th_done") && !asked.includes("th_settled") && !asked.includes("th_other") && !asked.includes("th_cli"));
  });
});
