// Over 400 lines: the watcher core's main paths (first run, holds, once per state, failures, dry run, state writes) share one core setup; narrower parts have their own files.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createWatcherCore, MAX_DELIVERY_ROUNDS, PERSIST_COALESCE_MS } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { formatLogLine, LOG_KEEP, makeLogger } from "../lib/watcher/logger.js";
import { isReplaceableBy, makeStatusWriter, readPidFile } from "../lib/watcher/supervisor.js";
import { THREAD_ID } from "./fixtures.js";
import { coreHarness, OK } from "./helpers/core-harness.js";
import { notifyConfigPath, watcherLogPath, watcherPidPath, notifyStatePath } from "../lib/paths.js";
import { readNotifyState } from "../lib/state/notify-state-store.js";

const T0 = "2026-10-21T07:00:00.000Z";
const BEFORE = "2026-10-21T06:00:00.000Z";
const AFTER = "2026-10-21T08:00:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };

function thread(id, overrides = {}) {
  return {
    id,
    projectId: "proj_1",
    title: `T ${id}`,
    status: "completed",
    latestRunId: `run_${id}`,
    latestRunCompletedAt: AFTER,
    pendingRuntimeRequest: null,
    ...overrides,
  };
}

/** Core with recording fakes. `post` resolves through `respond` (default: 200). */
function setup({ tracked = ["a"], baseline = false, state, dryRun, canSend, respond, now, ...rest } = {}) {
  /** What each state-file write held. */
  const writes = [];
  const h = coreHarness({
    state,
    createdAt: T0,
    tracked: () => tracked.map((threadId) => ({ bot: "CoreBot", threadId })),
    bots: dryRun ? {} : { CoreBot: ENTRY },
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakePolicy: "all",
    later: false,
    persist: (st) => writes.push(structuredClone(st)),
    post: async (_entry, payload, self) => {
      self.posts.push(payload);
      return respond ? respond(self.posts.length) : OK();
    },
    extra: {
      pendingWork,
      baseline,
      canSend,
      dryRun,
      // A fixed clock just after the fixtures' completions (inside the stall window).
      now: now ?? (() => Date.parse(AFTER) + 60_000),
      ...rest,
    },
  });
  return { core: h.core, posts: h.posts, logs: h.logs, writes };
}

describe("watcher core: first run and catch-up", () => {
  it("is not wiped by subscribeShell's trailing empty snapshot and baselines without sending", async () => {
    const { core, posts, logs } = setup({ tracked: ["a", "b"], baseline: true });
    // Shape seen live: full snapshot, then an empty one in the same chunk.
    core.applyStreamValues([
      { kind: "snapshot", snapshot: { threads: [thread("a", { latestRunCompletedAt: BEFORE }), thread("b", { latestRunCompletedAt: BEFORE })] } },
      { kind: "snapshot", snapshot: { threads: [], archivedThreads: [] } },
    ]);
    assert.equal(core.liveById.size, 2);
    await core.evaluate();
    assert.equal(posts.length, 0, "nothing is planned before the first HTTP snapshot");
    core.applyHttpSnapshot({
      threads: [thread("a", { latestRunCompletedAt: BEFORE }), thread("b", { latestRunCompletedAt: BEFORE })],
    });
    await core.evaluate();
    assert.equal(posts.length, 0);
    assert.deepEqual(logs.find((l) => l.event === "baseline"), { event: "baseline", threads: 2 });
  });

  it("does not flood old completions when the first snapshot missed them", async () => {
    const state = { createdAt: T0, threads: {} };
    const { core, posts } = setup({ tracked: ["a", "b", "c"], baseline: true, state });
    core.applyHttpSnapshot({ threads: [] }); // T3 still starting up
    await core.evaluate();
    core.applyHttpSnapshot({
      threads: [thread("a", { latestRunCompletedAt: BEFORE }), thread("b", { latestRunCompletedAt: BEFORE })],
    });
    await core.evaluate();
    assert.equal(posts.length, 0);
    assert.equal(state.threads.a.outcome, "baseline");
    // A real completion after the first start still notifies.
    core.applyHttpSnapshot({ threads: [thread("c")] });
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.threadId), ["c"]);
  });

  it("still notifies a completion reached after the first start, on the baseline pass", async () => {
    // e.g. the launch that lazy-started the watcher finishes before the first poll.
    const { core, posts } = setup({ tracked: ["a", "b"], baseline: true });
    core.applyHttpSnapshot({ threads: [thread("a", { latestRunCompletedAt: BEFORE }), thread("b")] });
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.threadId), ["b"]);
  });

  it("persists an empty baseline so a restart catches up instead of re-baselining", async () => {
    const { core, writes } = setup({ baseline: true });
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.flushPersist();
    // The baseline, and the running thread's run (busyRuns), in one write.
    assert.equal(writes.length, 1);
    assert.equal(writes[0].createdAt, T0);
    assert.deepEqual(writes[0].busyRuns, { a: "run_a" });
  });

  it("catches up on archived threads that finished while down", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ threads: [], archivedThreads: [thread("a")] });
    await core.evaluate();
    assert.equal(posts.length, 1);
  });

  it("keeps a thread that is archived as it completes", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    core.applyStreamValues([{ kind: "thread.updated", location: "archive", thread: thread("a") }]);
    await new Promise((r) => setImmediate(r));
    assert.equal(posts.length, 1);
    assert.ok(core.liveById.has("a"));
  });
});

