import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { updateJobSample } from "../lib/worktree/jobs/index.js";
import {
  MIN,
  T_DONE,
  DONE_MS,
  at,
  RUN,
  WT,
  proc,
  processTable,
  shell,
  setup,
  RUNNING_ROOTS,
  withoutJobs,
} from "./job-hold-helpers.js";
import { flush } from "./helpers/core-harness.js";

describe("background jobs: the completed wake waits for them", () => {
  it("holds the wake while they run and sends it with what ran and how it ended once they exit", async () => {
    const { core, posts, logs, state, exits, env, clock, tick } = setup();
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "held");
    const hold = logs.find((l) => l.event === "hold-background-jobs");
    assert.deepEqual(hold.pids, RUNNING_ROOTS);
    assert.equal(state.jobHolds.a.key, `completed:${RUN}`);
    assert.ok(!JSON.stringify(state.jobHolds).includes("abcdef0123456789abcdef0123456789"), "command lines are kept redacted");
    // The exit watcher reports each process; esbuild and the detached build go too.
    const w = exits.at(-1);
    clock.now = DONE_MS + 30 * MIN;
    w.onEvent({ pid: 25, exitCode: 0, endedAt: at(20 * MIN) });
    w.onEvent({ pid: 24, exitCode: 0, endedAt: at(21 * MIN) });
    w.onEvent({ pid: 63, exitCode: 1, endedAt: at(5 * MIN) });
    await flush();
    assert.deepEqual(posts, [], "the detached build still runs");
    env.procs = withoutJobs;
    w.onEvent({ pid: 70, gone: true });
    await tick(2 * MIN); // the re-scan finds their shells gone too
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1);
    const wake = posts[0];
    assert.equal(wake.status, "completed");
    assert.equal(wake.result.lastMessage.text, "Started the replay; it takes about an hour.");
    assert.deepEqual(
      wake.jobs.map((j) => [j.pid, j.running, j.exitCode, j.processes]),
      [
        [24, false, 0, 4],
        [63, false, 1, 2],
        [70, false, null, 1],
      ],
    );
    assert.equal(wake.jobs[0].runSec, 31 * 60);
    assert.ok(Number.isInteger(wake.jobsHeldSec));
    assert.ok(w.stopped, "the exit watcher is stopped");
    assert.ok(logs.some((l) => l.event === "release-background-jobs" && l.reason === "exited"));
    await core.evaluate();
    assert.equal(posts.length, 1, "sent once");
    assert.equal(state.jobHolds.a, undefined, "the hold is dropped once its wake is recorded");
  });

  it("sends at once when the turn left nothing running, and when the scan fails", async () => {
    const quiet = setup({ procs: withoutJobs });
    quiet.core.applyHttpSnapshot({ threads: [shell()] });
    await quiet.core.evaluate();
    await flush();
    assert.deepEqual(quiet.posts.map((p) => [p.status, p.jobs]), [["completed", undefined]]);

    const broken = setup({
      procs: () => {
        throw new Error("scan failed");
      },
    });
    broken.core.applyHttpSnapshot({ threads: [shell()] });
    await broken.core.evaluate();
    await flush();
    assert.deepEqual(broken.posts.map((p) => p.status), ["completed"]);
    assert.ok(broken.logs.some((l) => l.event === "job-scan-failed"));
  });

  it("a thread that moves on while held drops the hold and sends nothing for the held turn", async () => {
    const { core, posts, logs, state } = setup();
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "running", latestRunId: "run:thread:a:ordinal:4", activeRunId: "run:thread:a:ordinal:4", latestRunCompletedAt: null }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, []);
    assert.equal(state.jobHolds.a, undefined);
    assert.ok(logs.some((l) => l.event === "release-background-jobs" && l.reason === "moved-on"));
  });

  it("the held turn is folded into the next turn's wake with the time it ended, not when it was held", async () => {
    const { core, posts, env, clock } = setup();
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    const next = "run:thread:a:ordinal:4";
    clock.now = DONE_MS + 5 * MIN;
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "running", latestRunId: next, activeRunId: next, latestRunStartedAt: at(4 * MIN), latestRunCompletedAt: null }) }]);
    await core.evaluate();
    await flush();
    env.procs = withoutJobs;
    clock.now = DONE_MS + 20 * MIN;
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ latestRunId: next, latestRunStartedAt: at(4 * MIN), latestRunCompletedAt: at(19 * MIN) }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    // It carries the held turn's own last message, so the bot needn't read the thread for it.
    assert.deepEqual(posts[0].foldedEnds, [
      { status: "completed", runId: RUN, at: T_DONE, lastMessage: { text: "Started the replay; it takes about an hour.", truncated: false, chars: 43, at: T_DONE } },
    ]);
  });

  it("is not held without a worktree, nor for a failed turn", async () => {
    const plain = setup();
    plain.core.applyHttpSnapshot({ threads: [shell({ worktreePath: null })] });
    await plain.core.evaluate();
    assert.deepEqual(plain.posts.map((p) => p.status), ["completed"]);
    const failed = setup();
    failed.core.applyHttpSnapshot({ threads: [shell({ status: "failed" })] });
    await failed.core.evaluate();
    assert.deepEqual(failed.posts.map((p) => p.status), ["failed"]);
    assert.equal(failed.env.scans, 0);
  });

  it("a worker left by a step that exited joins the job, and the hold isn't released before a scan confirms", async () => {
    const recs = [{ pid: 24, rootPid: 24, name: "node.exe", cmd: "c", startedAt: at(-10 * MIN), cpuMs: 0 }];
    const table = [proc(91, 24, "node.exe", { createdMs: DONE_MS - MIN })];
    updateJobSample(recs, table, DONE_MS);
    assert.deepEqual(recs.map((r) => [r.pid, r.rootPid, Boolean(r.endedAt)]), [[24, 24, true], [91, 24, false]]);

    const { core, posts, exits, env, clock } = setup();
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    clock.now = DONE_MS + 2 * MIN;
    // The replay's root exits, but it left a worker running that no scan has seen yet.
    env.procs = () => [...withoutJobs(), proc(92, 24, "node.exe", { createdMs: DONE_MS + MIN })];
    for (const pid of [24, 25, 63, 70]) exits.at(-1).onEvent({ pid, exitCode: 0, endedAt: at(90_000) });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "the worker keeps it held");
  });

  it("a re-scan that fails does not release a hold whose jobs were not seen to exit", async () => {
    const { core, posts, env, tick } = setup();
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    env.procs = () => {
      throw new Error("WMI down");
    };
    await tick(10 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "still held: the jobs were never seen to end");
  });

  it("an earlier run's completion that left jobs running, seen after a follow-up started, is not sent", async () => {
    const next = "run:thread:a:ordinal:4";
    const fetchProjection = async () => ({ runs: [{ id: RUN, status: "completed", completedAt: T_DONE }], visibleTurnItems: [], checkpoints: [] });
    const { core, posts, logs, state } = setup({ deps: { fetchProjection, readTakeovers: () => ({ threads: {} }) } });
    core.applyHttpSnapshot({ threads: [shell({ status: "running", activeRunId: RUN, latestRunCompletedAt: null })] });
    await core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", latestRunId: next, activeRunId: RUN, latestRunCompletedAt: null }) }]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "running", latestRunId: next, activeRunId: next, latestRunCompletedAt: null }) }]);
    for (let i = 0; i < 4; i++) {
      await core.evaluate();
      await flush();
    }
    assert.deepEqual(posts, [], "run 3's jobs still run: run 4's end is the wake");
    assert.ok(logs.some((l) => l.event === "hold-background-jobs" && l.dropped), JSON.stringify(logs.map((l) => l.event)));
    assert.equal(state.threads.a?.outcome, "jobs-pending");
  });

  it("an earlier run's job found only by its directory (its shell gone) still keeps that run's completion back", async () => {
    const next = "run:thread:a:ordinal:4";
    const fetchProjection = async () => ({
      runs: [{ id: RUN, status: "completed", startedAt: at(-15 * MIN), completedAt: T_DONE }],
      visibleTurnItems: [],
      checkpoints: [],
    });
    // Started by run 3 from the worktree; its shell has exited and its command line names no path.
    const detached = proc(71, 778, "node.exe", { cmd: "node scripts/replay.mjs", cwd: `${WT}\\`, createdMs: DONE_MS - 5 * MIN });
    const { core, posts, state } = setup({ procs: () => [...withoutJobs(), detached], deps: { fetchProjection, readTakeovers: () => ({ threads: {} }) } });
    core.applyHttpSnapshot({ threads: [shell({ status: "running", activeRunId: RUN, latestRunCompletedAt: null })] });
    await core.evaluate();
    const later = { latestRunId: next, latestRunStartedAt: at(MIN), latestRunCompletedAt: null };
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ status: "queued", activeRunId: RUN, ...later }) }]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ status: "running", activeRunId: next, ...later }) }]);
    for (let i = 0; i < 4; i++) {
      await core.evaluate();
      await flush();
    }
    assert.deepEqual(posts, [], "run 3's replay still runs");
    assert.equal(state.threads.a?.outcome, "jobs-pending");
  });
});

