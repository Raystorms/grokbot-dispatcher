// Over 400 lines: background holds are one flow (the backend's pending work, the hold, its caps, its release across restarts and
// stopped follow-ups), driven through one watcher-core harness.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pendingWork } from "../lib/backend/t3/pending-work.js";
import { t3Backend } from "../lib/backend/t3/backend.js";
import { CAPABILITIES, openWorker } from "../lib/backend/index.js";
import { coreHarness, flush, shellThread } from "./helpers/core-harness.js";

const T0 = "2026-10-21T07:00:00.000Z";
const ENTRY = { url: "https://hooks.example/x", key: "Bearer k", header: "Authorization" };
const MIN = 60_000;
const at = (ms) => new Date(Date.parse("2026-10-21T08:00:00.000Z") + ms).toISOString();

// As T3 lists them in `pendingBackgroundTasks` (seen live on a completed thread, and in T3's own schema).
const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "Codex review", childThreadId: "thread:delegated-task:x" };
const COMMAND = { taskId: "bg_task_1", kind: "command", description: "Run full test suite" };
const FINAL = { role: "assistant", text: "**PR ready, review clean.**", updatedAt: at(0) };
const AWAITED_COMMAND = { ...COMMAND, awaited: true };
const PR_WATCH = { taskId: "pull-request-watch:github.com/acme/app#7", kind: "monitor", description: "Watching pull request #7", awaited: true };

const shell = shellThread({ id: "a", projectId: "p", title: "T a", latestRunId: "r1", latestRunStartedAt: at(-MIN), latestRunCompletedAt: at(0) });

/** Core on a fake clock with the T3 backend's pending work; `later` timers run on `tick`; `runs` is the projection's run list. */
function setup({ state, config = {}, wakePolicy = "all", backendPendingWork = pendingWork } = {}) {
  const env = { runs: [], messages: [] };
  const h = coreHarness({
    now: Date.parse(at(0)),
    state,
    createdAt: T0,
    bots: { CoreBot: ENTRY },
    config,
    wakePolicy,
    extra: {
      pendingWork: backendPendingWork,
      baseline: false,
      fetchProjection: async () => (env.fetch ? env.fetch() : { runs: env.runs, messages: env.messages }),
      messageIds: async () => env.messages.map((m) => m.id),
      readSent: () => ({ messages: new Map(), requests: new Map(), waiting: new Set(), seen: new Map() }),
      lastReadAt: () => null,
      readTakeovers: () => ({ threads: {} }),
      updateTakeover: () => null,
    },
  });
  const show = async (thread) => {
    h.stream(thread);
    await h.core.evaluate();
    await h.flush();
  };
  const tick = async (ms = 0) => {
    h.clock.now += ms;
    h.fireDue();
    await h.flush();
  };
  const start = (thread) => h.snapshot([thread]);
  return { ...h, env, tick, show, start, pass: h.pass };
}

const running = (runId) => shell({ status: "running", latestRunId: runId, activeRunId: runId, latestRunStartedAt: at(-MIN), latestRunCompletedAt: null });

