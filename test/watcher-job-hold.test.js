import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseNotifyConfig } from "../lib/notify-config.js";
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { previousSeenAt, readLastWatcher, stopWatcher } from "../lib/watcher/supervisor.js";
import { cleanCmd, DEFAULT_JOB_HOLD_MS, findWorktreeJobs, JOBS_MAX, resolveJobHoldMs, summarizeJobs, updateJobSample } from "../lib/worktree/jobs/index.js";
import { watchJobExits } from "../lib/worktree/jobs/exit-watch-win.js";
import { listProcesses, parseProcessList } from "../lib/worktree/jobs/list-processes-win.js";

const MIN = 60_000;
const T_DONE = "2026-10-21T08:00:00.000Z";
const DONE_MS = Date.parse(T_DONE);
const at = (ms) => new Date(DONE_MS + ms).toISOString();
const RUN = "run:thread:a:ordinal:3";
const WT = "C:\\Users\\me\\.t3\\worktrees\\corebot-1";

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

/** A process row as listProcesses returns it; created relative to the turn's end. */
const proc = (pid, ppid, name, o = {}) => ({ pid, ppid, name, exe: "", cmd: name, cwd: "", createdMs: DONE_MS - 10 * MIN, cpuMs: 0, ...o });

/** T3 → claude.exe → bash → bash → node replay (→ esbuild), plus what must not count. */
function processTable(o = {}) {
  return [
    proc(10, 1, "T3 Code (Beta).exe", { exe: "C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\T3 Code (Beta).exe", createdMs: DONE_MS - 600 * MIN }),
    proc(11, 10, "t3-resource-monitor.exe", { exe: "C:\\Users\\me\\AppData\\Local\\Programs\\t3code\\resources\\resource-monitor\\t3-resource-monitor.exe", cwd: `${WT}\\` }),
    proc(20, 10, "claude.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 60 * MIN }),
    // An MCP server the provider starts directly: a runtime, not a job.
    proc(21, 20, "uvx.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 60 * MIN }),
    proc(22, 20, "bash.exe", { cmd: 'bash.exe -c "source ~/.claude/shell-snapshots/x.sh && eval \'node scripts/replay.mjs\'"' }),
    proc(23, 22, "bash.exe", { cmd: `bash.exe -c "cd ${WT.replace(/\\/g, "/")} && node scripts/replay.mjs"` }),
    proc(24, 23, "node.exe", { cmd: '"C:\\Program Files\\nodejs\\node.exe" scripts/replay.mjs --token=abcdef0123456789abcdef0123456789', cwd: `${WT}\\`, cpuMs: 5000, ...o.replay }),
    proc(25, 24, "esbuild.exe", { cmd: `${WT}\\node_modules\\esbuild\\esbuild.exe --service`, cwd: "C:\\Temp\\", createdMs: DONE_MS - 9 * MIN, cpuMs: 300 }),
    proc(26, 23, "conhost.exe", { cwd: `${WT}\\` }),
    // T3's own git status, started after the turn ended.
    proc(30, 10, "git.exe", { cwd: `${WT}\\`, createdMs: DONE_MS + 30_000 }),
    // The shared watcher (detached, started from the worktree) and what it runs.
    proc(40, 999, "node.exe", { cmd: `"C:\\Program Files\\nodejs\\node.exe" ${WT}\\bin\\grokbot-dispatcher.mjs watch --run`, cwd: `${WT}\\` }),
    proc(41, 40, "powershell.exe", { cwd: `${WT}\\` }),
    // The user's own terminal, outside T3.
    proc(50, 1, "explorer.exe", { createdMs: DONE_MS - 900 * MIN }),
    proc(51, 50, "pwsh.exe", { cwd: `${WT}\\` }),
    proc(52, 51, "node.exe", { cwd: `${WT}\\` }),
    // Codex: its REPL host is a runtime; a command it runs through a shell is a job.
    proc(60, 10, "codex.exe", { cwd: "C:\\Users\\me\\" }),
    proc(61, 60, "node_repl.exe", { cwd: `${WT}\\` }),
    proc(62, 60, "powershell.exe", { cwd: `${WT}\\` }),
    proc(63, 62, "python.exe", { cmd: "python -m pytest", cwd: `${WT}\\`, cpuMs: 1000 }),
    // Detached: its shell is gone, and its command line names the worktree.
    proc(70, 777, "node.exe", { cmd: `node ${WT.replace(/\\/g, "/")}/scripts/build.mjs`, cwd: "C:\\" }),
    // A sibling worktree whose name starts the same: not this one.
    proc(81, 20, "bash.exe", { createdMs: DONE_MS - 20 * MIN }),
    proc(80, 81, "node.exe", { cmd: "node x.js", cwd: `${WT}-b\\` }),
    ...(o.extra ?? []),
  ];
}

describe("background jobs: which processes count", () => {
  it("finds the turn's jobs and leaves out runtimes, T3, the watcher, the user's terminal and later processes", () => {
    const jobs = findWorktreeJobs(processTable(), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] });
    assert.deepEqual(
      jobs.map((j) => [j.pid, j.rootPid]),
      [
        // Each job is rooted at the shell it runs in (the replay's bash, pytest's PowerShell).
        [22, 22],
        [62, 62],
        [70, 70],
        [23, 22],
        [24, 22],
        [63, 62],
        [25, 22],
      ],
    );
  });

  it("leaves out the watcher by its command line", () => {
    const extra = [
      proc(42, 998, "node.exe", { cmd: `"C:\\Program Files\\nodejs\\node.exe" ${WT}\\bin\\grokbot-dispatcher.mjs watch --run`, cwd: `${WT}\\` }),
      proc(43, 42, "powershell.exe", { cwd: `${WT}\\` }),
    ];
    const jobs = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000 });
    const pids = jobs.flatMap((j) => [j.pid, j.rootPid]);
    for (const pid of [40, 41, 42, 43]) assert.ok(!pids.includes(pid), `pid ${pid} is the watcher or its child`);
    assert.ok(pids.includes(22), "the turn's jobs still count");
  });

  it("matches paths case-insensitively and with either slash, and a pid reused by a newer process is no parent", () => {
    const table = processTable({ replay: { cwd: `${WT.toUpperCase().replace(/\\/g, "/")}/` } });
    // pid 23 reused by a process created after the replay: the replay's real shell is gone.
    const reused = table.map((p) => (p.pid === 23 ? { ...p, createdMs: DONE_MS - MIN } : p));
    const jobs = findWorktreeJobs(reused, { worktreePath: `${WT.toLowerCase()}\\`, beforeMs: DONE_MS + 5000, runStartedMs: DONE_MS - 15 * MIN, excludePids: [40] });
    assert.ok(jobs.some((j) => j.pid === 24), "an orphan still counts when it ran during the turn");
    assert.ok(!findWorktreeJobs(reused, { worktreePath: WT, beforeMs: DONE_MS + 5000, runStartedMs: DONE_MS - 5 * MIN, excludePids: [40] }).some((j) => j.pid === 24), "…and not when it started before the turn");
  });

  it("parses the scan output and keeps a wake's command lines bounded and redacted", () => {
    const rows = parseProcessList(JSON.stringify([{ pid: 5, ppid: 1, name: "node.exe", cmd: "node a.js", cwd: "C:\\x\\", created: T_DONE, cpuMs: 12 }, { pid: "x" }]));
    assert.deepEqual(rows, [{ pid: 5, ppid: 1, name: "node.exe", exe: "", cmd: "node a.js", cwd: "C:\\x\\", createdMs: DONE_MS, cpuMs: 12 }]);
    assert.deepEqual(parseProcessList(JSON.stringify({ pid: 6, created: T_DONE })).map((r) => r.pid), [6], "PowerShell writes one row as an object");
    // Windows PowerShell 5.1 can leave a control character raw inside a string.
    const raw = `[{"pid":7,"ppid":1,"cmd":"a${String.fromCharCode(1)}b","created":"${T_DONE}"}]`;
    assert.equal(parseProcessList(raw)[0].cmd, "a b");
    const long = cleanCmd(`node run.js --api_key=sk-live-0123456789abcdefghij ${"x".repeat(5000)}`);
    assert.ok(long.length <= 300 && !long.includes("sk-live"), long.slice(0, 80));
    const paths = cleanCmd(`${"C:\\a\\b ".repeat(200)}${"\u0001".repeat(300)}`);
    assert.ok(Buffer.byteLength(JSON.stringify(paths)) <= 602, "backslashes and control characters count as sent");
  });

  it("re-sampling ends what is gone, adds a job's new child and tells whether the CPU time grew", () => {
    const recs = findWorktreeJobs(processTable(), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((p) => ({
      pid: p.pid,
      rootPid: p.rootPid,
      name: p.name,
      cmd: p.cmd,
      startedAt: new Date(p.createdMs).toISOString(),
      cpuMs: p.cpuMs,
      sampledAt: T_DONE,
      ...(p.wrapper ? { wrapper: true } : {}),
    }));
    // pytest and its PowerShell are gone; the replay started another process.
    const later = processTable({ replay: { cpuMs: 9000 }, extra: [proc(90, 24, "node.exe", { createdMs: DONE_MS + MIN, cpuMs: 10 })] }).filter((p) => p.pid !== 63 && p.pid !== 62);
    assert.equal(updateJobSample(recs, later, DONE_MS + 2 * MIN), true);
    const s = summarizeJobs(recs, DONE_MS + 2 * MIN);
    const replay = s.jobs.find((j) => j.pid === 24);
    assert.equal(replay.processes, 5, "its two shells, the replay, esbuild and the new child");
    assert.equal(replay.shellPid, 22);
    assert.equal(replay.running, true);
    assert.equal(replay.cpuActive, true);
    assert.equal(replay.cpuSec, 9.3);
    const pytest = s.jobs.find((j) => j.pid === 63);
    assert.equal(pytest.running, false);
    assert.equal(pytest.endedAt, at(2 * MIN));
    // Nothing more used: not active.
    updateJobSample(recs, later, DONE_MS + 3 * MIN);
    assert.equal(summarizeJobs(recs, DONE_MS + 3 * MIN).jobs.find((j) => j.pid === 24).cpuActive, false);
  });

  it("lists at most JOBS_MAX jobs and counts the rest", () => {
    const recs = Array.from({ length: JOBS_MAX + 2 }, (_, i) => ({ pid: 100 + i, rootPid: 100 + i, name: "n", cmd: "c", startedAt: T_DONE, cpuMs: 0 }));
    const s = summarizeJobs(recs, DONE_MS);
    assert.equal(s.jobs.length, JOBS_MAX);
    assert.equal(s.jobsMore, 2);
  });

  it("the cap: env wins over notify.json, clamped, default 40 minutes", () => {
    assert.equal(DEFAULT_JOB_HOLD_MS, 40 * MIN);
    assert.equal(resolveJobHoldMs({}), 40 * MIN);
    assert.equal(resolveJobHoldMs({ config: { jobHoldMinutes: 30 } }), 30 * MIN);
    assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: "50" }, config: { jobHoldMinutes: 30 } }), 50 * MIN);
    assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: "0.1" } }), MIN);
    assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: "99999" } }), 24 * 60 * MIN);
    for (const bad of ["0", "-1", "soon", ""]) assert.equal(resolveJobHoldMs({ env: { GROKBOT_DISPATCHER_JOB_HOLD_MINUTES: bad } }), 40 * MIN);
    assert.equal(parseNotifyConfig(JSON.stringify({ bots: {}, jobHoldMinutes: 25 })).jobHoldMinutes, 25);
  });
});