describe("background jobs: the cap", () => {
  it("still running at the cap: no wake while the job still works; once it sits idle, a job-running wake with what the bot needs, then at most once per cap length", async () => {
    const { core, posts, tick, env, logs } = setup();
    let cpu = 5000;
    let busy = true;
    env.procs = () => processTable({ replay: { cpuMs: busy ? (cpu += 10_000) : cpu } });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(39 * MIN);
    assert.deepEqual(posts, [], "nothing before the cap (and no stall while jobs hold the wake)");
    await tick(2 * MIN);
    await tick(3 * MIN);
    assert.deepEqual(posts, [], "past the cap, but the job still uses CPU: nothing to act on yet");
    assert.equal(logs.filter((l) => l.event === "job-running-busy").length, 1);
    // It stops doing anything (a hang): the next looks see no CPU used, and the wake goes out.
    busy = false;
    await tick(2 * MIN);
    await tick(2 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["job-running"]);
    const wake = posts[0];
    assert.equal(wake.reason, "job-running");
    assert.equal(wake.capWake, 1);
    assert.equal(wake.jobHoldMin, 40);
    assert.ok(wake.jobsHeldSec >= 40 * 60);
    const replay = wake.jobs.find((j) => j.pid === 24);
    assert.equal(replay.running, true);
    assert.equal(replay.startedAt, at(-10 * MIN));
    assert.ok(replay.runSec >= 50 * 60);
    assert.match(replay.cmd, /scripts\/replay\.mjs/);
    assert.ok(!replay.cmd.includes("abcdef0123456789abcdef0123456789"), "redacted");
    assert.equal(replay.cpuActive, false);
    assert.ok(replay.cpuSec > 5);
    assert.equal(wake.result.lastMessage.text, "Started the replay; it takes about an hour.");
    assert.equal(wake.result.runId, RUN);
    await tick(30 * MIN);
    assert.equal(posts.length, 1, "not again within the cap length");
    await tick(15 * MIN);
    assert.deepEqual(posts.map((p) => [p.status, p.capWake]), [["job-running", 1], ["job-running", 2]]);
    for (const p of posts) assert.ok(Buffer.byteLength(JSON.stringify(p)) < 15_000);
  });

  it("a restart that finds several caps due sends one, then waits a cap length", async () => {
    const since = at(-200 * MIN);
    const recs = [{ pid: 24, rootPid: 24, name: "node.exe", cmd: "node scripts/replay.mjs", startedAt: at(-10 * MIN), cpuMs: 5000, sampledAt: since }];
    const state = {
      createdAt: "2026-10-21T00:00:00.000Z",
      threads: { a: { bot: "CoreBot", key: `job-running:${RUN}#1`, status: "job-running", at: at(-150 * MIN), outcome: "notified" } },
      jobHolds: { a: { bot: "CoreBot", key: `completed:${RUN}`, runId: RUN, since, sampledAt: since, capWakes: 0, procs: recs } },
    };
    const { core, posts, tick } = setup({ state });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(MIN);
    assert.deepEqual(posts.map((p) => [p.status, p.capWake]), [["job-running", 2]]);
    await tick(39 * MIN);
    assert.equal(posts.length, 1);
    await tick(2 * MIN);
    assert.deepEqual(posts.map((p) => p.capWake), [2, 3]);
  });

  it("jobs that end send the completed wake (and no more job-running)", async () => {
    const { core, posts, tick, env, exits } = setup({ jobHoldMs: 10 * MIN });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(11 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["job-running"]);
    env.procs = withoutJobs;
    exits.at(-1).onEvent({ pid: 24, exitCode: 0, endedAt: at(12 * MIN) });
    await tick(2 * MIN); // the re-scan finds the rest gone
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["job-running", "completed"]);
    assert.equal(posts[1].jobs.find((j) => j.pid === 24).exitCode, 0);
    await tick(60 * MIN);
    assert.equal(posts.length, 2);
  });

  it("a scan slower than the freshness window still lets the cap wake go out", async () => {
    const ref = {};
    // Every scan takes 20 s: longer than a cap wake's freshness window.
    const listProcesses = () => new Promise((resolve) => ref.timers.push({ due: ref.clock.now + 20_000, fn: () => resolve(processTable()) }));
    const s = setup({ deps: { listProcesses } });
    Object.assign(ref, { timers: s.timers, clock: s.clock });
    s.core.applyHttpSnapshot({ threads: [shell()] });
    await s.core.evaluate();
    await flush();
    await s.tick(45 * MIN);
    assert.deepEqual(s.posts.map((p) => [p.status, p.capWake]), [["job-running", 1]]);
  });
});