const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "review", childThreadId: "thread:delegated-task:x" };

describe("watcher core: completed wake held for a delegated task", () => {
  it("sends nothing while the task is pending, and the completion once it ends with the thread still completed", async () => {
    const { core, posts, logs } = setup();
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    core.applyStreamValues([{ kind: "thread.updated", sequence: 1, thread: thread("a", { pendingBackgroundTasks: [SUBAGENT] }) }]);
    await core.evaluate();
    await new Promise((r) => setImmediate(r));
    assert.equal(posts.length, 0);
    assert.equal(logs.filter((l) => l.event === "hold-pending-work").length, 1);
    await core.evaluate(); // polled again: still one log line
    assert.equal(logs.filter((l) => l.event === "hold-pending-work").length, 1);
    // The task ended (e.g. cancelled) and the thread did not restart: now it is done.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: thread("a", { pendingBackgroundTasks: [] }) }]);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.ok(logs.some((l) => l.event === "release-pending-work"));
  });

  it("never sends the held completion when the task's result starts the next run; that run's end wakes", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    core.applyStreamValues([{ kind: "thread.updated", sequence: 1, thread: thread("a", { pendingBackgroundTasks: [SUBAGENT] }) }]);
    await core.evaluate();
    core.applyStreamValues([
      {
        kind: "thread.updated",
        sequence: 2,
        thread: thread("a", { status: "running", latestRunId: "run_a2", activeRunId: "run_a2", latestRunCompletedAt: null, pendingBackgroundTasks: [] }),
      },
    ]);
    await core.evaluate();
    assert.equal(posts.length, 0);
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 3, thread: thread("a", { latestRunId: "run_a2", latestRunCompletedAt: AFTER }) },
    ]);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(posts[0].threadId, "a");
  });

  it("holds across a poll and a restart: a fresh core (state kept) still sends nothing, then sends on release", async () => {
    const state = { createdAt: T0, threads: {} };
    const held = thread("a", { pendingBackgroundTasks: [SUBAGENT] });
    const first = setup({ state });
    first.core.applyHttpSnapshot({ threads: [held] });
    await first.core.evaluate();
    const second = setup({ state });
    second.core.applyHttpSnapshot({ threads: [held] });
    await second.core.evaluate();
    assert.equal(first.posts.length + second.posts.length, 0);
    second.core.applyHttpSnapshot({ threads: [thread("a")] });
    await second.core.evaluate();
    assert.equal(second.posts.length, 1);
  });

  it("holds for a background command and a monitor reporting into the turn, never for a failed run", async () => {
    const { core, posts } = setup({ tracked: ["a", "b", "c"] });
    core.applyHttpSnapshot({
      threads: [
        thread("a", { pendingBackgroundTasks: [{ taskId: "c1", kind: "command" }] }),
        thread("b", { pendingBackgroundTasks: [{ taskId: "mon_1", kind: "monitor" }] }),
        thread("c", { status: "failed", pendingBackgroundTasks: [SUBAGENT] }),
      ],
    });
    await core.evaluate();
    // The command's end and the monitor's next line each start the thread's next run: that run's end is the wake.
    assert.deepEqual(posts.map((p) => p.threadId).sort(), ["c"]);
  });

  it("a task that never ends is covered by the idle reminder", async () => {
    const state = { createdAt: "2020-01-01T00:00:00.000Z", threads: {} };
    const { core, posts } = setup({ state });
    core.applyHttpSnapshot({
      threads: [thread("a", { latestRunCompletedAt: "2020-06-01T00:00:00.000Z", pendingBackgroundTasks: [SUBAGENT] })],
    });
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.status), ["idle-unsettled"]);
  });
});