describe("T3 pending work (lib/backend/t3/pending-work.js)", () => {
  it("maps pendingBackgroundTasks to the neutral list, holding ambiguous commands", () => {
    const listed = pendingWork({
      pendingBackgroundTasks: [SUBAGENT, COMMAND, AWAITED_COMMAND, PR_WATCH, { taskId: "m", kind: "monitor" }, { taskId: "b", kind: "background_task" }, { taskId: "n", kind: "brand_new_kind" }, null],
    });
    assert.deepEqual(listed, [
      { id: SUBAGENT.taskId, kind: "subagent", awaited: true, description: "Codex review" },
      // A command's end wakes the agent whether or not it said it waits on it: its turn carries on.
      { id: COMMAND.taskId, kind: "command", awaited: true, capOnly: true, description: "Run full test suite" },
      { id: AWAITED_COMMAND.taskId, kind: "command", awaited: true, explicitAwait: true, description: "Run full test suite" },
      // A pull-request watch on the agent's own turn is a watch (capped); a monitor of its own reports into its turn.
      { id: PR_WATCH.taskId, kind: "monitor", awaited: true, description: "Watching pull request #7" },
      { id: "m", kind: "monitor", awaited: true, progress: true },
      { id: "b", kind: "task", awaited: true },
      { id: "n", kind: "task", awaited: true },
    ]);
    // On a run a monitor's line started (T3's latestRunBackgroundWake), a monitor the agent waits on reports into the turn;
    // a pull-request watch never does (it can last for days: still capped as a watch).
    const TAIL = { taskId: "tail", kind: "monitor", awaited: true };
    assert.deepEqual(pendingWork({ latestRunBackgroundWake: true, pendingBackgroundTasks: [PR_WATCH, TAIL] }), [
      { id: PR_WATCH.taskId, kind: "monitor", awaited: true, description: "Watching pull request #7" },
      { id: "tail", kind: "monitor", awaited: true, progress: true },
    ]);
    for (const thread of [{}, null, { pendingBackgroundTasks: null }, { pendingBackgroundTasks: "x" }]) assert.deepEqual(pendingWork(thread), []);
  });

  it("only a current assistant result releases commands, and only those without an explicit wait", () => {
    const listed = (latestVisibleMessage, status = "completed") => pendingWork(shell({
      status, latestVisibleMessage,
      pendingBackgroundTasks: [COMMAND, AWAITED_COMMAND, SUBAGENT, { kind: "background_task" }, { kind: "monitor" }],
    })).map((task) => task.awaited);
    assert.deepEqual(listed({ ...FINAL, text: "## Final report\nAll checks passed." }), [false, true, true, true, true]);
    assert.equal(listed({ ...FINAL, text: FINAL.text + " No checks pending." })[0], false);
    assert.equal(listed({ ...FINAL, text: FINAL.text + " Fixed the bug by running the tests locally. All passed." })[0], false);
    for (const message of [
      { ...FINAL, role: "user" },
      { ...FINAL, updatedAt: undefined },
      { ...FINAL, updatedAt: "invalid" },
      { ...FINAL, text: "Done. `npm test` is still running." },
      { ...FINAL, text: "Done. Tests: still running." },
      { ...FINAL, text: "Done. The test run is still in progress." },
      { ...FINAL, text: FINAL.text + " CI is still running." },
      { ...FINAL, updatedAt: at(-2 * MIN) },
      { ...FINAL, text: "Done. I'm still running the full test suite." },
      { ...FINAL, text: "Done. Tests are still running." },
      { ...FINAL, text: "PR ready once the checks pass." },
    ]) assert.equal(listed(message)[0], true);
    assert.equal(listed(FINAL, "queued")[0], true);
  });

  it("is the t3 backend's events.pendingWork: synchronous, no session read", () => {
    assert.ok(CAPABILITIES.events.includes("pendingWork"));
    let reads = 0;
    const worker = openWorker({ backend: { ...t3Backend, connect: async () => (reads++, {}) } });
    assert.deepEqual(worker.events.pendingWork({ pendingBackgroundTasks: [PR_WATCH] }), [
      { id: PR_WATCH.taskId, kind: "monitor", awaited: true, description: "Watching pull request #7" },
    ]);
    assert.equal(reads, 0);
  });
});