describe("a pending-work stall waits while the work's processes still do something", () => {
  it("no stall while the command's processes use CPU; once they sit idle, one stalled wake", async () => {
    let cpu = 5000;
    const busy = { value: true };
    // The suite the turn started (pid 24) burns CPU between scans while `busy`.
    const procs = () => processTable({ replay: { cpuMs: busy.value ? (cpu += 10_000) : cpu } });
    const { core, posts, logs, tick } = setup({ procs, stallMs: 20 * MIN });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [{ taskId: "t1", kind: "command", description: "npm test", awaited: true }] })] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "held for the command");
    await tick(21 * MIN);
    await tick(2 * MIN);
    assert.deepEqual(posts, [], "the command's processes still work: no stall");
    assert.ok(logs.some((l) => l.event === "hold-stall-busy" && l.threadId === "a"));
    // They go quiet (hung): the window starts over from the last activity seen, then the stall goes out once.
    busy.value = false;
    await tick(16 * MIN);
    assert.deepEqual(posts, [], "20 minutes from the last busy sample (about 21 min in) have not passed");
    await tick(5 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    await tick(10 * MIN);
    assert.equal(posts.length, 1);
  });

  it("a leftover server with nothing running in the worktree goes out at the monitor cap, not stalled", async () => {
    const { core, posts, tick } = setup({ procs: withoutJobs, stallMs: 20 * MIN });
    core.applyHttpSnapshot({ threads: [shell({ worktreePath: null, pendingBackgroundTasks: [{ taskId: "t1", kind: "command", description: "npm run dev" }] })] });
    await core.evaluate();
    await flush();
    await tick(9 * MIN);
    assert.equal(posts.length, 0);
    await tick(MIN + 100);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    await tick(21 * MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1);
  });
});

