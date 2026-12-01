// The bot's wake pool (lib/watcher/core/groups.js, `poolSeconds` in its wake policy): any wake due while another of
// the bot's threads has an end waiting out its settle window, due within the pool window, is held and goes out inside
// that wake (`pooled`, each whole, with its result), so several threads ending close together cost one turn.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { withHints } from "../lib/wake/hints.js";
import { dryRunLogged } from "../lib/watcher/core/send.js";
import { SNOOZE_INDEFINITE_UNTIL } from "../lib/thread-snooze.js";

const SEC = 1000;
const T0 = "2026-10-23T09:00:00.000Z";
const at = (sec) => new Date(Date.parse(T0) + sec * SEC).toISOString();
const run = (id, n) => `run:${id}:ordinal:${n}`;
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

const shell = (id, o = {}) => ({
  id,
  projectId: "proj_1",
  title: `Part ${id}`,
  status: "completed",
  latestRunId: run(id, 1),
  activeRunId: null,
  latestRunRequestedAt: at(0),
  latestRunStartedAt: at(0),
  latestRunCompletedAt: at(1),
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  ...o,
});
const running = (id, n = 1) => shell(id, { status: "running", latestRunId: run(id, n), activeRunId: run(id, n), latestRunCompletedAt: null });
const done = (id, n, sec, o = {}) => shell(id, { latestRunId: run(id, n), latestRunStartedAt: at(sec - 1), latestRunCompletedAt: at(sec), ...o });

/**
 * CoreBot's threads (and any of GuideBot's), on a fake clock: a 45 s settle window and the given pool. `reads`: when
 * the bot last ran `read` on each thread (the read state), set by the test as it goes.
 */
function setup({ wake = { settleSeconds: 45 }, tracked, dryRun = false, onFetch = null, takeovers = null, turnItems = {}, settings = null, stallMs } = {}) {
  const clock = { now: Date.parse(T0) };
  const reads = {};
  const posts = [];
  const logs = [];
  const timers = [];
  const state = { createdAt: "2026-10-23T06:00:00.000Z", threads: {} };
  const core = createWatcherCore({
    pendingWork,
    state,
    persist: () => {},
    readTracked: () => tracked ?? ["th_a", "th_b", "th_c"].map((threadId) => ({ bot: "CoreBot", threadId })),
    readConfig: () => ({
      bots: { CoreBot: { url: "https://hooks.example/x", key: "k", header: "Authorization" }, GuideBot: { url: "https://hooks.example/y", key: "k", header: "Authorization" } },
      wake: { CoreBot: wake, GuideBot: wake },
    }),
    ...(settings ? { readSettings: () => settings.value } : {}),
    ...(stallMs ? { stallMs } : {}),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    readAtOf: () => reads,
    dryRun,
    // Takeover detection, with a takeover file in memory, when the test gives one.
    ...(takeovers
      ? {
          fetchProjection: async () => ({ visibleTurnItems: [] }),
          readSent: () => ({ messages: new Map(), requests: new Map() }),
          readTakeovers: () => ({ threads: takeovers }),
          updateTakeover: (id, fn) => {
            const next = fn(takeovers[id]);
            if (next) takeovers[id] = next;
            else delete takeovers[id];
            return next;
          },
        }
      : {}),
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection: async (threadId) => (await onFetch?.(threadId), {
      runs: [],
      turnItems: turnItems[threadId] ?? [],
      visibleTurnItems: [{ position: 1, item: { id: `m_${threadId}`, type: "assistant_message", runId: run(threadId, 1), text: `Done with ${threadId}.`, completedAt: at(1) } }],
    }),
  });
  let seq = 1;
  /** At `sec`, the threads shown change (if any); timers due by then fire; a few passes run. */
  const show = async (sec, ...shown) => {
    clock.now = Date.parse(at(sec));
    if (shown.length) core.applyStreamValues(shown.map((thread) => ({ kind: "thread.updated", sequence: ++seq, thread })));
    for (let i = 0; i < 3; i++) {
      for (const t of timers.splice(0)) {
        if (t.due <= clock.now) t.fn();
        else timers.push(t);
      }
      await core.evaluate();
      await flush();
    }
  };
  const start = async (...shown) => {
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: shown });
    await core.evaluate();
    await flush();
  };
  return { core, posts, logs, state, show, start, clock, reads };
}