describe("watcher core: once per state change", () => {
  it("drops a completion the thread moved past before it went out (the next run started in the same chunk); that run's end wakes", async () => {
    const { core, posts, logs } = setup();
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    core.applyStreamValues([
      { kind: "thread.updated", location: "active", thread: thread("a") },
      {
        kind: "thread.updated",
        location: "active",
        thread: thread("a", { status: "running", latestRunId: "run_next", activeRunId: "run_next", latestRunCompletedAt: null }),
      },
    ]);
    await new Promise((r) => setImmediate(r));
    await core.evaluate();
    assert.deepEqual(posts, []);
    assert.ok(logs.some((l) => l.event === "skip-moved-on" && l.status === "completed"));
    core.applyStreamValues([{ kind: "thread.updated", location: "active", thread: thread("a", { latestRunId: "run_next" }) }]);
    await new Promise((r) => setImmediate(r));
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("posts once while a delivery is in flight and never again after it lands", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts } = setup({ respond: () => gate.then(() => ({ ok: true, status: 200, attempts: 1 })) });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    const first = core.evaluate();
    core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", location: "active", thread: thread("a") }]);
    release();
    await first;
    await core.evaluate();
    assert.equal(posts.length, 1);
  });

  it("delivers approval then completion in order, without resending the completion", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const state = { createdAt: T0, threads: {} };
    const { core, posts } = setup({
      state,
      respond: (n) => (n === 1 ? gate : Promise.resolve()).then(() => ({ ok: true, status: 200, attempts: 1 })),
    });
    const approval = thread("a", {
      status: "running",
      latestRunCompletedAt: null,
      pendingRuntimeRequest: { id: "req_1", createdAt: AFTER },
    });
    core.applyHttpSnapshot({ threads: [approval] });
    const first = core.evaluate();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); // its POST has started
    core.applyHttpSnapshot({ threads: [thread("a")] }); // approved and finished while the POST ran
    await core.evaluate();
    assert.equal(posts.length, 1, "completion waits for the approval delivery");
    release();
    await first;
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.status), ["approval-pending", "completed"]);
    assert.equal(state.threads.a.key, "completed:run_a");
  });

  it("drops a state reached during a delivery once the thread has moved past it", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const state = { createdAt: T0, threads: {} };
    const { core, posts } = setup({
      state,
      respond: (n) => (n === 1 ? gate : Promise.resolve()).then(() => ({ ok: true, status: 200, attempts: 1 })),
    });
    const running = { status: "running", latestRunCompletedAt: null };
    core.applyHttpSnapshot({
      snapshotSequence: 1,
      threads: [thread("a", { ...running, pendingRuntimeRequest: { id: "req_1", createdAt: AFTER } })],
    });
    const first = core.evaluate();
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); // its POST has started
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, location: "active", thread: thread("a") },
      { kind: "thread.updated", sequence: 3, location: "active", thread: thread("a", { ...running, latestRunId: "run_2" }) },
    ]);
    release();
    await first;
    assert.deepEqual(posts.map((p) => p.status), ["approval-pending"], "run_2 started: its end is the wake");
    assert.equal(state.threads.a.key, "approval:req_1");
  });

  it("drops a queued question when the thread was settled before it could be sent; the settled turn's end goes out as its final wake", async () => {
    let release;
    const gate = new Promise((r) => (release = r));
    const { core, posts, logs } = setup({
      respond: (n) => (n === 1 ? gate : Promise.resolve()).then(() => ({ ok: true, status: 200, attempts: 1 })),
    });
    const running = { status: "running", latestRunCompletedAt: null };
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread("a")] });
    const first = core.evaluate(); // completed:run_a in flight
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); // its POST has started
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, location: "active", thread: thread("a", { ...running, latestRunId: "run_2", pendingRuntimeRequest: { id: "rq", kind: "user_input", createdAt: AFTER } }) },
    ]);
    await new Promise((r) => setImmediate(r)); // question-pending queued behind the delivery
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 3, location: "active", thread: thread("a", { latestRunId: "run_2", settledAt: AFTER, settledOverride: "settled" }) },
    ]);
    release();
    await first;
    await new Promise((r) => setImmediate(r));
    // run_2 ended as T3 settled the thread: a settle is not the thread moving on, so that end still reaches the bot.
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", undefined], ["completed", true]]);
    assert.ok(logs.some((l) => l.event === "skip-settled" && l.status === "question-pending"));
  });

  it("a settle in the same stream chunk as the completion: the end goes out as the final wake, once", async () => {
    const { core, posts, logs } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 2, location: "active", thread: thread("a") },
      { kind: "thread.updated", sequence: 3, location: "active", thread: thread("a", { settledAt: AFTER, settledOverride: "settled" }) },
    ]);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    assert.ok(logs.some((l) => l.event === "skip-settled" && l.status === "completed"));
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
    await core.evaluate();
    await core.evaluate();
    assert.equal(posts.length, 1, "once");
  });

  it("ignores an HTTP snapshot older than the stream for that thread", async () => {
    const { core, posts } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    core.applyStreamValues([{ kind: "thread.updated", sequence: 10, location: "active", thread: thread("a") }]);
    await new Promise((r) => setImmediate(r));
    core.applyStreamValues([
      { kind: "thread.updated", sequence: 12, location: "active", thread: thread("a", { latestRunId: "run_2" }) },
    ]);
    await new Promise((r) => setImmediate(r));
    // A poll that started before run_2 finished lands late and still shows run_a.
    core.applyHttpSnapshot({ snapshotSequence: 11, threads: [thread("a")] });
    await core.evaluate();
    assert.deepEqual(posts.map((p) => p.key ?? p.status), ["completed", "completed"]);
    assert.equal(core.liveById.get("a").latestRunId, "run_2");
    // A newer snapshot does replace the view.
    core.applyHttpSnapshot({ snapshotSequence: 20, threads: [] });
    assert.equal(core.liveById.has("a"), false);
  });

  it("does not resurrect a removed thread from an older snapshot", () => {
    const { core } = setup();
    core.applyHttpSnapshot({ snapshotSequence: 1, threads: [thread("a")] });
    core.applyStreamValues([{ kind: "thread.removed", sequence: 5, threadId: "a" }]);
    core.applyHttpSnapshot({ snapshotSequence: 4, threads: [thread("a")] });
    assert.equal(core.liveById.has("a"), false);
  });

  it("does not send while another watcher owns the pid file", async () => {
    const { core, posts, logs } = setup({ canSend: () => false });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "send-skipped-not-owner"));
  });
});

