// A wake held for the bot's wake pool (groups.js), and what another wake carries of it: whether its thread still shows
// that state (stillShows), and the pooled wake whole (pooledEntry).
import { wakeTitle } from "../../wake/payload.js";
import { APPROVAL_STATUS, JOB_RUNNING_STATUS, PAUSED_STATUS, QUESTION_STATUS } from "../../wake/statuses.js";
import { isBusy, TERMINAL_RUN_STATUSES } from "../../wake/run-status.js";
import { foldedEndsField } from "./folds.js";
import { recordCovers } from "./planning.js";
import { runEndStatus, runOfKey } from "./runs.js";
import { stoppedOnPurpose, threadFlags, threadState } from "./wake-blocks.js";

/**
 * The thread still shows the state its pool-held record is about: a job-running wake while its jobs still hold the turn; a
 * question or approval while that very request still waits (its key alone: one recorded over a pause carries the pause's
 * `covers`, which an answered request's thread shows again; the thread may be mid-run meanwhile); a run end (or limit)
 * while nothing runs and the thread still shows it (its key, or the end it `covers`); a pause while it stands; any other
 * wake (a stall, which a follow-up queued behind pending work shows, an idle reminder) while its state is derived.
 * @param {object} ctx the core's shared context
 */
export function stillShows(ctx, threadId, rec, live) {
  const status = rec.payload?.status ?? rec.status;
  if (status === JOB_RUNNING_STATUS) return ctx.jobs.jobHoldActive(threadId, runOfKey(rec.key));
  // A pause wake while that pause stands (lib/watcher/core/pause/controller.js): its compaction may still run past its cap,
  // when nothing is derived yet; resumed (a run going again), it is over.
  if (status === PAUSED_STATUS) {
    const p = ctx.state.pauses?.[threadId];
    return Boolean(p && p.wakeKey === rec.key && (p.awaitRunId || !isBusy(live)));
  }
  const now = ctx.derive(live)?.key;
  if (status === QUESTION_STATUS || status === APPROVAL_STATUS) return now === rec.key;
  if (TERMINAL_RUN_STATUSES.has(runEndStatus(status)) && isBusy(live)) return false;
  return recordCovers(rec, now);
}

/**
 * One pooled wake as the bot gets it: the held wake as it would have gone out by itself (its status and every field
 * it had: `question`, `approval`, `resetAt`/`resumeAt`, `jobs`, `pendingTasks`, `awaiting`, …), its `result` as
 * just read, the ends folded into it, `runId` and `heldSince`. Not the fields about the wake that carries it
 * (`bot`, `usage`, its own hints: lib/wake/hints.js gives each entry its own).
 * @param {object} ctx the core's shared context
 */
export function pooledEntry(ctx, { threadId, key, folded, built }) {
  const rec = ctx.state.threads[threadId];
  const live = ctx.liveById.get(threadId);
  const held = built && typeof built === "object" ? built : (rec?.payload ?? { status: "completed" });
  const { bot: _b, usage: _u, pooled: _p, group: _g, foldedEnds: _f, readNeeded: _n, readReason: _r, next: _x, resend: _s, threadId: _t, title: _ti, ...fields } = held;
  return {
    threadId,
    title: wakeTitle(live?.title),
    ...fields,
    status: held.status ?? "completed",
    runId: runOfKey(key),
    at: held.at ?? null,
    heldSince: rec?.heldAt ?? rec?.at ?? null,
    ...threadFlags(live),
    ...pooledState(ctx, live, fields),
    ...stoppedOnPurpose(held, live, ctx.botMarks?.get(threadId), runOfKey(key)),
    ...(folded.length ? { foldedEnds: ctx.delivery.withFoldedMessages(threadId, key, foldedEndsField(folded)) } : {}),
  };
}

/** A pooled entry's thread state (threadState), its own `pendingTasks` kept when it has them. */
function pooledState(ctx, live, fields) {
  const { pendingTasks, ...rest } = threadState(live, live ? ctx.pendingOf(live) : []);
  return { ...rest, ...(pendingTasks && !Object.hasOwn(fields, "pendingTasks") ? { pendingTasks } : {}) };
}