describe("wake pool", () => {
  it("a pool-held end the bot read, of a thread snoozed meanwhile, is told by that read: not folded into its next wake", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(55);
    s.reads.th_a = at(58);
    await s.show(60, done("th_a", 1, 10, { snoozedUntil: SNOOZE_INDEFINITE_UNTIL }));
    assert.ok(s.logs.some((l) => l.event === "wake-held-read" && l.threadId === "th_a"));
    await s.show(200, running("th_a", 2));
    await s.show(300, done("th_a", 2, 300));
    await s.show(400);
    const next = s.posts.find((p) => p.threadId === "th_a");
    assert.deepEqual([next?.status, next?.foldedEnds], ["completed", undefined]);
  });

  it("no wake is pooled to wait for a snoozed thread's end, which never goes out while it is snoozed", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10, { snoozedUntil: SNOOZE_INDEFINITE_UNTIL }));
    await s.show(30, done("th_b", 1, 30));
    await s.show(76); // B is due (45 s after its end); A's end is held, not due.
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled?.length ?? 0]), [["th_b", 0]], "B goes out on time, alone");
    assert.equal(s.state.threads.th_a.outcome, "paused");
  });

  it("a pool-held end of a thread snoozed meanwhile is never carried, and not replayed after unsnooze", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(55); // A is pool-held, waiting for B.
    assert.equal(s.state.threads.th_a.outcome, "pool-held");
    await s.show(60, done("th_a", 1, 10, { snoozedUntil: SNOOZE_INDEFINITE_UNTIL }));
    assert.equal(s.state.threads.th_a.outcome, "paused", "recorded as seen");
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled?.length ?? 0]), [["th_b", 0]], "B goes out alone");
    await s.show(200, done("th_a", 1, 10));
    await s.show(400);
    assert.deepEqual(s.posts.map((p) => p.threadId), ["th_b"], "A's end is not replayed after unsnooze");
    // A's next wake after unsnooze lists the end held when the snooze landed, so the bot still hears of it.
    await s.show(500, done("th_a", 2, 500));
    await s.show(600);
    const next = s.posts.find((p) => p.threadId === "th_a");
    assert.ok(next, "A's next end wakes as usual");
    assert.ok(JSON.stringify(next).includes(run("th_a", 1)), "and carries the end held at the snooze");
  });

  it("two threads ending 20 s apart: one wake, carrying the first one's whole result, never sent again", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(55); // A is due (45 s after its end); B is due at 75 s: A waits for it.
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "wake-pool-held" && l.threadId === "th_a"));
    assert.ok(s.core.idle() === false, "a pooled wake is something still to send");
    await s.show(76);
    assert.equal(s.posts.length, 1);
    const [wake] = s.posts;
    assert.equal(wake.threadId, "th_b");
    assert.deepEqual(wake.pooled.map((p) => [p.threadId, p.status, p.runId]), [["th_a", "completed", run("th_a", 1)]]);
    assert.match(wake.pooled[0].result.lastMessage.text, /Done with th_a/);
    assert.equal(withHints(wake).readNeeded, false, "everything the bot needs for both threads is in the wake");
    const hinted = withHints(wake);
    assert.equal(hinted.next, "This wake covers 2 threads: report each one (see threads). This thread: completed: review the result");
    assert.equal(Object.keys(hinted)[0], "threads", "the list of threads comes first");
    assert.deepEqual(hinted.threads, [
      { threadId: "th_b", title: "Part th_b", status: "completed", next: "completed: review the result" },
      { threadId: "th_a", title: "Part th_a", status: "completed", next: "completed: review the result" },
    ]);
    assert.equal(s.state.threads.th_a.outcome, "pool-released");
    assert.equal(s.state.threads.th_b.payload.pooled, undefined, "the state file keeps no pooled ends: a re-send is about B alone");
    // Read straight from the state: the carried ids are an audit field of the record, which no reader exposes.
    assert.deepEqual(s.state.threads.th_b.pooledThreadIds, ["th_a"], "the sent record keeps the ids of what it carried");
    assert.equal(s.state.threads.th_b.payload.threads, undefined, "and no list of them in the payload a re-send reads");
    // Nothing more, however long they sit (A is told: no unwoken stall either).
    await s.show(4000, done("th_a", 1, 10), done("th_b", 1, 30));
    assert.equal(s.posts.length, 1);
    assert.equal(s.core.idle(), false, "C still works");
    await s.show(4010, done("th_c", 1, 4010));
    await s.show(4100);
    assert.deepEqual(s.posts.map((p) => p.threadId), ["th_b", "th_c"]);
    assert.equal(s.core.idle(), true, "nothing running, nothing to send");
  });

  it("a held end the bot read after it goes as a short entry, without its result, and is never re-sent", async () => {
    const fetched = [];
    const s = setup({ wake: { settleSeconds: 45, resend: "all" }, onFetch: (id) => fetched.push(id) });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(55);
    assert.deepEqual(s.posts, [], "A waits for B");
    s.reads.th_a = at(60);
    fetched.length = 0;
    await s.show(76);
    assert.equal(s.posts.length, 1);
    const [wake] = s.posts;
    assert.equal(wake.threadId, "th_b");
    assert.deepEqual(wake.pooled, [{ threadId: "th_a", title: "Part th_a", status: "completed", alreadyRead: true, readAt: at(60) }]);
    assert.ok(!fetched.includes("th_a"), "A's result isn't read again for B's wake");
    const hinted = withHints(wake);
    assert.equal(hinted.readNeeded, false);
    assert.deepEqual(hinted.threads[1], { threadId: "th_a", title: "Part th_a", status: "completed", next: "already-read: you read this thread after this end; nothing new in it" });
    // Under `resend: all`, B's own wake may be re-sent; A's never is.
    await s.show(76 + 31 * 60);
    await s.show(76 + 62 * 60);
    assert.ok(s.posts.slice(1).every((p) => p.threadId !== "th_a" && !p.pooled), JSON.stringify(s.posts.slice(1).map((p) => p.threadId)));
  });

  it("a held end told by the bot's read isn't sent by itself when its thread shows it again after a request", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    s.reads.th_a = at(60);
    await s.show(76);
    await s.show(100, done("th_a", 1, 10, { pendingRuntimeRequest: { id: "req_1", kind: "user-input", createdAt: at(99), questions: [{ id: "q", question: "Which?" }] } }));
    await s.show(200);
    await s.show(300, done("th_a", 1, 10));
    await s.show(400);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status]), [["th_b", "completed"], ["th_a", "approval-pending"]]);
  });

  it("a held end the bot read before it is carried whole, as before", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    s.reads.th_a = at(5);
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(76);
    const [a] = s.posts[0].pooled;
    assert.deepEqual([a.threadId, a.alreadyRead], ["th_a", undefined]);
    assert.match(a.result.lastMessage.text, /Done with th_a/);
  });

  it("a held plan waiting for approval that the bot read is still carried whole: it still waits on the bot", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10, { hasActionableProposedPlan: true }));
    await s.show(30, done("th_b", 1, 30));
    s.reads.th_a = at(60);
    await s.show(76);
    const a = s.posts.flatMap((p) => p.pooled ?? []).find((p) => p.threadId === "th_a");
    assert.deepEqual([a?.awaiting, a?.alreadyRead], ["plan-ready", undefined]);
  });

  it("a held end the bot read, with nothing else held to carry it: no wake at all", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    s.reads.th_a = at(58);
    // B starts again before its end goes out: nothing is due, so A would go out by itself, but the bot has it.
    await s.show(60, running("th_b", 2));
    await s.show(200);
    assert.deepEqual(s.posts, []);
    assert.ok(s.logs.some((l) => l.event === "wake-held-read" && l.threadId === "th_a"));
    assert.equal(s.core.idle(), false, "B still works");
  });

  it("an end with nothing else due within the window goes out alone, as before", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(56);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_a", undefined]]);
    // B ends long after: its own wake.
    await s.show(200, done("th_b", 1, 200));
    await s.show(246);
    assert.deepEqual(s.posts.map((p) => p.threadId), ["th_a", "th_b"]);
  });

  it("a held end goes out by itself at the window's close when the other thread went on working", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    assert.deepEqual(s.posts, []);
    // B starts again by itself before its end goes out: it isn't due any more, so A goes out alone.
    await s.show(60, running("th_b", 2));
    await s.show(87);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status]), [["th_a", "completed"]]);
    assert.ok(s.logs.some((l) => l.event === "wake-pool-release" && l.threadId === "th_a"));
  });

  it("a question is pooled too: held while another end is due, then carried whole, with hints of its own", async () => {
    const turnItems = { th_c: [{ type: "user_input_request", requestId: "req_1", questions: [{ id: "q1", question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }] }] };
    const s = setup({ turnItems });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    const asking = shell("th_c", { status: "running", latestRunId: run("th_c", 1), activeRunId: run("th_c", 1), latestRunCompletedAt: null, pendingRuntimeRequest: { id: "req_1", kind: "user_input" } });
    await s.show(60, asking);
    assert.deepEqual(s.posts, [], "B is due at 75 s, within the window: the question waits for it");
    assert.equal(s.state.threads.th_c.outcome, "pool-held");
    await s.show(76, asking);
    assert.equal(s.posts.length, 1, "one wake for all three");
    const [wake] = s.posts;
    assert.equal(wake.threadId, "th_b");
    assert.deepEqual(wake.pooled.map((p) => [p.threadId, p.status]), [["th_a", "completed"], ["th_c", "question-pending"]]);
    const ask = wake.pooled[1];
    assert.equal(ask.question.questions[0].question, "Which database?", "the question whole: the bot can answer without a read");
    assert.deepEqual(ask.question.questions[0].options.map((o) => o.label), ["Postgres", "SQLite"]);
    assert.equal(ask.bot, undefined, "nothing about the wake that carries it");
    const hinted = withHints(wake);
    assert.equal(hinted.readNeeded, false);
    assert.deepEqual(hinted.pooled.map((p) => [p.readNeeded, p.next]), [[false, "completed: review the result"], [false, "question: answer"]]);
    assert.match(hinted.next, /^This wake covers 3 threads: report each one/);
    assert.deepEqual(hinted.threads.map((t) => [t.threadId, t.status, t.next]), [
      ["th_b", "completed", "completed: review the result"],
      ["th_a", "completed", "completed: review the result"],
      ["th_c", "question-pending", "question: answer"],
    ]);
    assert.equal(JSON.stringify(hinted).match(/Which database\?/g).length, 1, "the list carries no copy of what a pooled entry holds");
    // An audit field of the record (see the first test).
    assert.deepEqual(s.state.threads.th_b.pooledThreadIds, ["th_a", "th_c"]);
    assert.equal(s.state.threads.th_c.outcome, "pool-released");
    await s.show(300, asking);
    assert.equal(s.posts.length, 1, "never sent again while it waits");
  });

  it("a pooled question still unread is re-sent by itself, as any question", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(30, done("th_b", 1, 30));
    const asking = shell("th_c", { status: "running", latestRunId: run("th_c", 1), activeRunId: run("th_c", 1), latestRunCompletedAt: null, pendingRuntimeRequest: { id: "req_1", kind: "user_input" } });
    await s.show(60, asking);
    await s.show(76, asking);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled?.map((x) => x.threadId)]), [["th_b", ["th_c"]]]);
    await s.show(76 + 31 * 60, asking);
    assert.deepEqual(s.posts.slice(1).map((p) => [p.threadId, p.status, p.resend, p.pooled]), [["th_c", "question-pending", 1, undefined]]);
  });

  it("a stall of a follow-up queued behind pending work is pooled and carried, not taken for moved on (Codex review)", async () => {
    const s = setup({ stallMs: 20 * SEC });
    const subagent = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "review", childThreadId: "thread:delegated-task:x" };
    const queued = shell("th_c", {
      status: "queued",
      latestRunId: run("th_c", 2),
      latestRunRequestedAt: at(0),
      latestRunStartedAt: null,
      latestRunCompletedAt: null,
      pendingBackgroundTasks: [subagent],
    });
    await s.start(running("th_a"), running("th_b"), queued);
    await s.show(30, done("th_b", 1, 30));
    await s.show(66, queued);
    await s.show(76, queued);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled?.map((x) => [x.threadId, x.status])]), [["th_b", [["th_c", "stalled"]]]]);
    // What it waits on is in the entry; with the thread's last message whole, no read is needed for it.
    const entry = withHints(s.posts[0]).pooled[0];
    assert.deepEqual(entry.pendingTasks, [{ kind: "subagent", description: "review" }]);
    assert.equal(entry.readNeeded, !(entry.result?.lastMessage && !entry.result.lastMessage.truncated && !entry.result.partial));
  });

  it("a question recorded over a pause, answered while held, is dropped though its thread shows the end the pause covers (Codex review)", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(30, done("th_b", 1, 30));
    const asking = shell("th_c", { status: "running", latestRunId: run("th_c", 1), activeRunId: run("th_c", 1), latestRunCompletedAt: null, pendingRuntimeRequest: { id: "req_2", kind: "user_input" } });
    await s.show(60, asking);
    assert.equal(s.state.threads.th_c.outcome, "pool-held");
    // As delivery.js records a question over a pause: it stands for the end the pause covered too.
    s.state.threads.th_c.covers = `completed:${run("th_c", 1)}`;
    // Answered, and the thread is back at that very end.
    await s.show(70, done("th_c", 1, 5));
    await s.show(76, done("th_c", 1, 5));
    const carried = s.posts.flatMap((p) => p.pooled ?? []).map((p) => p.status);
    assert.ok(!carried.includes("question-pending"), "the answered question is not carried");
    assert.ok(!s.posts.some((p) => p.status === "question-pending"), "nor sent by itself");
  });

  it("a carried question answered back to the end its pause covered is not re-sent (Codex review)", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(30, done("th_b", 1, 30));
    const asking = shell("th_c", { status: "running", latestRunId: run("th_c", 1), activeRunId: run("th_c", 1), latestRunCompletedAt: null, pendingRuntimeRequest: { id: "req_3", kind: "user_input" } });
    await s.show(60, asking);
    await s.show(76, asking);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled?.map((x) => x.status)]), [["th_b", ["question-pending"]]]);
    // As delivery.js records a question over a pause: it stands for the end the pause covered too.
    s.state.threads.th_c.covers = `completed:${run("th_c", 1)}`;
    await s.show(80, done("th_c", 1, 5));
    await s.show(76 + 31 * 60, done("th_c", 1, 5));
    assert.equal(s.posts.length, 1, "answered: nothing re-sent");
  });

  it("no wake waits in the pool for the end of a thread the user has stepped into", async () => {
    const takeovers = {};
    const s = setup({ takeovers });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    // The user takes B while its end waits out its settle window: that end won't go out while they have it.
    takeovers.th_b = { bot: "CoreBot", state: "taken-over", at: at(40) };
    await s.show(40);
    await s.show(56);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_a", undefined]]);
  });

  it("a held end released behind a later wake that already told the bot of it is let go: recorded superseded, never carried", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    // Direct state reads and writes: the hold is a record, and the release is meant to replace it (no reader exposes it).
    assert.equal(s.state.threads.th_a.outcome, "pool-held");
    // Meanwhile an unwoken stall about A's run went out (an older watcher's, kept in the state file): it stood for that end.
    s.state.woken.th_a = { [`${run("th_a", 1)}|stalled`]: { sentAt: at(40), resends: 0, at: at(40), unwoken: true } };
    await s.show(60, running("th_b", 2));
    await s.show(87);
    assert.deepEqual(s.posts, []);
    assert.equal(s.state.threads.th_a.outcome, "superseded");
    await s.show(100, done("th_b", 2, 100));
    await s.show(150);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_b", undefined]]);
    assert.equal(s.logs.filter((l) => l.event === "skip-stale" && l.threadId === "th_a").length, 1);
  });

  it("a pause wake held while its compaction still runs past its cap is carried, not dropped (Codex review)", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c", 2));
    await s.show(30, done("th_b", 1, 30));
    // Seeded as the pause controller and a pool hold leave them (the controller itself is off in this setup): the
    // pause waits on its compaction run, which still runs, so the thread derives nothing yet.
    const wakeKey = `paused-low-usage:${run("th_c", 1)}`;
    s.state.pauses = { th_c: { bot: "CoreBot", wakeKey, awaitRunId: run("th_c", 2), woken: true } };
    s.state.threads.th_c = {
      bot: "CoreBot",
      key: wakeKey,
      status: "paused-low-usage",
      at: at(60),
      heldAt: at(60),
      outcome: "pool-held",
      payload: { bot: "CoreBot", threadId: "th_c", title: "Part th_c", status: "paused-low-usage", reason: "paused-low-usage", at: at(60), resetAt: null, resumeAt: null, compacted: "unknown" },
    };
    await s.show(60, running("th_c", 2));
    await s.show(76, running("th_c", 2));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled?.map((x) => [x.threadId, x.status])]), [["th_b", [["th_c", "paused-low-usage"]]]]);
  });

  it("a carried limit stop says whether its resume is armed as of now, not as when it was held (Codex review)", async () => {
    // `all` sends a limit stop T3 resumes by itself (`act` folds it), pooled here by the bot's own window.
    const s = setup({ wake: { wakePolicy: "all", settleSeconds: 45, poolSeconds: 30 } });
    const resetAt = at(3600);
    const limited = (autoResume) =>
      done("th_a", 1, 50, { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: resetAt, limitRecovery: { autoResume, runId: run("th_a", 1), resetAt } });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(30, done("th_b", 1, 30));
    await s.show(50, limited(true));
    assert.equal(s.state.threads.th_a?.outcome, "pool-held", "B is due at 75 s, within the window");
    assert.equal(s.state.threads.th_a.payload.autoResume, true);
    // The resume is turned off (in T3, or the bot's `auto-resume --off`) while the stop is held.
    await s.show(60, limited(false));
    await s.show(76, limited(false));
    const entry = s.posts.flatMap((p) => p.pooled ?? []).find((p) => p.threadId === "th_a");
    assert.ok(entry, "carried");
    assert.deepEqual([entry.status, entry.autoResume, entry.resumeAt], ["limit", false, null]);
    assert.equal(withHints(s.posts[0]).pooled[0].next, `limit: resume after ${resetAt}`);
  });

  it("a held end the bot read is still carried whole when a limit notice is folded into it: a `read` doesn't show that", async () => {
    const s = setup();
    const resetAt = at(3600);
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    // A limit stop T3 resumes by itself wakes nobody: folded into A's next wake.
    await s.show(5, done("th_a", 1, 5, { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: resetAt, limitRecovery: { autoResume: true, runId: run("th_a", 1), resetAt } }));
    await s.show(6, running("th_a", 2));
    await s.show(10, done("th_a", 2, 10));
    await s.show(30, done("th_b", 1, 30));
    s.reads.th_a = at(60);
    await s.show(76);
    const a = s.posts.flatMap((p) => p.pooled ?? []).find((p) => p.threadId === "th_a");
    assert.deepEqual([a?.alreadyRead, a?.foldedEnds?.map((e) => [e.status, e.resetAt])], [undefined, [["limit", resetAt]]]);
  });

  it("a held limit stop the bot read is still carried whole: a `read` doesn't show its reset or resume", async () => {
    const s = setup({ wake: { wakePolicy: "all", settleSeconds: 45, poolSeconds: 30 } });
    const resetAt = at(3600);
    const limited = done("th_a", 1, 50, { status: "failed", lastErrorClass: "usage_limit", usageLimitResetAt: resetAt, limitRecovery: { autoResume: false, runId: run("th_a", 1), resetAt } });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(30, done("th_b", 1, 30));
    await s.show(50, limited);
    s.reads.th_a = at(60);
    await s.show(76, limited);
    const entry = s.posts.flatMap((p) => p.pooled ?? []).find((p) => p.threadId === "th_a");
    assert.deepEqual([entry?.status, entry?.alreadyRead, entry?.resetAt, entry?.autoResume], ["limit", undefined, resetAt, false]);
  });

  it("a failed run is pooled like a completed one, with its error and result", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10, { status: "failed", lastError: "tests failed: 3 of 40" }));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    assert.deepEqual(s.posts, []);
    await s.show(76);
    assert.equal(s.posts.length, 1);
    const [entry] = s.posts[0].pooled;
    assert.deepEqual([entry.threadId, entry.status, entry.projectId], ["th_a", "failed", "proj_1"]);
    assert.equal(typeof entry.reason, "string", "every field of the wake it would have been");
    assert.match(entry.result.error ?? "", /tests failed/);
    assert.equal(withHints(s.posts[0]).pooled[0].next, "failed: inspect");
  });

  it("an approval answered while it is held is dropped: never sent, nothing folded", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(30, done("th_b", 1, 30));
    const approving = shell("th_c", { status: "running", latestRunId: run("th_c", 1), activeRunId: run("th_c", 1), latestRunCompletedAt: null, pendingRuntimeRequest: { id: "req_9", kind: "command" } });
    await s.show(60, approving);
    // Its own gather window first (approvalPoolSeconds), then held for the pool.
    await s.show(65, approving);
    assert.equal(s.state.threads.th_c.outcome, "pool-held");
    await s.show(66, running("th_c"));
    await s.show(76, running("th_c"));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_b", undefined]]);
    await s.show(200, done("th_c", 1, 200));
    await s.show(250);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status, p.foldedEnds]), [["th_b", "completed", undefined], ["th_c", "completed", undefined]]);
  });

  it("a held failure the thread moved on from is folded into its next wake", async () => {
    const s = setup();
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10, { status: "failed", lastError: "boom" }));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(60, running("th_a", 2));
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_b", undefined]]);
    await s.show(100, done("th_a", 2, 100));
    await s.show(150);
    const a = s.posts.find((p) => p.threadId === "th_a");
    assert.deepEqual(a.foldedEnds?.map((e) => [e.status, e.runId]), [["failed", run("th_a", 1)]]);
  });

  it("settings.json's wakePoolSeconds is the window of a bot that set none, read on every pass", async () => {
    // Ends 40 s apart: past the built-in 30 s, within a 60 s default.
    const settings = { value: { wakePoolSeconds: 60 } };
    const s = setup({ settings });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(50, done("th_b", 1, 50));
    await s.show(56);
    assert.deepEqual(s.posts, [], "B is due at 95 s, within 60 s");
    await s.show(96);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled?.map((x) => x.threadId)]), [["th_b", ["th_a"]]]);

    // Turned off there (0): each end at once, as soon as the setting is read.
    settings.value = { wakePoolSeconds: 0 };
    await s.show(200, done("th_a", 2, 200));
    await s.show(210, done("th_c", 1, 210));
    await s.show(246);
    assert.deepEqual(s.posts.slice(1).map((p) => [p.threadId, p.pooled]), [["th_a", undefined]]);

    // A bot's own window wins over it.
    const own = setup({ wake: { settleSeconds: 45, poolSeconds: 0 }, settings: { value: { wakePoolSeconds: 60 } } });
    await own.start(running("th_a"), running("th_b"));
    await own.show(10, done("th_a", 1, 10));
    await own.show(30, done("th_b", 1, 30));
    await own.show(56);
    assert.deepEqual(own.posts.map((p) => p.threadId), ["th_a"]);
  });

  it("pools only one bot's own threads, and is off with poolSeconds 0 or the all policy", async () => {
    const tracked = [
      { bot: "CoreBot", threadId: "th_a" },
      { bot: "GuideBot", threadId: "th_b" },
    ];
    const s = setup({ tracked });
    await s.start(running("th_a"), running("th_b"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_a", undefined], ["th_b", undefined]]);

    for (const wake of [{ settleSeconds: 45, poolSeconds: 0 }, { wakePolicy: "all", settleSeconds: 45 }]) {
      const o = setup({ wake });
      await o.start(running("th_a"), running("th_b"));
      await o.show(10, done("th_a", 1, 10));
      await o.show(30, done("th_b", 1, 30));
      await o.show(56);
      await o.show(76);
      assert.deepEqual(o.posts.map((p) => [p.threadId, p.pooled]), [["th_a", undefined], ["th_b", undefined]], JSON.stringify(wake));
    }
  });

  it("with settledFinal send, a held end of a thread settled meanwhile goes out by itself as its final wake, not pooled", async () => {
    const s = setup({ wake: { settleSeconds: 45, settledFinal: "send" } });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(60, done("th_a", 1, 10, { settledAt: at(60) }));
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.status, p.final]), [["th_a", "completed", true]], "at once, on the settle");
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled, p.final]), [["th_a", undefined, true], ["th_b", undefined, undefined]]);
  });

  it("a dry run logs the one pooled wake it would send", async () => {
    const s = setup({ dryRun: true });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(76);
    const dry = s.logs.filter((l) => l.event === "notify-dry-run");
    assert.deepEqual(dry.map((l) => [l.payload.threadId, l.payload.pooled?.map((p) => p.threadId)]), [["th_b", ["th_a"]]]);
    assert.deepEqual(s.posts, []);
  });

  it("a dry run of the same events ends in the same state as a real watcher, but for `dry-run` in place of `notified`", async () => {
    /** One script: an end pooled, the wake carrying it, a request waiting on the user, a settle, then that thread's end. */
    const script = async (s) => {
      await s.start(running("th_a"), running("th_b"), running("th_c"));
      await s.show(10, done("th_a", 1, 10));
      await s.show(30, done("th_b", 1, 30));
      await s.show(56);
      await s.show(76);
      await s.show(90, shell("th_c", { status: "running", latestRunId: run("th_c", 1), activeRunId: run("th_c", 1), latestRunCompletedAt: null, pendingRuntimeRequest: { id: "req_1", kind: "user-input" } }));
      await s.show(100, done("th_b", 1, 30, { settledAt: at(100) }));
      await s.show(200, done("th_c", 1, 200));
      await s.show(300);
    };
    const real = setup();
    const dry = setup({ dryRun: true });
    await script(real);
    await script(dry);
    assert.ok(real.posts.length >= 2, "the script sends wakes");
    assert.deepEqual(dry.posts, []);
    // Every record, hold, fold, ledger entry and count left the same; a wake told is `dry-run`, not `notified`. The
    // whole state is read directly on purpose: the claim is that every store ends the same, which no one reader shows.
    const told = (state) => JSON.parse(JSON.stringify(state).replaceAll('"outcome":"notified"', '"outcome":"dry-run"'));
    assert.deepEqual(dry.state, told(real.state));
    assert.equal(dry.core.stats.notified, real.core.stats.notified);
    // Each wake logged is the one POSTed, its hints those of the real wake, less the thread's text (watch.log holds none).
    const logged = dry.logs.filter((l) => l.event === "notify-dry-run").map((l) => l.payload);
    assert.deepEqual(logged, real.posts.map(dryRunLogged));
    assert.deepEqual(logged.map((p) => p.readNeeded), real.posts.map((p) => withHints(p).readNeeded));
    assert.ok(JSON.stringify(real.posts).includes("Done with th_a."), "the real wakes carry the turn text");
    assert.ok(!JSON.stringify(dry.logs).includes("Done with"), "the dry run's log does not");
    // The same lines, but for the send's own.
    const lines = (logs, own) => logs.filter((l) => l.event !== own).map((l) => l.event);
    assert.deepEqual(lines(dry.logs, "notify-dry-run"), lines(real.logs, "notified"));
  });

  it("with settledFinal send, a held end settled while the carrying wake reads its result is left out of that wake, and goes out as its final wake (Codex review)", async () => {
    let s;
    const onFetch = async (threadId) => {
      if (threadId === "th_a" && s.clock.now >= Date.parse(at(76))) s.core.applyStreamValues([{ kind: "thread.updated", sequence: 999, thread: done("th_a", 1, 10, { settledAt: at(76) }) }]);
    };
    s = setup({ onFetch, wake: { settleSeconds: 45, settledFinal: "send" } });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    await s.show(76);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled, p.final]), [["th_b", undefined, undefined], ["th_a", undefined, true]]);
  });

  it("a held end of a thread the user took over is neither carried nor sent by itself (Codex review)", async () => {
    const takeovers = {};
    const s = setup({ takeovers });
    await s.start(running("th_a"), running("th_b"), running("th_c"));
    await s.show(10, done("th_a", 1, 10));
    await s.show(30, done("th_b", 1, 30));
    await s.show(56);
    assert.equal(s.state.threads.th_a.outcome, "pool-held");
    takeovers.th_a = { bot: "CoreBot", state: "taken-over", since: at(60), at: at(60) };
    await s.show(76);
    await s.show(200);
    assert.deepEqual(s.posts.map((p) => [p.threadId, p.pooled]), [["th_b", undefined]]);
  });
});