describe("watcher core: delivery failures", () => {
  it("retries a transient failure on later polls, then gives up", async () => {
    const state = { createdAt: T0, threads: {} };
    const { core, posts, logs } = setup({ state, respond: () => ({ ok: false, status: 503, attempts: 4, error: "HTTP 503" }) });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    for (let i = 0; i < MAX_DELIVERY_ROUNDS + 2; i++) await core.evaluate();
    assert.equal(posts.length, MAX_DELIVERY_ROUNDS);
    assert.equal(state.threads.a.outcome, "failed");
    assert.ok(logs.some((l) => l.event === "notify-gave-up"));
  });

  it("records a permanent rejection once", async () => {
    const state = { createdAt: T0, threads: {} };
    const { core, posts } = setup({ state, respond: () => ({ ok: false, status: 401, attempts: 1, permanent: true, error: "HTTP 401" }) });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    await core.evaluate();
    assert.equal(posts.length, 1);
    assert.equal(state.threads.a.outcome, "rejected-401");
  });

  it("survives a throwing post", async () => {
    const { core, logs } = setup({ respond: () => { throw new Error("boom"); } });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    assert.ok(logs.some((l) => l.event === "notify-failed"));
  });
});

describe("watcher core: dry run", () => {
  it("logs one would-be notify per state for a bot without webhook config, never POSTs", async () => {
    const state = { createdAt: T0, threads: {} };
    const { core, posts, logs } = setup({ state, dryRun: true });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    await core.evaluate();
    assert.equal(posts.length, 0);
    const dry = logs.filter((l) => l.event === "notify-dry-run");
    assert.equal(dry.length, 1);
    assert.deepEqual(Object.keys(dry[0].payload).sort(), ["at", "bot", "next", "pendingWork", "projectId", "queued", "readNeeded", "readNote", "readReason", "reason", "running", "settled", "status", "threadId", "threadStatus", "title"]);
    assert.equal(state.threads.a.outcome, "dry-run");
  });
});

