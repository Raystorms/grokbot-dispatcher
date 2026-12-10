// A result wake carries its PR's one-line status (state, mergeable, checks), so most PR wakes need no command; a day-old
// idle thread's wake carries its last message, so it needs no `read` either.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWakePrStatusReader, wakePrStatus } from "../lib/repo/checks.js";
import { buildWakeResult } from "../lib/wake/result.js";
import { wakeHints } from "../lib/wake/hints.js";
import { check, fakeCi, pr, REPO } from "./gh-ci-helpers.js";
import { RUN, shell, projection, setup } from "./wake-helpers.js";
import { flush } from "./helpers/core-harness.js";
import { RESEND_FIRST_MS } from "../lib/watcher/core/constants.js";

const URL = `https://github.com/${REPO}/pull/7`;

describe("wake PR status", () => {
  it("reads the PR's state, head sha, mergeability and its required checks as one line", async () => {
    const gh = fakeCi({ checks: [check("build", "pass"), check("test", "fail"), check("docs", "pending")], required: ["build", "test"] });
    const out = await wakePrStatus(URL, { run: gh.run });
    assert.deepEqual(out, {
      url: URL,
      number: 7,
      state: "OPEN",
      mergeable: "MERGEABLE",
      headSha: "a".repeat(40),
      checks: { passed: 1, failed: 1, pending: 0 },
      line: "PR #7 OPEN, mergeable, checks 1 passed, 1 failed, 0 pending",
    });
    assert.ok(gh.calls.every((c) => c.includes("-R") && c.includes(REPO)), "asked about the link's repository, wherever the watcher runs");
    assert.equal(gh.calls.some((c) => c[0] === "run" || c[0] === "api"), false, "no logs or base history: pr-status has those");
  });

  it("counts every check when the base requires none, and says when there are none", async () => {
    const all = await wakePrStatus(URL, { run: fakeCi({ pr: pr({ isDraft: true, mergeable: "CONFLICTING" }), checks: [check("a", "pass"), check("b", "pending")] }).run });
    assert.equal(all.line, "PR #7 OPEN (draft), conflicting, checks 1 passed, 0 failed, 1 pending");
    assert.equal(all.isDraft, true);
    const none = await wakePrStatus(URL, { run: fakeCi({ checks: [] }).run });
    assert.equal(none.line, "PR #7 OPEN, mergeable, no checks");
  });

  it("the watcher's reader caches a PR for a minute and gives null, never an error, when gh can't answer", async () => {
    const gh = fakeCi({ checks: [check("build", "pass")] });
    let t = 0;
    const read = createWakePrStatusReader({ ttlMs: 60_000, now: () => t }, { run: gh.run });
    await read(URL);
    await read(URL);
    assert.equal(gh.count("pr", "view"), 1, "one read per minute");
    t = 61_000;
    await read(URL);
    assert.equal(gh.count("pr", "view"), 2);
    const broken = createWakePrStatusReader({}, { run: async () => ({ code: 1, stdout: "", stderr: "HTTP 502", timedOut: false, ms: 1 }) });
    assert.equal(await broken(URL), null);
    assert.equal(await createWakePrStatusReader()("https://example.com/not-a-pr"), null);
  });

  it("a completed wake with a PR carries its status, and the hint follows it", async () => {
    const seen = [];
    const status = { url: "https://github.com/o/r/pull/9", number: 9, state: "OPEN", mergeable: "MERGEABLE", checks: { passed: 2, failed: 1, pending: 0 }, line: "PR #9 OPEN, mergeable, checks 2 passed, 1 failed, 0 pending" };
    const { core, posts } = setup({ prStatusForWake: async (url) => (seen.push(url), status) });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [], pullRequests: [{ url: "https://github.com/o/r/pull/9" }] })] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    assert.deepEqual(seen, ["https://github.com/o/r/pull/9"]);
    assert.deepEqual(posts[0].result.pr, status);
    assert.equal(wakeHints(posts[0]).next, "pr-checks-failed: have the thread fix them");
    assert.equal(wakeHints({ ...posts[0], result: { ...posts[0].result, pr: { ...status, state: "MERGED" } } }).next, "pr-merged: settle the thread");
    assert.equal(wakeHints({ ...posts[0], result: { ...posts[0].result, pr: { ...status, checks: { passed: 3, failed: 0, pending: 0 } } } }).next, "pr-ready: review and merge");
  });

  it("a PR status that can't be read leaves it out and still sends the wake; a thread without a PR asks for none", async () => {
    const { core, posts, logs } = setup({ prStatusForWake: async () => { throw new Error("gh missing"); } });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [], pullRequests: [{ url: "https://github.com/o/r/pull/9" }] })] });
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    assert.equal(Object.hasOwn(posts[0].result, "pr"), false);
    assert.ok(logs.some((l) => l.event === "pr-status-failed"));

    let asked = 0;
    const plain = setup({ prStatusForWake: async () => (asked++, null), fetchResultProjection: async () => projection({ visibleTurnItems: [{ position: 1, item: { id: "m", type: "assistant_message", runId: RUN, text: "Done, no PR." } }] }) });
    plain.core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await plain.core.evaluate();
    await flush();
    assert.equal(plain.posts.length, 1);
    assert.equal(asked, 0);
  });
});