const shell = (o = {}) => ({
  id: "a",
  projectId: "p",
  title: "T",
  status: "completed",
  latestRunId: RUN,
  activeRunId: null,
  latestRunStartedAt: at(-15 * MIN),
  latestRunCompletedAt: T_DONE,
  pendingRuntimeRequest: null,
  branch: "corebot/feature",
  worktreePath: WT,
  pendingBackgroundTasks: [],
  ...o,
});

const projection = () => ({
  runs: [],
  visibleTurnItems: [{ position: 1, item: { id: "m1", type: "assistant_message", runId: RUN, text: "Started the replay; it takes about an hour.", completedAt: T_DONE } }],
  checkpoints: [],
});

/** Core on a fake clock with a fake process table; `later` timers run on `tick`. */
function setup({ state, procs = () => processTable(), stallMs, jobHoldMs, previousSeenAt: prevSeen, tracked = ["a"], baseline = false, readSent, deps = {} } = {}) {
  const clock = { now: DONE_MS + 10_000 };
  const posts = [];
  const logs = [];
  const timers = [];
  const exits = [];
  const st = state ?? { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
  const env = { procs, scans: 0 };
  const core = createWatcherCore({
    state: st,
    baseline,
    persist: () => {},
    readTracked: () => tracked.map((threadId) => ({ bot: "CoreBot", threadId })),
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } } }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    fetchResultProjection: async () => projection(),
    headCommit: async () => null,
    listProcesses: async () => {
      env.scans++;
      return env.procs();
    },
    watchJobExits: (recs, onEvent) => {
      const w = { pids: recs.map((r) => r.pid), onEvent, stopped: false, stop: () => (w.stopped = true) };
      exits.push(w);
      return w;
    },
    excludePids: () => [40],
    ...(readSent ? { readSent } : {}),
    ...(stallMs !== undefined ? { stallMs } : {}),
    ...(jobHoldMs !== undefined ? { jobHoldMs } : {}),
    ...(prevSeen !== undefined ? { previousSeenAt: prevSeen } : {}),
    ...deps,
  });
  const tick = async (ms) => {
    const end = clock.now + ms;
    // Step through due timers in order, as the process would.
    for (;;) {
      timers.sort((a, b) => a.due - b.due);
      const next = timers[0];
      if (!next || next.due > end) break;
      timers.shift();
      clock.now = Math.max(clock.now, next.due);
      next.fn();
      await flush();
    }
    clock.now = end;
    await flush();
  };
  return { core, posts, logs, timers, clock, tick, state: st, env, exits };
}