describe("watcher: completed wake held for background work", () => {
  it("holds while a background command the agent waits on runs, then sends the completion once", async () => {
    const { posts, logs, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ latestVisibleMessage: FINAL, pendingBackgroundTasks: [AWAITED_COMMAND] }));
    await tick(5 * MIN);
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "hold-pending-work" && l.runId === "r1" && l.kinds.join() === "command"));
    await show(shell({ pendingBackgroundTasks: [] }));
    await show(shell({ pendingBackgroundTasks: [] }));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(posts[0].pendingTasks, undefined);
    assert.ok(logs.some((l) => l.event === "release-pending-work" && l.runId === "r1" && !l.capped));
  });

  it("holds for a test run even without an explicit wait", async () => {
    const { posts, start, show } = setup();
    await start(running("r1"));
    await show(shell({ latestVisibleMessage: { ...FINAL, text: "Tests running." }, pendingBackgroundTasks: [COMMAND] }));
    assert.deepEqual(posts, [], "no completed wake while the command it started runs");
    // The command ends: T3 starts the next run, whose end is the wake.
    await show(running("r2"));
    await show(shell({ latestRunId: "r2", latestRunCompletedAt: at(2 * MIN), pendingBackgroundTasks: [] }));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("caps a held turn left with preview servers like a watch, then sends the completion", async () => {
    const { posts, logs, start, show, tick } = setup();
    await start(running("r1"));
    const dev = { taskId: "dev", kind: "command", description: "npm run dev -- --port 15878" };
    const fixture = { taskId: "fixture", kind: "command", description: "node e2e/group-preview.mjs" };
    const report = { role: "assistant", text: "## Summary\nPreview on :15878; fixture API on :18549.", updatedAt: at(0) };
    await show(shell({ latestVisibleMessage: report, pendingBackgroundTasks: [dev, fixture] }));
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "hold-pending-work" && l.kinds.join() === "command" && l.capMin === 10));
    await tick(10 * MIN + 100);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.deepEqual(posts[0].pendingTasks?.map((t) => t.description), [dev.description, fixture.description]);
    await tick(30 * MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1, "never a stall for capped leftover servers");
  });

  it("a user follow-up before the cap still wakes the bot about the finished turn with preview servers up", async () => {
    const { posts, env, start, show, tick, pass } = setup({ wakePolicy: "act" });
    await start(running("r1"));
    const dev = { taskId: "dev", kind: "command", description: "npm run dev -- --port 15878" };
    const fixture = { taskId: "fixture", kind: "command", description: "node e2e/group-preview.mjs" };
    const report = { role: "assistant", text: "## Summary\nPreview on :15878; fixture API on :18549.", updatedAt: at(0) };
    await show(shell({ latestVisibleMessage: report, pendingBackgroundTasks: [dev, fixture] }));
    assert.equal(posts.length, 0);
    env.runs = [{ id: "r1", status: "completed", startedAt: at(-MIN), completedAt: at(0) }];
    env.messages = [{ id: "msg_r2", role: "user", createdBy: "user", createdAt: at(7 * MIN), text: "Continue the thread." }];
    await tick(7 * MIN);
    await show(shell({
      status: "running",
      latestRunId: "r2",
      activeRunId: "r2",
      latestRunStartedAt: at(7 * MIN),
      latestRunCompletedAt: null,
      latestUserAuthoredMessageAt: at(7 * MIN),
      pendingBackgroundTasks: [dev, fixture],
    }));
    await pass(3);
    await show(shell({ latestRunId: "r2", latestRunStartedAt: at(7 * MIN), latestRunCompletedAt: at(8 * MIN), pendingBackgroundTasks: [dev, fixture] }));
    await tick(MIN);
    assert.ok(posts.length >= 1, "the bot hears of ordinal 1's end before the cap");
    assert.deepEqual(posts[0].status, "completed");
    assert.ok(!(posts[0].foldedEnds ?? []).some((e) => e.runId === "r1"));
    if (posts.length > 1) {
      assert.ok(!(posts.at(-1)?.foldedEnds ?? []).some((e) => e.runId === "r1"), "ordinal 1 was not only folded into ordinal 2");
    }
  });

  it("sends a final report promptly with a leftover server and never stalls on it", async () => {
    const { posts, logs, start, show, tick } = setup();
    await start(running("r1"));
    const server = { taskId: "dev", kind: "command", description: "npm run dev" };
    const end = shell({ latestVisibleMessage: FINAL, pendingBackgroundTasks: [server, { kind: "command", taskId: "stack", awaited: false }] });
    await show(end);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(posts[0].pendingTasks, undefined);
    assert.ok(!logs.some((l) => l.event === "hold-pending-work"));
    await tick(21 * MIN);
    await show(end);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a monitor reporting into the turn (tests running): no completed wake per line, only the turn's real end", async () => {
    const MON = { taskId: "mon_1", kind: "monitor", description: "tail test output" };
    const { posts, start, show, tick } = setup({ wakePolicy: "act" });
    await start(running("r1"));
    // The agent starts the suite and a monitor on its output, says "tests running" and ends its turn.
    await show(shell({ latestRunId: "r1", pendingBackgroundTasks: [MON] }));
    await tick(MIN);
    // Each line the monitor reports starts a short run (T3: latestRunBackgroundWake) that ends with the monitor still on.
    for (let n = 2; n <= 6; n++) {
      await show(running(`r${n}`));
      await show(shell({ latestRunId: `r${n}`, latestRunBackgroundWake: true, latestRunCompletedAt: at(n * MIN), pendingBackgroundTasks: [MON] }));
      await tick(MIN);
    }
    assert.deepEqual(posts, [], "nothing while the monitor still reports");
    // The suite ends: the monitor goes, the last run's end is the result.
    await show(running("r7"));
    await show(shell({ latestRunId: "r7", latestRunCompletedAt: at(8 * MIN), pendingBackgroundTasks: [] }));
    await tick(MIN);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a command that outlives the stall window sends one stalled wake naming it", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [AWAITED_COMMAND] }));
    await tick(20 * MIN);
    await tick(5 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.deepEqual(posts[0].pendingTasks, [{ kind: "command", description: "Run full test suite" }]);
  });

  it("a pull-request watch holds the wake for the monitor cap only, then the completion goes out listing it", async () => {
    const { posts, logs, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [PR_WATCH] }));
    await tick(9 * MIN);
    assert.equal(posts.length, 0);
    assert.ok(logs.some((l) => l.event === "hold-pending-work" && l.capMin === 10));
    await tick(MIN + 100);
    assert.deepEqual(posts.map((p) => p.status), ["completed"], "on its own timer, at the cap");
    assert.deepEqual(posts[0].pendingTasks, [{ kind: "monitor", description: "Watching pull request #7" }]);
    assert.ok(logs.some((l) => l.event === "release-pending-work" && l.capped === true));
    await tick(30 * MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1, "never a stall for a watch, and the end only once");
  });

  it("the monitor cap comes from notify.json", async () => {
    const { posts, start, show, tick } = setup({ config: { monitorHoldMinutes: 2 } });
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [PR_WATCH] }));
    await tick(MIN);
    assert.equal(posts.length, 0);
    await tick(MIN + 100);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a watch update starting the next run before the cap: the held end is folded into that run's wake", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [PR_WATCH] }));
    await tick(3 * MIN);
    await show(running("r2"));
    await show(shell({ latestRunId: "r2", latestRunCompletedAt: at(5 * MIN), pendingBackgroundTasks: [] }));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.deepEqual(posts[0].foldedEnds?.map((e) => [e.status, e.runId]), [["completed", "r1"]]);
  });

  it("a hold survives a restart and is released exactly once after it", async () => {
    const first = setup();
    await first.start(running("r1"));
    await first.show(shell({ pendingBackgroundTasks: [AWAITED_COMMAND] }));
    assert.equal(first.posts.length, 0);
    // The watcher restarts with the state file as it was; the command is still running.
    const second = setup({ state: first.state });
    second.clock.now = first.clock.now + MIN;
    await second.start(shell({ pendingBackgroundTasks: [AWAITED_COMMAND] }));
    assert.equal(second.posts.length, 0);
    await second.show(shell({ pendingBackgroundTasks: [] }));
    assert.deepEqual(second.posts.map((p) => p.status), ["completed"]);
    // And once more: what went out is not sent again.
    const third = setup({ state: second.state });
    third.clock.now = second.clock.now + MIN;
    await third.start(shell({ pendingBackgroundTasks: [] }));
    assert.equal(third.posts.length, 0);
  });

  it("a watch hold on a thread without timestamps keeps its elapsed wait across a restart", async () => {
    const bare = shell({ latestRunStartedAt: null, latestRunCompletedAt: null, createdAt: at(-60 * MIN), pendingBackgroundTasks: [PR_WATCH] });
    // The state file a previous watcher left: the hold first seen a minute ago (the only time a thread without timestamps has).
    const state = { createdAt: T0, threads: {}, holdSeen: { a: { runId: "r1", at: Date.parse(at(-MIN)) } } };
    const { posts, start, tick } = setup({ state });
    await start(bare);
    await tick(8 * MIN);
    assert.equal(posts.length, 0, "the watch has held for 9 of its 10 minutes");
    await tick(MIN + 100);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a completion settling when a follow-up is queued behind awaited work is held with the thread, then listed in the next wake", async () => {
    const { posts, start, show, tick } = setup({ wakePolicy: "act" });
    await start(running("r1"));
    await show(shell());
    await tick(10_000);
    await show(shell({ status: "queued", latestRunId: "r2", latestRunStartedAt: null, latestRunCompletedAt: null, latestRunRequestedAt: at(10_000), pendingBackgroundTasks: [AWAITED_COMMAND] }));
    await tick(60_000);
    await tick(5 * MIN);
    assert.equal(posts.length, 0, "not sent while the command the queued run waits behind still runs");
    await show(running("r2"));
    await show(shell({ latestRunId: "r2", latestRunStartedAt: at(7 * MIN), latestRunCompletedAt: at(8 * MIN) }));
    await tick(60_000);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.ok(posts[0].foldedEnds.some((e) => e.status === "completed" && e.runId === "r1"));
  });

  it("a held completion the thread moved on from while the watcher was down is still listed in the next wake", async () => {
    const first = setup();
    await first.start(running("r1"));
    await first.show(shell({ pendingBackgroundTasks: [PR_WATCH] }));
    assert.equal(first.posts.length, 0);
    // Restarted after the watch's update started r2.
    const second = setup({ state: first.state });
    second.clock.now = first.clock.now + 2 * MIN;
    await second.start(running("r2"));
    await second.show(shell({ latestRunId: "r2", latestRunStartedAt: at(2 * MIN), latestRunCompletedAt: at(3 * MIN) }));
    assert.deepEqual(second.posts.map((p) => p.status), ["completed"]);
    assert.ok(second.posts[0].foldedEnds?.some((e) => e.status === "completed" && e.runId === "r1"));
  });

  it("a watch past its cap on a thread without timestamps isn't held again by a restart before its wake goes out", async () => {
    const bare = shell({ latestRunStartedAt: null, latestRunCompletedAt: null, createdAt: at(-60 * MIN), pendingBackgroundTasks: [PR_WATCH] });
    const first = setup({ wakePolicy: "act" });
    await first.start(bare);
    await first.tick(10 * MIN + 100);
    assert.equal(first.posts.length, 0, "the cap ended: its wake waits out the settle window");
    const second = setup({ state: first.state, wakePolicy: "act" });
    second.clock.now = first.clock.now + 10_000;
    await second.start(bare);
    await second.tick(60_000);
    assert.deepEqual(second.posts.map((p) => p.status), ["completed"], "not another ten-minute hold");
  });

  it("a watch's cap counts from the turn's end: other work ending next to it doesn't start it over", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [PR_WATCH, SUBAGENT] }));
    await tick(15 * MIN);
    assert.equal(posts.length, 0);
    // The subagent is cancelled; the thread stays completed with only the watch, whose cap has passed.
    await show(shell({ pendingBackgroundTasks: [PR_WATCH] }));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a follow-up queued behind a watch alone stays held and stalls after the stall window", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [PR_WATCH] }));
    await show(shell({ status: "queued", latestRunId: "r2", latestRunStartedAt: null, latestRunCompletedAt: null, latestRunRequestedAt: at(MIN), pendingBackgroundTasks: [PR_WATCH] }));
    await tick(15 * MIN);
    assert.equal(posts.length, 0, "the cap is for a finished turn, not a queued one");
    await tick(10 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.deepEqual(posts[0].pendingTasks, [{ kind: "monitor", description: "Watching pull request #7" }]);
    assert.ok(posts[0].foldedEnds?.some((e) => e.status === "completed" && e.runId === "r1"));
  });

  it("a completion sent at a watch's cap is never listed again in a later wake, however long the watch lasts", async () => {
    const { posts, start, show, tick } = setup({ wakePolicy: "act" });
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [PR_WATCH] }));
    await tick(10 * MIN + 100);
    await tick(MIN);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    // A day later (no idle reminder: the bot has r1's end), a pull-request update starts r2.
    await tick(25 * 60 * MIN);
    await show(shell({ pendingBackgroundTasks: [PR_WATCH] }));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    await show(running("r2"));
    await show(shell({ latestRunId: "r2", latestRunStartedAt: at(26 * 60 * MIN), latestRunCompletedAt: at(26 * 60 * MIN + MIN) }));
    await tick(MIN);
    const last = posts.at(-1);
    assert.equal(last.status, "completed");
    assert.ok(!(last.foldedEnds ?? []).some((e) => e.runId === "r1"), "r1's end already went out");
  });

  it("a hold let go because the thread settled isn't logged as capped", async () => {
    const { logs, start, show } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SUBAGENT] }));
    await show(shell({ settledAt: at(MIN), pendingBackgroundTasks: [SUBAGENT] }));
    const release = logs.find((l) => l.event === "release-pending-work");
    assert.ok(release);
    assert.equal(release.capped, undefined);
  });

  it("without the backend's pending work nothing is held", async () => {
    const { posts, start, show } = setup({ backendPendingWork: null });
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SUBAGENT] }));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });
});

