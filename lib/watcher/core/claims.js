import { sameBot } from "../../text.js";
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

/** Another bot claimed the thread since a wake to `bot` was planned: it is not `bot`'s to hear any more. */
export function claimedAway(ctx, threadId, bot) {
  const owner = ctx.deps.readTracked().find((t) => t.threadId === threadId)?.bot;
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
  if (state.claims) {
    const ids = new Set(tracked.map((t) => t.threadId));
    for (const id of Object.keys(state.claims)) {
      if (ids.has(id)) continue;
      delete state.claims[id];
      dirty = true;
    }
  }
  for (const { bot, threadId, claimedAt } of tracked) {
    if (!claimedAt || state.claims?.[threadId] === claimedAt) continue;
    const live = ctx.liveById.get(threadId);
    if (!live) continue;
    forget(ctx, threadId);
    ctx.stepIn.startAfresh(threadId, live, claimedAt);
    if (ctx.takeoverOn && deps.readTakeovers().threads[threadId]) {
      deps.updateTakeover(threadId, (prev) => (Date.parse(prev?.since ?? prev?.at ?? "") > Date.parse(claimedAt) ? prev : null));
    }
    const record = seenAtClaim(ctx, live, bot, claimedAt);
    if (!ctx.retire.claimed(threadId, bot, record) && record) state.threads[threadId] = record;
    if (state.pauses?.[threadId]) state.pauses[threadId].bot = bot;
    (state.claims ??= {})[threadId] = claimedAt;
    dirty = true;
    log("thread-claimed", { bot, threadId, status: live.status ?? null });
  }
  if (dirty) ctx.persistNow();
}

/** Drop what is kept for the thread about its former bot's wakes: in the state file, and in each part (as for a thread that is gone). */
function forget(ctx, threadId) {
  for (const map of [...BOT_MAPS, "wakeCap"]) if (ctx.state[map]) delete ctx.state[map][threadId];
  for (const part of botParts(ctx)) part.prune((id) => id === threadId, idOfKey);
}

/** The record of what the thread showed when it was claimed (settled or not), or null: nothing ended yet, it came after, or a request is open. */
function seenAtClaim(ctx, live, bot, claimedAt) {
  const derived = ctx.derive({ ...live, settledAt: null, settledOverride: null });
  if (!derived || derived.status === QUESTION_STATUS || derived.status === APPROVAL_STATUS || Date.parse(derived.at ?? "") > Date.parse(claimedAt)) return null;
  // As a handback records it: decided, with nothing sent (finals.js QUIET_OUTCOMES).
  return { bot, key: derived.key, status: derived.status, at: ctx.isoNow(), outcome: "handed-back" };
}