const RUNNING_ROOTS = [22, 62, 70];
/** The jobs and the shells wrapping them: all gone once the jobs end. */
const JOB_PIDS = [22, 23, 24, 25, 26, 62, 63, 70];
const withoutJobs = () => processTable().filter((p) => !JOB_PIDS.includes(p.pid));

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
});

describe("background jobs: the cap", () => {
  it("still running at the cap: a job-running wake with what the bot needs, then at most once per cap length", async () => {
    const { core, posts, tick, env } = setup();
    let cpu = 5000;
    env.procs = () => processTable({ replay: { cpuMs: (cpu += 1000) } });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(39 * MIN);
    assert.deepEqual(posts, [], "nothing before the cap (and no stall while jobs hold the wake)");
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
    assert.equal(replay.cpuActive, true);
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
});

describe("stall coverage: any finished turn without a wake", () => {
  it("a turn held by something unforeseen gets one late stalled wake", async () => {
    // A job scan that never answers holds the completed wake indefinitely.
    const { core, posts, logs, tick } = setup({ stallMs: 20 * MIN, procs: () => new Promise(() => {}) });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    await tick(19 * MIN);
    await core.evaluate();
    assert.deepEqual(posts, []);
    await tick(2 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.unwoken, p.pendingTasks]), [["stalled", true, []]]);
    assert.ok(posts[0].idleSec >= 20 * 60);
    assert.ok(posts[0].result, "with the result block");
    assert.ok(logs.some((l) => l.event === "stall-unwoken"));
    await tick(120 * MIN);
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1, "once");
  });

  it("counts from when the watcher first saw the turn, so a late catch-up gets its usual wake first", async () => {
    const { core, posts } = setup({ state: { createdAt: "2026-10-21T00:00:00.000Z", threads: {} }, stallMs: 20 * MIN, procs: () => [] });
    core.applyHttpSnapshot({ threads: [shell({ latestRunCompletedAt: at(-90 * MIN) })] });
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["completed"]);
  });

  it("a wake that failed to deliver counts as none, but its stall is sent once", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: { a: { bot: "CoreBot", key: `completed:${RUN}`, status: "completed", at: at(MIN), outcome: "failed" } } };
    const { core, posts, tick } = setup({ state, stallMs: 20 * MIN, procs: () => [] });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await tick(21 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => p.status), ["stalled"]);
    await tick(60 * MIN);
    await core.evaluate();
    assert.equal(posts.length, 1);
  });
});