describe("watcher: a follow-up stopped unstarted while work is out (the hold left stuck by PR 1)", () => {
  it("hidden run: its completion is held while the subagent runs, and released with the stopped run's wake when the subagent ends", async () => {
    const { posts, state, env, start, show, tick } = setup();
    await start(running("r7"));
    // A follow-up is queued behind r7 and cancelled before it started, while r7 still runs.
    await show(shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunStartedAt: null, latestRunCompletedAt: null }));
    await show(shell({ status: "cancelled", latestRunId: "r8", activeRunId: "r7", latestRunStartedAt: null, latestRunCompletedAt: at(MIN) }));
    assert.equal(posts.length, 0, "r7 still runs");
    // r7 ends unseen with a subagent out: T3 lists it on the thread, whose latest run is still the cancelled r8.
    env.runs = [
      { id: "r7", status: "completed", startedAt: at(-MIN), completedAt: at(2 * MIN) },
      { id: "r8", status: "cancelled", startedAt: null, completedAt: at(MIN) },
    ];
    const stopped = { status: "cancelled", latestRunId: "r8", activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(MIN) };
    await show(shell({ ...stopped, pendingBackgroundTasks: [SUBAGENT] }));
    await tick();
    await show(shell({ ...stopped, pendingBackgroundTasks: [SUBAGENT] }));
    assert.equal(posts.length, 0, "held while the subagent runs");
    // A direct state read: whether the held end stands for the stopped run (`covers`) is what left the old hold stuck,
    // and nothing else shows it before the work ends.
    assert.equal(state.threads.a.covers, undefined, "the held end doesn't stand for the stopped run");
    // The subagent ends and starts nothing: the bot is woken once, and that wake lists r7's completion.
    await show(shell({ ...stopped, pendingBackgroundTasks: [] }));
    await tick(MIN);
    assert.deepEqual(posts.map((p) => p.status), ["cancelled"]);
    assert.equal(posts[0].unstarted, true);
    assert.ok(posts[0].foldedEnds.some((e) => e.status === "completed" && e.runId === "r7"));
    await tick(30 * MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1, "one wake (re-sends of an unread one aside)");
  });

  it("hidden run: work showing up while its completion's wake is being built holds it, and the release still wakes", async () => {
    const { posts, env, start, show, tick } = setup();
    await start(running("r7"));
    await show(shell({ status: "cancelled", latestRunId: "r8", activeRunId: "r7", latestRunStartedAt: null, latestRunCompletedAt: at(MIN) }));
    env.runs = [
      { id: "r7", status: "completed", startedAt: at(-MIN), completedAt: at(2 * MIN) },
      { id: "r8", status: "cancelled", startedAt: null, completedAt: at(MIN) },
    ];
    const stopped = { status: "cancelled", latestRunId: "r8", activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(MIN) };
    // r7's end is looked up and its wake planned; the wake's result read waits ...
    let open;
    const lookups = env.runs;
    env.fetch = () => {
      env.fetch = () => new Promise((r) => (open = r)).then(() => ({ runs: lookups, messages: [] }));
      return { runs: lookups, messages: [] };
    };
    await show(shell(stopped));
    await tick();
    // ... while a subagent shows up on the thread.
    await show(shell({ ...stopped, pendingBackgroundTasks: [SUBAGENT] }));
    open?.();
    await tick();
    assert.equal(posts.length, 0, "held: the subagent is out");
    await show(shell({ ...stopped, pendingBackgroundTasks: [] }));
    await tick(MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1, "one wake once the subagent is gone");
    assert.equal(posts[0].status, "cancelled");
    assert.ok(posts[0].foldedEnds.some((e) => e.status === "completed" && e.runId === "r7"));
  });

  it("a stall of a stopped follow-up still goes out when the turn before it already woke the bot", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell());
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    const stopped = { status: "cancelled", latestRunId: "r2", latestRunStartedAt: null, latestRunRequestedAt: at(MIN), latestRunCompletedAt: at(MIN) };
    await show(shell({ ...stopped, pendingBackgroundTasks: [SUBAGENT] }));
    await tick(21 * MIN);
    assert.deepEqual(posts.filter((p) => !p.resend).map((p) => p.status), ["completed", "stalled"]);
  });

  it("hidden run seen held while a later run started and ended: not sent after the run after it stopped unstarted", async () => {
    const { posts, env, start, show, tick } = setup();
    await start(running("r7"));
    await show(shell({ status: "queued", latestRunId: "r8", activeRunId: "r7", latestRunStartedAt: null, latestRunCompletedAt: null, pendingBackgroundTasks: [SUBAGENT] }));
    // r7's end lookup waits while r8 runs and ends, and r9 is queued and cancelled before it started.
    let open;
    env.fetch = () => new Promise((r) => (open = r)).then(() => ({ runs: env.runs, messages: [] }));
    env.runs = [
      { id: "r7", status: "completed", startedAt: at(-MIN), completedAt: at(MIN) },
      { id: "r8", status: "completed", startedAt: at(2 * MIN), completedAt: at(3 * MIN) },
      { id: "r9", status: "cancelled", startedAt: null, completedAt: at(4 * MIN) },
    ];
    await show(shell({ status: "queued", latestRunId: "r8", activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: null, pendingBackgroundTasks: [SUBAGENT] }));
    await show(shell({ status: "running", latestRunId: "r8", activeRunId: "r8", latestRunStartedAt: at(2 * MIN), latestRunCompletedAt: null }));
    await show(shell({ latestRunId: "r8", latestRunStartedAt: at(2 * MIN), latestRunCompletedAt: at(3 * MIN) }));
    await show(shell({ status: "cancelled", latestRunId: "r9", latestRunStartedAt: null, latestRunCompletedAt: at(4 * MIN) }));
    open?.();
    env.fetch = null;
    await tick();
    await tick(MIN);
    assert.ok(!posts.some((p) => p.status === "completed" && p.at === at(MIN)), "r7's completion: r8 ran after it");
  });

  it("hidden run: the subagent's result starting the next run wakes once, for that run, listing the held end", async () => {
    const { posts, env, start, show, tick } = setup();
    await start(running("r7"));
    await show(shell({ status: "cancelled", latestRunId: "r8", activeRunId: "r7", latestRunStartedAt: null, latestRunCompletedAt: at(MIN) }));
    env.runs = [
      { id: "r7", status: "completed", startedAt: at(-MIN), completedAt: at(2 * MIN) },
      { id: "r8", status: "cancelled", startedAt: null, completedAt: at(MIN) },
    ];
    await show(shell({ status: "cancelled", latestRunId: "r8", activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(MIN), pendingBackgroundTasks: [SUBAGENT] }));
    await tick();
    await show(running("r9"));
    await show(shell({ latestRunId: "r9", latestRunStartedAt: at(3 * MIN), latestRunCompletedAt: at(4 * MIN) }));
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.ok(posts[0].foldedEnds.some((e) => e.status === "completed" && e.runId === "r7"));
  });

  it("hidden run seen held, but the work ended and started nothing by the lookup: the completion is sent", async () => {
    const { posts, env, start, show, tick } = setup();
    await start(running("r7"));
    // The subagent is listed while r7's end is still unknown ...
    await show(shell({ status: "cancelled", latestRunId: "r8", activeRunId: "r7", latestRunStartedAt: null, latestRunCompletedAt: at(MIN), pendingBackgroundTasks: [SUBAGENT] }));
    env.runs = [
      { id: "r7", status: "completed", startedAt: at(-MIN), completedAt: at(2 * MIN) },
      { id: "r8", status: "cancelled", startedAt: null, completedAt: at(MIN) },
    ];
    // ... and gone, with nothing started, once it is looked up.
    await show(shell({ status: "cancelled", latestRunId: "r8", activeRunId: null, latestRunStartedAt: null, latestRunCompletedAt: at(MIN), pendingBackgroundTasks: [] }));
    await tick();
    await tick(MIN);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    await tick(30 * MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1, "the stopped run is covered by the completion");
  });

  it("seen completed and held, then a follow-up stopped unstarted: nothing while the work runs, one wake when it ends", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SUBAGENT] }));
    await show(shell({ status: "queued", latestRunId: "r2", latestRunStartedAt: null, latestRunCompletedAt: null, latestRunRequestedAt: at(MIN), pendingBackgroundTasks: [SUBAGENT] }));
    const stopped = { status: "cancelled", latestRunId: "r2", latestRunStartedAt: null, latestRunRequestedAt: at(MIN), latestRunCompletedAt: at(MIN) };
    await show(shell({ ...stopped, pendingBackgroundTasks: [SUBAGENT] }));
    await tick(5 * MIN);
    assert.equal(posts.length, 0, "no wake while the subagent is still out");
    await show(shell({ ...stopped, pendingBackgroundTasks: [] }));
    assert.deepEqual(posts.map((p) => p.status), ["cancelled"]);
    assert.ok(posts[0].foldedEnds.some((e) => e.status === "completed" && e.runId === "r1"));
    await tick(30 * MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1);
  });

  it("and a subagent that never ends: one stalled wake after the stall window, then nothing more", async () => {
    const { posts, start, show, tick } = setup();
    await start(running("r1"));
    await show(shell({ pendingBackgroundTasks: [SUBAGENT] }));
    const stopped = { status: "cancelled", latestRunId: "r2", latestRunStartedAt: null, latestRunRequestedAt: at(MIN), latestRunCompletedAt: at(MIN) };
    await show(shell({ ...stopped, pendingBackgroundTasks: [SUBAGENT] }));
    await tick(20 * MIN);
    await tick(MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    assert.equal(posts[0].unstarted, undefined, "a stall, not the stopped run's end");
    await tick(60 * MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1);
  });
});
