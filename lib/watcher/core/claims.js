import { isShellThreadSettled } from "../../shell-thread.js";
import { sameBot } from "../../text.js";
import { isBusy } from "../../wake/run-status.js";
import { deriveNotifyState } from "../../wake/derive.js";
import { APPROVAL_STATUS, QUESTION_STATUS } from "../../wake/statuses.js";

/**
 * What is kept per thread about its bot's wakes, by the state file and by the core's parts: dropped when another bot
 * claims the thread (below) and when the thread is gone (evaluate.js pruneThreadCaches, with what is about the thread
 * itself). A new map or part goes here if it says what the bot was told or is waiting for.
 */
export const BOT_MAPS = ["threads", "holdSeen", "jobHolds", "worktreeStalls", "settling", "foldedEnds", "woken"];
export function botParts(ctx) {
  const { tasks, waits, jobs, worktreeStall, finals, delivery, woken, folds, settle, notices, groups, cap } = ctx;
  return [tasks, waits, jobs, worktreeStall, finals, delivery, woken, folds, settle, notices, groups, cap];
}
/** The thread id of a `<threadId>|<rest>` key, as the parts' `prune` takes it. */
export const idOfKey = (key) => key.slice(0, key.indexOf("|"));

const trackedOf = (ctx, threadId) => ctx.deps.readTracked().find((t) => t.threadId === threadId);

/** When the bot last claimed the thread, as of now: a user message written by then is never them stepping in. */
export function claimFloor(ctx, threadId) {
  const t = trackedOf(ctx, threadId);
  return t?.reclaimedAt ?? t?.claimedAt;
}

/** A run that ended (`at`) by the time a bot claimed the thread: its end is not that bot's to hear. */
export const endedBeforeClaim = (ctx, threadId, at) => Date.parse(at ?? "") <= Date.parse(ctx.state.claims?.[threadId] ?? "");

/** Another bot claimed the thread since a wake to `bot` was planned: it is not `bot`'s to hear any more. */
export function claimedAway(ctx, threadId, bot) {
  const owner = trackedOf(ctx, threadId)?.bot;
  return owner !== undefined && !sameBot(owner, bot);
}

/**
 * A thread a bot claimed (`claim`, `send --claim`: the thread store's `claimedAt`, lib/state/thread-claim.js) starts
 * afresh for it, once per claim (kept in the state file, `claims`): every wake held, folded, waiting or on its way for
 * the bot that had it is dropped, and so is a takeover from before the claim. What the thread showed by then is
 * recorded, not sent, as at a handback (step-in.js), but for a question or approval still open: that one waits on the
 * bot that has the thread now. A turn still running then ends in a wake to it. A low-usage pause under way goes on, for
 * the new bot. Run at the start of a pass, before anything is planned; a thread not in the view yet waits for the pass
 * that sees it.
 * @param {object} ctx the core's shared context
 * @param {{ bot: string, threadId: string, claimedAt?: string }[]} tracked every tracked thread
 */
export function applyClaims(ctx, tracked) {
  const { deps, state, log } = ctx;
  let dirty = false;
  for (const { bot, threadId, claimedAt } of tracked) {
    if (!claimedAt || state.claims?.[threadId] === claimedAt) continue;
    const live = ctx.liveById.get(threadId);
    if (!live) continue;
    (state.claims ??= {})[threadId] = claimedAt;
    dirty = true;
    // From before this state file (a lost one, a first start): the thread is seen for the first time, like any other.
    if (Date.parse(claimedAt) < Date.parse(state.createdAt ?? "")) continue;
    forget(ctx, threadId);
    ctx.stepIn.startAfresh(threadId, live, claimedAt);
    // A turn still running behind a queued one: its end is looked up, which it isn't for a thread no bot had (snapshot.js).
    if (live.activeRunId !== live.latestRunId) ctx.snapshot.reviveEnd(threadId, live.activeRunId);
    if (ctx.takeoverOn && deps.readTakeovers().threads[threadId]) {
      deps.updateTakeover(threadId, (prev) => (Date.parse(prev?.since ?? prev?.at ?? "") > Date.parse(claimedAt) ? prev : null));
    }
    const record = seenAtClaim(ctx, live, bot, claimedAt);
    if (!ctx.retire.claimed(threadId, bot, record) && record) state.threads[threadId] = record;
    // Settled with a turn still going: only a final wake tells of its end (finals.js).
    if (isShellThreadSettled(live) && isBusy(live)) ctx.finals.watch(bot, threadId, live, "claimed");
    if (state.pauses?.[threadId]) state.pauses[threadId].bot = bot;
    log("thread-claimed", { bot, threadId, status: live.status ?? null });
  }
  if (dirty) ctx.persistNow();
}

/** Drop what is kept for the thread about its former bot's wakes: in the state file, and in each part (as for a thread that is gone). */
function forget(ctx, threadId) {
  ctx.jobs.dropJobHold(threadId);
  for (const map of [...BOT_MAPS, "wakeCap"]) if (ctx.state[map]) delete ctx.state[map][threadId];
  for (const part of botParts(ctx)) part.prune((id) => id === threadId, idOfKey);
}

/** The record of what the thread showed when it was claimed (settled or not), or null: nothing ended yet, it came after, or a request is open. */
function seenAtClaim(ctx, live, bot, claimedAt) {
  // Also a completed run held for pending work, as for a handback: what comes of that work is a new run.
  const shown = { ...live, settledAt: null, settledOverride: null };
  const derived = deriveNotifyState(shown, ctx.nowMs(), { ignoreHold: true, threads: ctx.liveById }) ?? ctx.derive(shown);
  if (!derived || derived.status === QUESTION_STATUS || derived.status === APPROVAL_STATUS || Date.parse(derived.at ?? "") > Date.parse(claimedAt)) return null;
  // As a handback records it: decided, with nothing sent (finals.js QUIET_OUTCOMES). `claimed`: the claim's own output
  // told the bot, so no idle reminder of it comes either (woken.js toldOfRun).
  return { bot, key: derived.key, status: derived.status, at: ctx.isoNow(), outcome: "handed-back", claimed: true };
}