describe("restart catch-up: final wake for a settled thread", () => {
  const SEEN = at(-5 * MIN);
  const settled = (o = {}) => shell({ settledAt: at(-2 * MIN), worktreePath: null, ...o });

  it("a turn that ended after the previous watcher stopped gets one final wake, even settled", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: SEEN, threads: {} };
    const { core, posts, logs } = setup({ state });
    core.applyHttpSnapshot({ threads: [settled()] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
    assert.ok(posts[0].result, "with the result block");
    assert.ok(logs.some((l) => l.event === "final-wake-watch"));
    // A further restart: already delivered.
    const again = setup({ state: { ...state, lastSeenAt: SEEN } });
    again.core.applyHttpSnapshot({ threads: [settled()] });
    await again.core.evaluate();
    await flush();
    assert.deepEqual(again.posts, []);
  });

  it("a settled thread still running at startup (it restarted the watcher in its final turn) gets it when the turn ends", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
    const { core, posts } = setup({ state, previousSeenAt: at(-60 * MIN) });
    core.applyHttpSnapshot({ threads: [settled({ status: "running", activeRunId: RUN, latestRunCompletedAt: null })] });
    await core.evaluate();
    assert.deepEqual(posts, []);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: settled({ latestRunCompletedAt: at(30_000) }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.final, p.at]), [["completed", true, at(30_000)]]);
    await core.evaluate();
    assert.equal(posts.length, 1);
  });

  it("nothing for a settled thread whose turn ended before the previous watcher stopped, or was already sent", async () => {
    const state = {
      createdAt: "2026-10-21T07:00:00.000Z",
      lastSeenAt: at(MIN),
      threads: { b: { bot: "CoreBot", key: "completed:run_b", status: "completed", at: at(0), outcome: "notified" } },
    };
    const { core, posts } = setup({ state, tracked: ["a", "b"] });
    core.applyHttpSnapshot({
      threads: [settled(), settled({ id: "b", latestRunId: "run_b", latestRunCompletedAt: at(2 * MIN) })],
    });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "a ended before the previous watcher's last look; b was already delivered");
  });

  it("no final wakes on a first run (baseline) or when the previous watcher's last look is unknown", async () => {
    const fresh = setup({ baseline: true });
    fresh.core.applyHttpSnapshot({ threads: [settled()] });
    await fresh.core.evaluate();
    const unknown = setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {} } });
    unknown.core.applyHttpSnapshot({ threads: [settled()] });
    await unknown.core.evaluate();
    await flush();
    assert.deepEqual([...fresh.posts, ...unknown.posts], []);
  });

  it("watch --stop keeps the stopped watcher's last look for the next one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gd-last-"));
    const pidFile = path.join(dir, "watch.pid.json");
    const lastFile = path.join(dir, "watch.last.json");
    writeFileSync(pidFile, JSON.stringify({ pid: 2 ** 30, heartbeatAt: at(0), lastPollAt: at(-MIN), lastEventAt: at(-10_000) }));
    const r = stopWatcher({ pidFile, lastFile });
    assert.equal(r.wasRunning, false);
    const last = readLastWatcher({ lastFile });
    assert.equal(last.lastEventAt, at(-10_000));
    assert.equal(previousSeenAt(null, last, { lastPollAt: at(-30 * MIN) }), at(-10_000));
    assert.equal(previousSeenAt(null, undefined), null);
  });
});

