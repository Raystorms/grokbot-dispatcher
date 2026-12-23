import { APPROVAL_STATUS, QUESTION_STATUS } from "../../wake/statuses.js";

/** What the state file keeps per thread about wakes for its bot: another bot's say nothing about what this one was told. */
const PER_BOT_STATE = ["threads", "holdSeen", "jobHolds", "worktreeStalls", "settling", "foldedEnds", "woken", "wakeCap", "nudges"];

/** Another bot claimed the thread since a wake to `bot` was planned: it is not `bot`'s to hear any more. */
export function claimedAway(ctx, threadId, bot) {
  const owner = ctx.deps.readTracked().find((t) => t.threadId === threadId)?.bot;
  return owner !== undefined && owner.toLowerCase() !== String(bot).toLowerCase();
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
    for (const id of Object.keys(state.claims)) if (!ids.has(id)) dirty = delete state.claims[id];
  }
  for (const { bot, threadId, claimedAt } of tracked) {
    const live = claimedAt && state.claims?.[threadId] !== claimedAt ? ctx.liveById.get(threadId) : null;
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
  for (const map of PER_BOT_STATE) if (ctx.state[map]) delete ctx.state[map][threadId];
  const { tasks, waits, jobs, worktreeStall, finals, delivery, woken, folds, settle, notices, groups, cap } = ctx;
  const idOf = (key) => key.slice(0, key.indexOf("|"));
  for (const part of [tasks, waits, jobs, worktreeStall, finals, delivery, woken, folds, settle, notices, groups, cap]) part.prune((id) => id === threadId, idOf);
}

/** The record of what the thread showed when it was claimed (settled or not), or null: nothing ended yet, it came after, or a request is open. */
function seenAtClaim(ctx, live, bot, claimedAt) {
  const derived = ctx.derive({ ...live, settledAt: null, settledOverride: null });
  if (!derived || derived.status === QUESTION_STATUS || derived.status === APPROVAL_STATUS || Date.parse(derived.at ?? "") > Date.parse(claimedAt)) return null;
  // As a handback records it: decided, with nothing sent (finals.js QUIET_OUTCOMES).
  return { bot, key: derived.key, status: derived.status, at: ctx.isoNow(), outcome: "handed-back" };
}