describe("watcher core: state-file writes", () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  it("gathers a burst of changes into one write, made within the coalesce window", async () => {
    const { core, writes } = setup({ tracked: ["a", "b"], baseline: true });
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null }), thread("b", { status: "running", latestRunCompletedAt: null })] });
    await core.evaluate();
    assert.equal(writes.length, 0, "nothing written yet");
    await wait(PERSIST_COALESCE_MS + 100);
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].busyRuns, { a: "run_a", b: "run_b" }, "the one write holds every change");
    core.flushPersist();
    assert.equal(writes.length, 1, "nothing pending: nothing written");
  });

  it("writes a sent wake at once, so a restart never sends it again", async () => {
    const { core, posts, writes } = setup({ persistCoalesceMs: 60_000 });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    assert.equal(writes.at(-1)?.threads.a.outcome, "notified");
    assert.equal(writes.at(-1).threads.a.key, "completed:run_a");
  });

  it("drops a gathered write once another watcher owns the state file, never a recorded wake", async () => {
    let owner = true;
    const { core, posts, writes, logs } = setup({ tracked: ["a", "b"], ownsState: () => owner, persistCoalesceMs: 60_000 });
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    await core.evaluate();
    owner = false;
    core.flushPersist();
    assert.equal(writes.length, 0, "the successor's state file is left alone");
    assert.ok(logs.some((l) => l.event === "state-write-skipped-not-owner"));
    core.applyHttpSnapshot({ threads: [thread("b")] });
    await core.evaluate();
    assert.equal(posts.length, 1);
    assert.equal(writes.at(-1)?.threads.b.outcome, "notified", "a wake that went out is still recorded, as before");
  });

  it("writes pending state on SIGTERM (a stop's kill fallback outside Windows)", { skip: process.platform === "win32" && "a kill on Windows runs no handlers" }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gbd-sigterm-"));
    const file = path.join(dir, "notify-state.json");
    const lib = (f) => JSON.stringify(pathToFileURL(path.resolve("lib", f)).href);
    const script = `
      import { writeFileSync } from "node:fs";
      import { createWatcherCore } from ${lib("watcher/core/index.js")};
      import { flushStateOnExit } from ${lib("watcher/supervisor.js")};
      const state = { createdAt: "${T0}", threads: {} };
      const core = createWatcherCore({
        state, baseline: true, persistCoalesceMs: 60_000,
        persist: () => writeFileSync(${JSON.stringify(file)}, JSON.stringify(state)),
        readTracked: () => [], readConfig: () => ({ bots: {} }), post: async () => ({ ok: true }), log: () => {},
      });
      flushStateOnExit(core);
      core.applyHttpSnapshot({ threads: [] });
      await core.evaluate();
      console.log("ready");
      setInterval(() => {}, 1000);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve, reject) => {
      child.stdout.on("data", (d) => String(d).includes("ready") && resolve());
      child.on("exit", () => reject(new Error("child exited early")));
    });
    assert.ok(!existsSync(file), "still gathered when the signal arrives");
    const exited = new Promise((r) => child.on("exit", (code, signal) => r(signal)));
    child.kill("SIGTERM");
    assert.equal(await exited, "SIGTERM", "it still dies of the signal");
    assert.equal(readNotifyState({ stateFile: file }).state.createdAt, T0);
  });

  it("flushPersist writes what is pending at once (the watcher's exit)", async () => {
    const { core, writes } = setup({ baseline: true, persistCoalesceMs: 60_000 });
    core.applyHttpSnapshot({ threads: [thread("a", { status: "running", latestRunCompletedAt: null })] });
    await core.evaluate();
    assert.equal(writes.length, 0);
    core.flushPersist();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].busyRuns, { a: "run_a" });
  });

  it("strips payload.result from stored records to keep the state file small", async () => {
    const { core, posts, writes } = setup({
      fetchResultProjection: async () => ({ visibleTurnItems: [], messages: [] }),
    });
    core.applyHttpSnapshot({ threads: [thread("a")] });
    await core.evaluate();
    assert.equal(posts.length, 1, "wake was sent");
    assert.ok("result" in posts[0], "result goes out in the POST");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].threads.a?.payload?.result, undefined, "result not stored in state");
    assert.equal(writes[0].threads.a?.payload?.status, "completed", "rest of payload is kept");
  });

  it("skips the state-file write when nothing changed (same-bytes check in runtime persist)", () => {
    const writes = [];
    let lastWritten = null;
    const st = { createdAt: T0, threads: {} };
    const core = createWatcherCore({
      wakeDefaults: { wakePolicy: "all" },
      state: st,
      baseline: false,
      persist: () => {
        const text = JSON.stringify(st);
        if (text === lastWritten) return;
        lastWritten = text;
        writes.push(structuredClone(st));
      },
      readTracked: () => [],
      readConfig: () => ({ bots: { CoreBot: ENTRY } }),
      post: async () => ({ ok: true, status: 200, attempts: 1 }),
      log: () => {},
      now: () => Date.parse(AFTER) + 60_000,
    });
    core.applyHttpSnapshot({ threads: [] });
    core.flushPersist();
    const after = writes.length;
    core.flushPersist();
    assert.equal(writes.length, after, "identical state: no second write");
  });
});

describe("watcher process helpers", () => {
  const bin = path.resolve("C:/x/grokbot-dispatcher/bin/grokbot-dispatcher.mjs");

  it("only replaces an outdated watcher from the same checkout", () => {
    assert.equal(isReplaceableBy({ binPath: bin, codeStamp: 1 }, bin, 2), true);
    assert.equal(isReplaceableBy({ binPath: bin, codeStamp: 2 }, bin, 2), false);
    assert.equal(isReplaceableBy({ binPath: "C:/x/grokbot-dispatcher-wt-A/bin/grokbot-dispatcher.mjs", codeStamp: 1 }, bin, 2), false);
    assert.equal(isReplaceableBy({ codeStamp: 1 }, bin, 2), true, "legacy pid file without binPath");
    assert.equal(isReplaceableBy(null, bin, 2), false);
  });

  it("keeps thread ids readable in the log and redacts error text", () => {
    const id = THREAD_ID;
    const line = JSON.parse(
      formatLogLine("notify-failed", { threadId: id, error: "failed: Bearer abcdefghijklmnopqrstuvwxyz0123" }, T0),
    );
    assert.equal(line.threadId, id);
    assert.ok(!line.error.includes("abcdefghijklmnopqrstuvwxyz0123"));
    assert.equal(JSON.parse(formatLogLine("x", { at: "payload-time", event: "spoof" }, T0)).at, T0);
  });

  it("GROKBOT_DISPATCHER_WATCH_DIR moves watcher runtime files but not the webhook config", () => {
    const prev = process.env.GROKBOT_DISPATCHER_WATCH_DIR;
    const before = notifyConfigPath();
    process.env.GROKBOT_DISPATCHER_WATCH_DIR = path.resolve("C:/tmp/grokbot-dispatcher-watch-test");
    try {
      for (const p of [watcherPidPath(), watcherLogPath(), notifyStatePath()]) {
        assert.equal(path.dirname(p), process.env.GROKBOT_DISPATCHER_WATCH_DIR);
      }
      assert.equal(notifyConfigPath(), before);
    } finally {
      if (prev === undefined) delete process.env.GROKBOT_DISPATCHER_WATCH_DIR;
      else process.env.GROKBOT_DISPATCHER_WATCH_DIR = prev;
    }
  });

  it("rewrites the pid record only when it changed, or on a heartbeat", () => {
    const pidFile = path.join(mkdtempSync(path.join(tmpdir(), "gbd-status-")), "watch.pid.json");
    const write = makeStatusWriter(pidFile);
    const status = { pid: 42, heartbeatAt: T0, stream: "connecting", lastPollAt: null, lastEventAt: null, lastError: null };
    assert.equal(write(status), true);
    // Only the clock moved (a poll): left for the next heartbeat.
    status.heartbeatAt = AFTER;
    status.lastPollAt = AFTER;
    assert.equal(write(status), false);
    assert.equal(readPidFile({ pidFile }).lastPollAt, null);
    // Something the tray shows changed: written at once.
    status.stream = "connected";
    assert.equal(write(status), true);
    assert.equal(readPidFile({ pidFile }).stream, "connected");
    assert.equal(readPidFile({ pidFile }).lastPollAt, AFTER);
    // A heartbeat always writes: it is what says the watcher runs.
    status.heartbeatAt = "2026-10-21T08:00:15.000Z";
    assert.equal(write(status, { heartbeat: true }), true);
    assert.equal(readPidFile({ pidFile }).heartbeatAt, "2026-10-21T08:00:15.000Z");
  });

  it("writes the pending state before each pid-record write, never on a skipped one", () => {
    const calls = [];
    const write = makeStatusWriter(path.join(mkdtempSync(path.join(tmpdir(), "gbd-status-")), "watch.pid.json"), { write: () => calls.push("pid"), beforeWrite: () => calls.push("state") });
    const status = { pid: 42, heartbeatAt: T0, stream: "connected", lastPollAt: null };
    write(status);
    status.lastPollAt = AFTER;
    write(status);
    write(status, { heartbeat: true });
    assert.deepEqual(calls, ["state", "pid", "state", "pid"]);
  });

  it("keeps the last five rotated logs, newest first", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "gbd-log-")), "watch.log");
    const log = makeLogger(file, { maxBytes: 300 });
    for (let n = 0; n < 60; n++) log("tick", { n });
    const firstN = (f) => JSON.parse(readFileSync(f, "utf8").split("\n")[0]).n;
    const files = [file, ...Array.from({ length: LOG_KEEP }, (_, i) => `${file}.${i + 1}`)];
    for (const f of files) assert.ok(existsSync(f), `${path.basename(f)} kept`);
    assert.ok(!existsSync(`${file}.${LOG_KEEP + 1}`), "older ones dropped");
    const starts = files.map(firstN);
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] < starts[i - 1], `${path.basename(files[i])} is older than the one before`);
  });
});

describe("watch.log (makeLogger)", () => {
  const lines = (f) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

  it("makes its folder when the first line is written, and again if it is removed later", () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "gbd-log-")), "nested", "logs");
    const file = path.join(dir, "watch.log");
    const log = makeLogger(file);
    log("one");
    assert.deepEqual(lines(file).map((l) => l.event), ["one"]);
    rmSync(path.dirname(dir), { recursive: true });
    log("two");
    assert.deepEqual(lines(file).map((l) => l.event), ["two"]);
  });

  it("starts by rotating a file that is already past its size, and keeps counting after that", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "gbd-log-")), "watch.log");
    writeFileSync(file, `${"x".repeat(400)}\n`);
    const log = makeLogger(file, { maxBytes: 300 });
    log("first");
    assert.equal(readFileSync(`${file}.1`, "utf8").startsWith("xxx"), true, "the old file is watch.log.1");
    assert.deepEqual(lines(file).map((l) => l.event), ["first"]);
    for (let n = 0; n < 12; n++) log("more", { n });
    assert.ok(existsSync(`${file}.2`), "it rotated again as lines went in");
    assert.ok(readFileSync(file, "utf8").length <= 300 + 200, "the live file stays near its limit");
  });

  it("sees a file that was emptied or rotated by someone else: no rotation for a size it no longer has", () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "gbd-log-")), "watch.log");
    const log = makeLogger(file, { maxBytes: 300 });
    log("a");
    // Another process truncated it; this logger's count is now too high, and passing the limit asks the file again.
    writeFileSync(file, "");
    for (let n = 0; n < 4; n++) log("b", { n });
    assert.equal(existsSync(`${file}.1`), false, "a rotation of an emptied file is not made");
    assert.equal(lines(file).length, 4);
  });
});

describe("watcher core: bot without webhook config", () => {
  it("logs skip-no-config once per bot, however many threads and passes", async () => {
    const state = { createdAt: T0, threads: {} };
    const { core, posts, logs } = setup({ state, tracked: ["a", "b", "c"], readConfig: () => ({ bots: {} }) });
    core.applyHttpSnapshot({ threads: [thread("a"), thread("b"), thread("c")] });
    await core.evaluate();
    await core.evaluate();
    core.applyHttpSnapshot({ threads: [thread("a"), thread("b"), thread("c", { latestRunId: "run_c2", latestRunCompletedAt: "2026-10-21T08:30:00.000Z" })] });
    await core.evaluate();
    assert.equal(posts.length, 0);
    assert.equal(logs.filter((l) => l.event === "skip-no-config").length, 1);
    assert.equal(logs.find((l) => l.event === "skip-no-config").bot, "CoreBot");
    for (const id of ["a", "b", "c"]) assert.equal(state.threads[id].outcome, "no-config", id);
  });
});