describe("background jobs on Windows (real processes)", { skip: process.platform !== "win32" && "Windows only" }, () => {
  it("the scan reads a process's working directory, and the exit watcher reports its exit code", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "gd-job-")));
    // The child exits (3) when told to, once the watcher holds it: the two PowerShell starts take
    // seconds on a cold CI runner, so a fixed lifetime could end before the watcher looks.
    const child = spawn(process.execPath, ["-e", "process.stdin.once('data', () => process.exit(3)); setTimeout(() => process.exit(9), 120000)"], {
      cwd: dir,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const procs = await listProcesses();
      const me = procs.find((p) => p.pid === child.pid);
      assert.ok(me, "the child is listed");
      assert.equal(me.cwd.replace(/\\$/, "").toLowerCase(), dir.toLowerCase());
      const events = [];
      const done = new Promise((resolve) => {
        const w = watchJobExits([{ pid: child.pid, startedAt: new Date(me.createdMs).toISOString() }], (e) => {
          events.push(e);
          if (e.watching) child.stdin.write("exit\n");
          if ("exitCode" in e || e.gone) resolve(w);
        });
        assert.ok(w);
      });
      const w = await done;
      w.stop();
      assert.deepEqual(events.map((e) => Object.keys(e).sort().join()), ["pid,watching", "endedAt,exitCode,pid"]);
      assert.equal(events.at(-1).pid, child.pid);
      assert.equal(events.at(-1).exitCode, 3);
    } finally {
      child.kill();
    }
  });
});

describe("review follow-up", () => {
  it("redacts secrets passed as separate command-line arguments", () => {
    const c = cleanCmd("node replay.js --runs 3 --password hunter2 --token short-test-token -ApiKey 'abc def'");
    assert.ok(!/hunter2|short-test-token|abc def/.test(c), c);
    assert.equal(c, "node replay.js --runs 3 --password [redacted]");
  });

  it("a shell that is itself the job counts; T3's terminal shell does not", () => {
    const extra = [
      proc(64, 60, "powershell.exe", { cmd: "powershell -Command Start-Sleep -Seconds 3600", cwd: `${WT}\\` }),
      proc(65, 10, "pwsh.exe", { cwd: `${WT}\\` }),
    ];
    const pids = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((j) => j.pid);
    assert.ok(pids.includes(64));
    assert.ok(!pids.includes(65));
  });

  it("an MCP server started through `cmd /c npx`, or with the session, is a runtime, not a job", () => {
    const extra = [
      proc(66, 20, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx.cmd -y @scope/mcp-server"', createdMs: DONE_MS - 30 * MIN }),
      proc(67, 66, "node.exe", { cmd: "node mcp-server.js", cwd: `${WT}\\`, createdMs: DONE_MS - 30 * MIN }),
      // Started with the session but named as an MCP server on its command line.
      proc(68, 20, "cmd.exe", { cmd: "cmd.exe /c uvx --from git+https://example.com/serena serena start-mcp-server", createdMs: DONE_MS - 60 * MIN + 1000 }),
      proc(69, 68, "python.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 60 * MIN + 1500 }),
    ];
    const pids = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((j) => j.pid);
    assert.ok(!pids.includes(67) && !pids.includes(69), String(pids));
    assert.ok(pids.includes(24));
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

  it("a final wake owed by a watcher that stopped before sending it survives the restart", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(-5 * MIN), threads: {} };
    const first = setup({ state, tracked: ["a"] });
    first.core.applyHttpSnapshot({ threads: [shell({ settledAt: at(-MIN), worktreePath: null })] });
    // Found, and kept before it is sent.
    const sending = first.core.evaluate();
    assert.deepEqual(state.finalWatch, ["a"]);
    await sending;
    await flush();
    await first.core.evaluate();
    assert.equal(state.finalWatch, undefined, "dropped once sent");
    // A watcher that stopped before sending: lastSeenAt is past the turn's end, the owed wake still goes.
    const owed = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(10 * MIN), finalWatch: ["a"], threads: {} };
    const second = setup({ state: owed });
    second.core.applyHttpSnapshot({ threads: [shell({ settledAt: at(-MIN), worktreePath: null })] });
    await second.core.evaluate();
    await flush();
    assert.deepEqual(second.posts.map((p) => p.final), [true]);
  });

  it("a thread running unsettled at startup that settles before its turn ends still gets the final wake", async () => {
    const { core, posts } = setup({ state: { createdAt: "2026-10-21T07:00:00.000Z", threads: {} } });
    core.applyHttpSnapshot({ threads: [shell({ status: "running", activeRunId: RUN, latestRunCompletedAt: null, worktreePath: null })] });
    await core.evaluate();
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ settledAt: at(20_000), latestRunCompletedAt: at(30_000), worktreePath: null }) }]);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
  });

  it("no unwoken stall while the bot waits with --wait, nor after its wait returned the turn's end", async () => {
    const sent = { messages: new Map(), waiting: new Set(["corebot"]), seen: new Map() };
    const { core, posts, tick } = setup({ stallMs: 20 * MIN, readSent: () => sent });
    core.applyHttpSnapshot({ threads: [shell({ worktreePath: null })] });
    await core.evaluate();
    await tick(30 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, []);
    sent.waiting = new Set();
    sent.seen = new Map([["corebot", new Set([`completed:${RUN}`])]]);
    await tick(30 * MIN);
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "its wait returned the completion");
  });
});