describe("a question wake carries the thread's PR status", () => {
  it("as `pr`, since it has no result block; a thread without a PR asks for none", async () => {
    const status = { url: "https://github.com/o/r/pull/9", number: 9, state: "OPEN", mergeable: "MERGEABLE", headSha: "a".repeat(40), checks: { passed: 1, failed: 0, pending: 0 }, line: "PR #9 OPEN, mergeable, checks 1 passed, 0 failed, 0 pending" };
    const asking = (o = {}) => shell({ status: "running", activeRunId: RUN, latestRunCompletedAt: null, pendingBackgroundTasks: [], pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: "2026-10-23T09:20:00Z" }, ...o });
    const { core, posts } = setup({ prStatusForWake: async () => status });
    core.applyHttpSnapshot({ threads: [asking({ pullRequests: [{ url: "https://github.com/o/r/pull/9" }] })] });
    await core.evaluate();
    await flush();
    const q = posts.find((p) => p.status === "question-pending");
    assert.ok(q, "the question went out");
    assert.deepEqual(q.pr, status);

    let asked = 0;
    const plain = setup({ prStatusForWake: async () => (asked++, status) });
    plain.core.applyHttpSnapshot({ threads: [asking()] });
    await plain.core.evaluate();
    await flush();
    assert.equal(Object.hasOwn(plain.posts.find((p) => p.status === "question-pending"), "pr"), false);
    assert.equal(asked, 0);
  });

  it("a re-send of the unread question reads the PR again, never the first wake's (review fix)", async () => {
    let pending = 3;
    const status = () => ({ url: "https://github.com/o/r/pull/9", number: 9, state: "OPEN", mergeable: "MERGEABLE", headSha: "a".repeat(40), checks: { passed: 3 - pending, failed: 0, pending }, line: "PR #9" });
    const s = setup({ prStatusForWake: async () => status() });
    const asking = shell({ status: "running", activeRunId: RUN, latestRunCompletedAt: null, pendingBackgroundTasks: [], pullRequests: [{ url: "https://github.com/o/r/pull/9" }], pendingRuntimeRequest: { id: "q1", kind: "user_input", createdAt: "2026-10-23T09:20:00Z" } });
    s.core.applyHttpSnapshot({ threads: [asking] });
    await s.core.evaluate();
    await flush();
    assert.equal(s.posts.at(-1).pr.checks.pending, 3);
    pending = 0;
    await s.tick(RESEND_FIRST_MS + 1000);
    await s.core.evaluate();
    await flush();
    const again = s.posts.at(-1);
    assert.equal(again.resend, 1);
    assert.equal(again.pr.checks.pending, 0);
  });
});

describe("wake PR status from the thread's record (Codex review)", () => {
  it("a turn that names no PR still gets the status of the PR the thread store has for it", async () => {
    const seen = [];
    const { core, posts } = setup({
      prStatusForWake: async (url) => (seen.push(url), { url, number: 4, state: "OPEN", mergeable: "MERGEABLE", checks: { passed: 1, failed: 0, pending: 0 }, line: "PR #4 OPEN, mergeable, checks 1 passed, 0 failed, 0 pending" }),
      recordedPrUrls: () => ["not a link", "https://github.com/o/r/pull/4"],
      fetchResultProjection: async () => projection({ visibleTurnItems: [{ position: 1, item: { id: "m", type: "assistant_message", runId: RUN, text: "Fixed the review comment." } }] }),
    });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [] })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(seen, ["https://github.com/o/r/pull/4"]);
    assert.equal(posts[0].result.pr.number, 4);
  });
});

describe("idle-unsettled wake carries the thread's last message", () => {
  const proj = projection({ visibleTurnItems: [{ position: 1, item: { id: "m", type: "assistant_message", runId: RUN, text: "All done; the PR is up." } }] });

  it("builds a result from the thread's last message, and needs no read when it is whole", () => {
    const r = buildWakeResult({ status: "idle-unsettled", shellThread: shell(), projection: proj, runId: "none" });
    assert.equal(r.reason, "idle");
    assert.equal(r.runId, null, "an idle key with no run names none");
    assert.equal(r.lastMessage.text, "All done; the PR is up.");
    assert.deepEqual(wakeHints({ status: "idle-unsettled", result: r }), {
      readNeeded: false,
      readNote: "Complete: result.lastMessage.text is the thread's whole last message (23 characters), and this wake holds everything needed to act. No read is needed.",
      next: "idle: settle or follow up",
    });
    assert.equal(wakeHints({ status: "idle-unsettled", result: { ...r, partial: true } }).readReason, "thread-idle");
    assert.equal(wakeHints({ status: "idle-unsettled", result: { ...r, lastMessage: { ...r.lastMessage, truncated: true } } }).readReason, "thread-idle");
  });

  it("the watcher sends it with a result block, so the bot can settle or follow up without a read", async () => {
    const { core, posts } = setup({ state: { createdAt: "2020-01-01T00:00:00.000Z", threads: {} }, fetchResultProjection: async () => proj });
    core.applyHttpSnapshot({ threads: [shell({ latestRunCompletedAt: "2020-06-01T00:00:00.000Z", pendingBackgroundTasks: [] })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["idle-unsettled"]);
    assert.equal(posts[0].result.lastMessage.text, "All done; the PR is up.");
    assert.equal(wakeHints(posts[0]).readNeeded, false);
  });
});
