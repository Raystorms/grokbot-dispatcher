/**
 * Saves a tracked thread's unfinished work to a git ref (lib/worktree/thread-work.js) when its run stopped short: it was
 * cancelled or interrupted (from the backend's own app too, where no command of ours ran), stopped at a usage limit,
 * paused for low usage, or its backend can't be reached any more. So whatever replaces the thread, or reuses its
 * worktree, finds the work. It looks at each poll, one thread at a time, and saves once per run: work that didn't change
 * is not saved twice, so a restart costs a look.
 */
import { isLimitStopped } from "../wake/run-status.js";
import { saveThreadWork } from "../worktree/thread-work.js";

/** Out of reach this long is no restart of the backend's any more. */
export const UNREACHABLE_SAVE_MS = 3 * 60_000;
const STOPPED = new Set(["cancelled", "interrupted"]);
/** The pause's phases in which its run has ended (lib/watcher/core/pause/phase.js). */
const PAUSED = new Set(["compacting", "paused"]);

/** Why a thread's run stopped short, or null: it goes on, or ended by itself. */
export function stoppedShort(live, pause) {
  if (pause && PAUSED.has(pause.phase)) return "paused for low usage";
  if (STOPPED.has(live?.status)) return live.status;
  return isLimitStopped(live) ? "stopped at a usage limit" : null;
}

/**
 * @param {object} opts
 * @param {() => object[]} opts.readTracked the lane's tracked threads
 * @param {(event: string, fields?: object) => void} opts.log
 * @param {(threadId: string, reason: string) => Promise<{ savedWork?: object, warning?: string }>} [opts.save]
 */
export function createWorkSaver({ readTracked, log, save = saveThreadWork }) {
  /** thread -> the stop already looked at; only tracked threads stay in it. */
  const seen = new Map();
  let queue = Promise.resolve();

  const saveOne = (threadId, key, reason) => {
    if (seen.get(threadId) === key) return;
    seen.set(threadId, key);
    queue = queue.then(async () => {
      const { savedWork, warning } = await save(threadId, reason);
      if (savedWork?.ref) log("work-saved", { threadId, reason, ref: savedWork.ref });
      if (warning) log("work-save-failed", { threadId, reason, error: warning });
    }).catch((e) => log("work-save-failed", { threadId, reason, error: e?.message ?? String(e) }));
  };
  const open = () => readTracked().filter((t) => !t.settled).map((t) => t.threadId);

  return {
    /** A poll's answer: `threads` as the backend shows them, `pauses` the core's low-usage pauses by thread. */
    look({ threads = [], pauses = {} }) {
      const ids = new Set(open());
      for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
      for (const live of threads) {
        if (!ids.has(live?.id)) continue;
        const reason = stoppedShort(live, pauses[live.id]);
        if (reason) saveOne(live.id, `${reason}:${live.latestRunId}`, reason);
        else seen.delete(live.id);
      }
      return queue;
    },
    /** The backend didn't answer since `sinceMs`: once it is out of reach, every open thread's work, once per outage. */
    unreachable(sinceMs, nowMs = Date.now()) {
      if (sinceMs !== null && nowMs - sinceMs >= UNREACHABLE_SAVE_MS) for (const id of open()) saveOne(id, `unreachable:${sinceMs}`, "backend unreachable");
      return queue;
    },
  };
}