describe("review follow-up 2", () => {
  it("a new process started within the dedupe window of a recorded one, with another pid, still joins the job", () => {
    const recs = [{ pid: 24, rootPid: 24, name: "node.exe", cmd: "c", startedAt: at(-10 * MIN), cpuMs: 0, sampledAt: T_DONE }];
    // Started at the same moment as the replay, but a different process.
    const table = [proc(24, 23, "node.exe", { cmd: "c" }), proc(93, 24, "node.exe", { createdMs: DONE_MS - 10 * MIN + 500 })];
    updateJobSample(recs, table, DONE_MS + MIN);
    assert.deepEqual(recs.map((r) => r.pid), [24, 93]);
  });

  it("`cmd /c npm test` or `cmd /c node …` from the provider is a job; `cmd /c npm exec …` is a launcher", () => {
    const extra = [
      proc(94, 20, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npm test"', createdMs: DONE_MS - 5 * MIN }),
      proc(95, 94, "node.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 5 * MIN }),
      proc(96, 20, "cmd.exe", { cmd: "cmd.exe /c node scripts/replay.mjs", createdMs: DONE_MS - 5 * MIN }),
      proc(97, 96, "node.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 5 * MIN }),
      proc(98, 20, "cmd.exe", { cmd: "cmd.exe /c npm exec @scope/mcp-server", createdMs: DONE_MS - 5 * MIN }),
      proc(99, 98, "node.exe", { cwd: `${WT}\\`, createdMs: DONE_MS - 5 * MIN }),
    ];
    const pids = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((j) => j.pid);
    assert.ok(pids.includes(95) && pids.includes(97), String(pids));
    assert.ok(!pids.includes(99), String(pids));
  });

  it("a failed or empty process scan rejects rather than reading as every job gone", async () => {
    const run = (out, err = null) => (_bin, _args, _opts, cb) => cb(err, out);
    await assert.rejects(listProcesses({ platform: "win32", execFile: run("[]") }), /no processes/);
    await assert.rejects(listProcesses({ platform: "win32", execFile: run("", new Error("exit 3")) }), /scan failed/);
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

  it("a final-watch thread that ends unsettled, then settles before its usual wake goes out, still gets the final wake", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(-20 * MIN), threads: {} };
    const { core, posts } = setup({ state });
    core.applyHttpSnapshot({ threads: [shell({ status: "running", activeRunId: RUN, latestRunCompletedAt: null, settledAt: at(-MIN), worktreePath: null })] });
    await core.evaluate();
    assert.deepEqual(state.finalWatch, ["a"]);
    // Ends unsettled: kept watched until that end is recorded.
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ worktreePath: null, settledAt: null }) }]);
    core.applyStreamValues([{ kind: "thread.updated", sequence: 3, thread: shell({ worktreePath: null, settledAt: at(20_000) }) }]);
    await core.evaluate();
    await flush();
    await core.evaluate();
    await flush();
    assert.equal(posts.length, 1, JSON.stringify(posts.map((p) => [p.status, p.final])));
    assert.equal(posts[0].status, "completed");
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
});


