// Shared fixtures for the stalled-wake and wake-result tests.
import { createWatcherCore } from "../lib/watcher/core/index.js";
import { pendingWork } from "../lib/backend/t3/pending-work.js";

export const T_DONE = "2026-10-21T08:00:00.000Z";
export const at = (ms) => new Date(Date.parse(T_DONE) + ms).toISOString();
export const MIN = 60_000;
export const SUBAGENT = { taskId: "turn-item:delegated-task:x", kind: "subagent", description: "Codex review: wake stall", childThreadId: "thread:delegated-task:x" };
export const SUBAGENT_2 = { taskId: "turn-item:delegated-task:y", kind: "subagent", description: "second review", childThreadId: "thread:delegated-task:y" };
export const RUN = "run:thread:a:ordinal:3";

export const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

export const shell = (o = {}) => ({
  id: "a",
  projectId: "p",
  title: "T",
  status: "completed",
  latestRunId: RUN,
  activeRunId: null,
  latestRunCompletedAt: T_DONE,
  pendingRuntimeRequest: null,
  branch: "corebot/feature",
  worktreePath: "C:/wt/corebot-1",
  pullRequests: [],
  pendingBackgroundTasks: [SUBAGENT],
  ...o,
});

export const projection = (o = {}) => ({
  runs: [],
  visibleTurnItems: [
    { position: 1, item: { id: "m1", type: "assistant_message", runId: "run:thread:a:ordinal:2", text: "older run's message", completedAt: at(-60 * MIN) } },
    { position: 2, item: { id: "m2", type: "assistant_message", runId: RUN, text: "Opened https://github.com/o/r/pull/9 for this.", completedAt: T_DONE } },
  ],
  checkpoints: [
    {
      runId: RUN,
      files: [
        { path: "a.js", additions: 10, deletions: 2 },
        { path: "b.js", additions: 1, deletions: 0 },
      ],
    },
  ],
  ...o,
});

/** Core on a fake clock; `later` timers run on `tick`. */
export function setup({ state, stallMs, env: envVars, config = {}, fetchResultProjection, headCommitImpl, lastRead, fetchProjection, prStatusForWake, recordedPrUrls } = {}) {
  const clock = { now: Date.parse(T_DONE) + MIN };
  const posts = [];
  const logs = [];
  const timers = [];
  const st = state ?? { createdAt: "2026-10-21T07:00:00.000Z", threads: {} };
  const core = createWatcherCore({
    pendingWork,
    // Today's wake behaviour (every end at once, every unread wake re-sent); the `act` policy has its own tests.
    wakeDefaults: { wakePolicy: "all" },
    state: st,
    persist: () => {},
    readTracked: () => [{ bot: "CoreBot", threadId: "a" }],
    readConfig: () => ({ bots: { CoreBot: { url: "https://x", key: "k", header: "Authorization" } }, ...config }),
    post: async (_e, payload) => {
      posts.push(payload);
      return { ok: true, status: 200, attempts: 1 };
    },
    log: (event, fields) => logs.push({ event, ...fields }),
    now: () => clock.now,
    later: (ms, fn) => timers.push({ due: clock.now + ms, fn }),
    ...(stallMs !== undefined ? { stallMs } : {}),
    ...(envVars ? { env: envVars } : {}),
    fetchResultProjection: fetchResultProjection ?? (async () => projection()),
    headCommit: headCommitImpl ?? (async () => "abc1234def5678abc1234def5678abc1234def56"),
    lastReadAt: () => lastRead?.() ?? null,
    ...(prStatusForWake ? { prStatusForWake } : {}),
    ...(recordedPrUrls ? { recordedPrUrls } : {}),
    ...(fetchProjection
      ? {
          fetchProjection,
          readSent: () => ({ messages: new Map(), requests: new Map() }),
          readTakeovers: () => ({ threads: {} }),
          updateTakeover: () => null,
        }
      : {}),
  });
  const tick = async (ms) => {
    clock.now += ms;
    for (const t of timers.splice(0)) {
      if (t.due <= clock.now) t.fn();
      else timers.push(t);
    }
    await flush();
  };
  return { core, posts, logs, timers, clock, tick, state: st };
}

/** Runs fn and times it; the redaction tests bound how long hostile input takes. */
export const timed = (fn) => {
  const t0 = performance.now();
  const out = fn();
  return { out, ms: performance.now() - t0 };
};

/** A backslash, built at run time so the redaction tests read plainly. */
export const BS = String.fromCharCode(92);
