import { codedError } from "../coded-error.js";
import { recordBackend } from "../backend/default.js";
import { sameBot } from "../text.js";
import { change, fieldsOf, getThread, listThreads, publicRecord } from "./thread-store.js";

const ownedByAnother = (threadId, owner) =>
  codedError(`Thread "${threadId}" is bot ${owner}'s: nothing was claimed. Pass --force (or --any-thread) to move it to this bot; ${owner} then gets no more wakes for it.`, "thread-owned", {
    details: { owner },
  });

/** Refuses (code `thread-owned`) a thread the store has as another bot's, unless `force`. */
export function assertClaimable(bot, threadId, force) {
  const owner = getThread(threadId)?.bot;
  if (owner && !sameBot(owner, bot) && !force) throw ownedByAnother(threadId, owner);
}

/**
 * Make a thread `spec.bot`'s in the thread store (`claim`, `send --claim`): one the store doesn't have is added,
 * Active; another bot's moves to it only with `force` (else code `thread-owned`), keeping its record but for what the
 * other bot arranged or said about it (its wake group, keep-open mark, settle and stop marks and last wake). The
 * bot's own Active thread is left as it is, unless `renew` (the user had it), but for `reclaimedAt`: what the user
 * wrote by then is not them stepping in.
 *
 * A claim sets `claimedAt`, which has the watcher start the thread afresh for the bot (lib/watcher/core/claims.js), and
 * `reopenedAt`, so a Settled thread is tracked again once its backend shows it unsettled (thread-store.js markReopened).
 * @param {object} spec as upsertThread's
 * @returns {{ record: object, alreadyOwned: boolean, previousBot: string | null }}
 */
export function claimStoredThread(spec, { force = false, renew = false } = {}, deps = {}) {
  const { threadId, bot } = spec;
  return change((tx, nowIso) => {
    const backend = recordBackend(spec);
    const found = tx.get(threadId) ?? (backend === "t3" ? tx.twinOf(threadId) : null);
    const marks = { reopenedAt: nowIso, claimedAt: nowIso };
    if (!found) {
      const rec = { threadId, bot, backend, title: null, ...fieldsOf(spec), createdAt: nowIso, ...marks };
      tx.put(rec, "active", nowIso);
      return { record: publicRecord({ rec, state: "active" }), alreadyOwned: false, previousBot: null };
    }
    const previousBot = sameBot(found.rec.bot, bot) ? null : found.rec.bot;
    // Again, past assertClaimable: another bot may have claimed it meanwhile.
    if (previousBot && !force) throw ownedByAnother(threadId, previousBot);
    // Held under the other form of its id (twinOf): moved to `threadId`, the form its backend answers to.
    const twin = found.rec.threadId !== threadId;
    if (!previousBot && found.state === "active" && !renew && !twin) {
      const rec = { ...found.rec, reclaimedAt: nowIso };
      tx.put(rec, found.state, nowIso);
      return { record: publicRecord({ rec, state: found.state }), alreadyOwned: true, previousBot };
    }
    const { botSettledAt: _s, botStoppedAt: _t, wakeRecord: _w, reclaimedAt: _r, ...rec } = found.rec;
    if (previousBot) for (const field of ["group", "keepOpen", "keepOpenAt"]) delete rec[field];
    if (twin) tx.drop(found.rec.threadId);
    const next = { ...rec, threadId, bot, ...marks };
    tx.put(next, found.state, nowIso);
    return { record: publicRecord({ rec: next, state: found.state }), alreadyOwned: !previousBot, previousBot };
  }, deps);
}

/** The threads that may sit in one of `bot`'s worktrees: its own, and any a bot claimed (it may have been this one's). */
export const threadsNearBot = (bot, deps = {}) => listThreads({}, deps).filter((rec) => sameBot(rec.bot, bot) || rec.claimedAt);