describe("busy work puts a wake off only so long", () => {
  const task = { taskId: "t1", kind: "command", description: "npm run dev" };

  it("a dev server ticking over (a polling watcher, about 3 s of CPU a minute) is idle: one completed wake at the monitor cap", async () => {
    let cpu = 5000;
    const { core, posts, logs, tick } = setup({ procs: () => processTable({ replay: { cpuMs: (cpu += 3000) } }), stallMs: 20 * MIN });
    core.applyHttpSnapshot({ threads: [shell({ worktreePath: null, pendingBackgroundTasks: [task] })] });
    await core.evaluate();
    await flush();
    await tick(10 * MIN + 100);
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
    assert.equal(logs.filter((l) => l.event === "hold-stall-busy").length, 0);
    await tick(60 * MIN);
    assert.equal(posts.filter((p) => !p.resend).length, 1);
  });

  it("a dev server starting a short child between the looks (a poll, a git status) is still idle; a new process that works is busy", async () => {
    let n = 0;
    const child = (cpuMs) => () => processTable({ replay: { cpuMs: 5000 }, extra: [proc(900 + ++n, 24, "git.exe", { cmd: "git status", cwd: `${WT}\\`, createdMs: Date.parse(at(19 * MIN)), cpuMs })] });
    const quiet = setup({ procs: child(40), stallMs: 20 * MIN });
    quiet.core.applyHttpSnapshot({ threads: [shell({ worktreePath: null, pendingBackgroundTasks: [task] })] });
    await quiet.core.evaluate();
    await flush();
    await quiet.tick(10 * MIN + 100);
    assert.deepEqual(quiet.posts.map((p) => p.status), ["completed"]);
    assert.equal(quiet.logs.filter((l) => l.event === "hold-stall-busy").length, 0);
    const working = setup({ procs: child(20_000), stallMs: 20 * MIN });
    working.core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [{ ...task, awaited: true }] })] });
    await working.core.evaluate();
    await flush();
    await working.tick(22 * MIN);
    assert.deepEqual(working.posts, []);
    assert.ok(working.logs.some((l) => l.event === "hold-stall-busy"));
  });

  it("work that never stops using CPU (spinning) still gets its stalled wake, 2 hours on", async () => {
    let cpu = 5000;
    const { core, posts, tick } = setup({ procs: () => processTable({ replay: { cpuMs: (cpu += 30_000) } }), stallMs: 20 * MIN });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [{ ...task, awaited: true }] })] });
    await core.evaluate();
    await flush();
    for (let i = 0; i < 10; i++) await tick(12 * MIN);
    assert.deepEqual(posts, [], "busy: put off");
    for (let i = 0; i < 6; i++) await tick(12 * MIN);
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
  });

  it("a job spinning past the cap still gets its job-running wake, 2 hours after the cap", async () => {
    let cpu = 5000;
    const { core, posts, tick, logs } = setup({ procs: () => processTable({ replay: { cpuMs: (cpu += 30_000) } }) });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    for (let i = 0; i < 20; i++) await tick(8 * MIN);
    assert.deepEqual(posts, [], "busy past the 40-minute cap: put off");
    assert.ok(logs.some((l) => l.event === "job-running-busy"));
    for (let i = 0; i < 6; i++) await tick(8 * MIN);
    assert.deepEqual(posts.map((p) => [p.status, p.capWake]), [["job-running", 1]]);
  });
});

describe("a dry run holds a busy stall as the live watcher would", () => {
  it("logs no stall while the work's processes are busy, then one once they sit idle", async () => {
    let cpu = 5000;
    let busy = true;
    const { core, logs, tick } = setup({ procs: () => processTable({ replay: { cpuMs: busy ? (cpu += 10_000) : cpu } }), stallMs: 20 * MIN, deps: { dryRun: true } });
    core.applyHttpSnapshot({ threads: [shell({ pendingBackgroundTasks: [{ taskId: "t1", kind: "command", description: "npm test", awaited: true }] })] });
    await core.evaluate();
    await flush();
    await tick(23 * MIN);
    const dry = () => logs.filter((l) => l.event === "notify-dry-run").map((l) => l.payload.status);
    assert.deepEqual(dry(), [], "busy: the live watcher would hold it");
    busy = false;
    await tick(25 * MIN);
    assert.deepEqual(dry(), ["stalled"]);
  });
});