describe("review follow-up 3", () => {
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

  it("restart: a turn that ended unseen and unsettled, then settled while its wake was held, gets a final wake", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(-5 * MIN), threads: {} };
    const { core, posts, logs } = setup({ state });
    core.applyHttpSnapshot({ threads: [shell()] });
    await core.evaluate();
    await flush();
    assert.deepEqual(posts, [], "held for the replay");
    assert.ok(logs.some((l) => l.event === "hold-background-jobs"));
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ settledAt: at(MIN) }) }]);
    for (let i = 0; i < 3; i++) {
      await core.evaluate();
      await flush();
    }
    assert.deepEqual(posts.map((p) => [p.status, p.final]), [["completed", true]]);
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

  it("MCP launchers are known by their command line, whenever started; `cmd /c npx playwright test` is a job", () => {
    const late = DONE_MS - 5 * MIN;
    const extra = [
      proc(100, 20, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx.cmd playwright test"', createdMs: late }),
      proc(101, 100, "node.exe", { cwd: `${WT}\\`, createdMs: late }),
      proc(102, 20, "cmd.exe", { cmd: "cmd.exe /c npx vitest run test/mcp.test.ts", createdMs: late }),
      proc(103, 102, "node.exe", { cwd: `${WT}\\`, createdMs: late }),
      // Lazily started MCP servers, long after the session began.
      proc(104, 20, "cmd.exe", { cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx.cmd -y @playwright/mcp@0.0.30"', createdMs: late }),
      proc(105, 104, "node.exe", { cwd: `${WT}\\`, createdMs: late }),
      proc(106, 20, "cmd.exe", { cmd: "cmd.exe /c node C:\\tools\\github-mcp-server\\dist\\index.js", createdMs: late }),
      proc(107, 106, "node.exe", { cwd: `${WT}\\`, createdMs: late }),
      proc(108, 20, "cmd.exe", { cmd: "cmd.exe /c docker run -i --rm mcp/github", createdMs: late }),
      proc(109, 108, "docker.exe", { cwd: `${WT}\\`, createdMs: late }),
    ];
    const pids = findWorktreeJobs(processTable({ extra }), { worktreePath: WT, beforeMs: DONE_MS + 5000, excludePids: [40] }).map((j) => j.pid);
    assert.ok(pids.includes(101) && pids.includes(103), String(pids));
    for (const pid of [105, 107, 109]) assert.ok(!pids.includes(pid), `${pid} in ${pids}`);
  });
});

describe("review follow-up 4", () => {
  it("a quoted secret with escaped quotes is redacted whole, and an unclosed one to the end", () => {
    const c = cleanCmd('node replay.js --password "abc\\"def ghi" --runs 3');
    assert.ok(!/abc|def|ghi/.test(c), c);
    assert.equal(c, "node replay.js --password [redacted]");
    const open = cleanCmd("node replay.js --token 'abc\\'def ghi");
    assert.ok(!/abc|def|ghi/.test(open), open);
  });

  it("a turn whose wake gave up delivering, then settled, still gets its final wake after a restart", async () => {
    const state = { createdAt: "2026-10-21T07:00:00.000Z", lastSeenAt: at(-5 * MIN), threads: {} };
    const posts = [];
    const res = { ok: false, status: 503, attempts: 1 };
    const post = async (_e, payload) => {
      posts.push(payload);
      return { ...res };
    };
    const { core, tick } = setup({ state, procs: withoutJobs, deps: { post } });
    core.applyHttpSnapshot({ threads: [shell()] });
    for (let i = 0; i < 6; i++) {
      await core.evaluate();
      await tick(MIN);
    }
    assert.equal(state.threads.a?.outcome, "failed");
    assert.deepEqual(state.finalWatch, ["a"], "still owed");
    Object.assign(res, { ok: true, status: 200 });
    core.applyStreamValues([{ kind: "thread.updated", sequence: 2, thread: shell({ settledAt: at(10 * MIN) }) }]);
    for (let i = 0; i < 4; i++) {
      await core.evaluate();
      await tick(MIN);
    }
    assert.deepEqual(posts.filter((p) => p.final).map((p) => p.status), ["completed"]);
    assert.equal(state.finalWatch, undefined);
  });

  it("a child of a process that reused an ended job process's pid is not part of the job", () => {
    const recs = [{ pid: 24, rootPid: 24, name: "node.exe", cmd: "c", startedAt: at(-10 * MIN), cpuMs: 0, sampledAt: T_DONE }];
    const table = [
      // Started by the replay before it exited: still the job.
      proc(96, 24, "node.exe", { createdMs: DONE_MS + 10_000 }),
      // pid 24 now belongs to an unrelated process, which started a child of its own.
      proc(24, 777, "svchost.exe", { cmd: "svchost", createdMs: DONE_MS + 30_000 }),
      proc(97, 24, "conhost2.exe", { createdMs: DONE_MS + 40_000 }),
    ];
    updateJobSample(recs, table, DONE_MS + MIN);
    assert.deepEqual(recs.map((r) => [r.pid, Boolean(r.endedAt)]), [[24, true], [96, false]]);
  });
});

describe("review follow-up 5", () => {
  it("an unclosed quoted secret ending in a backslash is redacted whole", () => {
    const bs = String.fromCharCode(92);
    for (const cmd of [`node replay.js --password "abc def${bs}`, `node replay.js --token 'abc def${bs}`]) {
      const c = cleanCmd(cmd);
      assert.ok(!/abc|def/.test(c), c);
    }
  });
});

describe("review follow-up 6", () => {
  it("a secret flag's value is redacted up to the next --flag or the end, whatever its quoting", () => {
    const bs = String.fromCharCode(92);
    const leaks = [
      // escaped outer quotes, as in a powershell -Command string
      `powershell.exe -Command "node replay.js --password ${bs}"abc def${bs}""`,
      `powershell.exe -Command "node replay.js --token ${bs}'abc def${bs}'"`,
      // escaped quotes inside the value (round 4)
      `node replay.js --password "abc${bs}"def ghi"`,
      `node replay.js --token 'abc${bs}'def ghi`,
      // an unclosed quote ending in a backslash (round 5)
      `node replay.js --password "abc def${bs}`,
      `node replay.js --token 'abc def${bs}`,
      // unquoted values with spaces, and = / : forms
      "node replay.js --api-key=abc def ghi",
      "node replay.js -Token:abc def",
      "node replay.js --secret abc; node next.js def ghi",
    ];
    for (const cmd of leaks) {
      const c = cleanCmd(cmd);
      assert.ok(!/abc|def|ghi/.test(c), `${cmd} -> ${c}`);
      assert.match(c, /\[redacted\]$/);
    }
  });

});

describe("review follow-up 7", () => {
  it("a secret flag redacts everything after it to the end of the line, quoted or not", () => {
    const bs = String.fromCharCode(92);
    const cases = [
      // a flag-shaped word inside the quoted secret
      `node replay.js --password "abc --bravo def ghi" --runs 3`,
      `node replay.js --token 'abc --bravo def' --runs 3`,
      `powershell.exe -Command "node replay.js --password ${bs}"abc --bravo def${bs}" --runs 3"`,
      // the earlier leaks, now with arguments after them
      `node replay.js --password ${bs}"abc def${bs}" --runs 3 --token 'ghi jkl' --out x.json`,
      `node replay.js --password "abc${bs}"def ghi" --runs 3`,
      `node replay.js --password "abc def${bs} --runs 3`,
      "node replay.js --api-key=abc def --runs 3",
    ];
    for (const cmd of cases) {
      const c = cleanCmd(cmd);
      assert.ok(!/abc|def|ghi|jkl|bravo|runs/.test(c), `${cmd} -> ${c}`);
      assert.match(c, /^(?:powershell\.exe -Command "node|node) replay\.js --(?:password|token|api-key)[ =]\[redacted\]$/);
    }
  });

  it("arguments before the secret flag are kept", () => {
    assert.equal(cleanCmd("node replay.js --runs 3 --out x.json --token abc def"), "node replay.js --runs 3 --out x.json --token [redacted]");
  });
});

describe("review follow-up 8", () => {
  it("a secret flag inside quotes redacts everything from the flag to the end of the line", () => {
    assert.equal(cleanCmd(`node replay.js "--password=alpha bravo charlie" --runs 3`), `node replay.js "--password=[redacted]`);
    assert.equal(cleanCmd(`node replay.js "--password" "alpha bravo" --runs 3`), `node replay.js "--password [redacted]`);
    assert.equal(cleanCmd(`node replay.js '--token alpha bravo'`), `node replay.js '--token [redacted]`);
  });

  it("no secret survives from any leak case found so far", () => {
    const bs = String.fromCharCode(92);
    const leaks = [
      // round 8: the flag itself inside quotes
      `node replay.js "--password=alpha bravo charlie" --runs 3`,
      `node replay.js "--password" "alpha bravo" --runs 3`,
      `node replay.js '--token alpha bravo'`,
      `powershell.exe -Command "node replay.js ${bs}"--password=alpha bravo${bs}" --runs 3"`,
      // round 7: a flag-shaped word inside the quoted secret
      `node replay.js --password "alpha --bravo charlie" --runs 3`,
      `node replay.js --token 'alpha --bravo charlie' --runs 3`,
      // round 6: escaped outer quotes, unquoted values with spaces, = and : forms
      `powershell.exe -Command "node replay.js --password ${bs}"alpha bravo${bs}" --runs 3"`,
      `powershell.exe -Command "node replay.js --token ${bs}'alpha bravo${bs}'"`,
      "node replay.js --api-key=alpha bravo charlie --runs 3",
      "node replay.js -Token:alpha bravo",
      "node replay.js --secret alpha; node next.js bravo charlie",
      // round 5: an unclosed quote ending in a backslash
      `node replay.js --password "alpha bravo${bs}`,
      `node replay.js --token 'alpha bravo${bs}`,
      // round 4: escaped quotes inside the value
      `node replay.js --password "alpha${bs}"bravo charlie" --runs 3`,
      `node replay.js --token 'alpha${bs}'bravo charlie`,
      // round 1: separate arguments, a single-dash flag
      "node replay.js --runs 3 --password alpha --token bravo -ApiKey 'charlie delta'",
      "node replay.js -ApiKey 'alpha bravo' --runs 3",
    ];
    for (const cmd of leaks) {
      const c = cleanCmd(cmd);
      assert.ok(!/alpha|bravo|charlie|delta|next\.js/.test(c), `${cmd} -> ${c}`);
      assert.match(c, /\[redacted\]$/, `${cmd} -> ${c}`);
    }
  });
});
