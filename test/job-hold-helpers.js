// Shared fixtures for the background-job, final-wake and stall-coverage watcher tests.
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";

export const MIN = 60_000;
export const T_DONE = "2026-10-21T08:00:00.000Z";
export const DONE_MS = Date.parse(T_DONE);
export const at = (ms) => new Date(DONE_MS + ms).toISOString();
export const RUN = "run:thread:a:ordinal:3";
export const WT = "C:\\Users\\me\\.t3\\worktrees\\corebot-1";

export const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

/** A process row as listProcesses returns it; created relative to the turn's end. */
export const proc = (pid, ppid, name, o = {}) => ({ pid, ppid, name, exe: "", cmd: name, cwd: "", createdMs: DONE_MS - 10 * MIN, cpuMs: 0, ...o });

/** T3 → claude.exe → bash → bash → node replay (→ esbuild), plus what must not count. */
export function processTable(o = {}) {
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

export const shell = (o = {}) => ({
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

export const projection = () => ({
  runs: [],
  visibleTurnItems: [{ position: 1, item: { id: "m1", type: "assistant_message", runId: RUN, text: "Started the replay; it takes about an hour.", completedAt: T_DONE } }],
  checkpoints: [],
});

/** Core on a fake clock with a fake process table; `later` timers run on `tick`. */
export function setup({ state, procs = () => processTable(), stallMs, jobHoldMs, previousSeenAt: prevSeen, tracked = ["a"], baseline = false, readSent, deps = {} } = {}) {
  const clock = { now: DONE_MS + 10_000 };
  const posts = [];
  const logs = [];
  const timers = [];
  const exits = [];
  const st = state ?? { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
  const env = { procs, scans: 0 };
  const core = createWatcherCore({
    pendingWork,
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: { wakePolicy: "all" },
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

export const RUNNING_ROOTS = [22, 62, 70];
/** The jobs and the shells wrapping them: all gone once the jobs end. */
export const JOB_PIDS = [22, 23, 24, 25, 26, 62, 63, 70];
export const withoutJobs = () => processTable().filter((p) => !JOB_PIDS.includes(p.pid));
