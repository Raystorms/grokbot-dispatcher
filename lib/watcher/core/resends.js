import { findBotConfig } from "../../state/notify-config.js";
import { isCoveredByIdleReminder, userMark } from "./planning.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { APPROVAL_STATUS, QUESTION_STATUS } from "../../wake/statuses.js";
import { kindOf } from "../../wake/kinds/index.js";
import { MAX_RESENDS, RESEND_EVERY_MS, RESEND_FIRST_MS } from "./constants.js";
import { withUsage } from "./delivery.js";
import { failureFields } from "./send.js";
import { wantsResult } from "../../wake/result.js";
import { POOL_RELEASED } from "./groups.js";
import { staleReason } from "./stale.js";
import { claimedAway } from "./claims.js";
import { freshApprovalPayload } from "./wake-blocks.js";

/** Records whose wake reached the bot and may be re-sent: sent, a duplicate of one sent, or carried in another wake's `pooled` block. */
const RESENDABLE = new Set(["notified", "dry-run", "duplicate", POOL_RELEASED]);

/**
 * A wake the bot has not `read` since is re-sent (`resend: n`) after RESEND_FIRST_MS, then every
 * RESEND_EVERY_MS, at most MAX_RESENDS times, while the thread is still in that state, unsettled and not
 * paused, and nobody wrote in it since. Counted either way, so a webhook that keeps failing can't make it
 * unbounded. Which wakes, the bot's `resend` mode says (lib/wake/policy.js): `input-only` (the default) only
 * a question or approval (someone is blocked), `all` every wake, `off` none. An approval the bot can't answer
 * (`approval.answerable: false`: the user decides it in the session) is never re-sent. A wake that reached the
 * bot inside another one's `pooled` block is re-sent the same way, by itself.
 * @param {object} ctx the core's shared context
 */
export function createResends(ctx) {
  const { deps, state, log, liveById, inFlight, stats, nowMs, isoNow, takeoverOn } = ctx;
  const { readConfig } = deps;
  /** The send (send.js, through delivery): a POST, or a dry run's log line, after the same checks either way. */
  const send = (entry, payload) => ctx.delivery.send.wake(entry, payload);

  /** Wakes delivered but not `read` since and now due again (see RESEND_*). */
  function planResends(tracked, takeovers) {
    const out = [];
    for (const { bot, threadId } of tracked) {
      const rec = state.threads[threadId];
      // A `duplicate` stands for the same wake sent earlier (its sentAt): re-sent on that wake's clock. A pooled wake
      // (`pool-released`) on the clock of the wake that carried it, and by itself.
      // Ended by a snooze (evaluate.js snoozedHolds): unsnoozing replays nothing.
      if (!rec?.payload || !RESENDABLE.has(rec.outcome) || rec.resendEnded) continue;
      const resends = rec.resends ?? 0;
      if (resends >= MAX_RESENDS || inFlight.has(threadId)) continue;
      // Planned once the change to the resume under way is done (its end evaluates again).
      if (ctx.limits.limitChangeHolds(threadId, rec.key, rec.payload.status)) continue;
      const sentAt = Date.parse(rec.sentAt ?? rec.at ?? "");
      if (!Number.isFinite(sentAt) || nowMs() < sentAt + RESEND_FIRST_MS + resends * RESEND_EVERY_MS) continue;
      if (!resendStillWanted(bot, threadId, rec, takeovers)) continue;
      // The thread's wake cap is full (cap.js): the re-send waits for room, like any other wake of the thread.
      if (ctx.cap.holds({ bot, threadId, key: rec.key }, rec.payload)) continue;
      out.push({ bot, threadId, rec, n: resends + 1 });
    }
    return out;
  }

  /** The bot's `resend` mode re-sends this wake. Never an approval only the user can answer: re-sending it changes nothing. */
  function resendAllowed(bot, rec) {
    if (rec.userOnly || rec.payload?.approval?.answerable === false) return false;
    // The backend takes no answers: whatever the record kept, its approvals are the user's.
    if ((rec.payload?.status ?? rec.status) === APPROVAL_STATUS && ctx.deps.answersRequests === false) return false;
    const { resend } = ctx.wakePolicyFor(bot);
    if (resend === "all") return true;
    // `input-only`: the kinds someone is blocked on (a question, an approval: `resend: "input"`, lib/wake/kinds/).
    return resend === "input-only" && kindOf(rec.payload?.status ?? rec.status)?.resend === "input";
  }

  /**
   * The bot's mode re-sends it, the thread is still in the wake's state, unsettled, not paused, nobody wrote in
   * it since (the bot's own message is a sign it has the wake), and the bot hasn't read it since.
   */
  function resendStillWanted(bot, threadId, rec, takeovers) {
    if (!resendAllowed(bot, rec)) return false;
    const cur = state.threads[threadId];
    if (cur?.key !== rec.key || cur.at !== rec.at || claimedAway(ctx, threadId, bot)) return false;
    const live = liveById.get(threadId);
    if (!live || live.deletedAt || isShellThreadSettled(live)) return false;
    if (Date.parse(userMark(live)) >= Date.parse(rec.sentAt ?? rec.at ?? "")) return false;
    if (ctx.wakesHeld(takeovers, threadId) || ctx.stepIn.checking(threadId)) return false;
    // Stopped, settled or archived since (stale.js): the bot has moved on from it.
    if (rec.payload && staleReason({ key: rec.key, payload: rec.payload }, live, ctx.botMarks?.get(threadId))) return false;
    // Moved on (the bot followed up, or a newer state was sent): nothing left to re-send. A wake stands for
    // the state it was recorded over (`covers`): a pause wake for the compaction's end, a run's end for a
    // follow-up cancelled before it started. An idle reminder, once sent, stands for its run's end (which the
    // thread shows again: the bot has been told of it).
    // A question or approval only while that request still waits: one recorded over a pause carries the pause's
    // `covers`, which its thread shows again once it is answered.
    const now = ctx.derive(live)?.key;
    const status = rec.payload?.status ?? rec.status;
    if (status === QUESTION_STATUS || status === APPROVAL_STATUS) {
      if (now !== rec.key) return false;
    } else if (now !== rec.key && !(rec.covers && now === rec.covers) && !isCoveredByIdleReminder(rec.key, now)) return false;
    let readAt = null;
    try {
      readAt = deps.lastReadAt?.(bot, threadId) ?? null;
    } catch {
      readAt = null;
    }
    // From when the wake's POST started: a bot that reads while the webhook call is still open has it.
    return !(Date.parse(readAt ?? "") >= Date.parse(rec.sentAt ?? rec.at ?? ""));
  }

  function resend({ bot, threadId, rec, n }) {
    const { limitChangeHolds, withLimitResume } = ctx.limits;
    // A folded `merge` block is one-shot (already delivered with the first wake): never repeat it on unread re-sends.
    // A question's or approval's `pr` is read again as the re-send goes out (withThreadPr), never the first one's.
    const { merge: _m, pr: _pr, ...basePayload } = rec.payload ?? {};
    const withPr = (p) => Promise.resolve(ctx.delivery.withThreadPr?.({ bot, threadId }, p) ?? p);
    const payload = withLimitResume(threadId, rec.key, { ...basePayload, resend: n });
    const done = (outcome) => {
      // Only onto the same wake: a newer state recorded meanwhile starts its own count.
      const cur = state.threads[threadId];
      if (cur?.key !== rec.key || cur.at !== rec.at) return;
      ctx.delivery.record(threadId, { ...cur, resends: n, resentAt: isoNow(), lastResend: outcome });
    };
    const entry = findBotConfig(readConfig(), bot);
    if (!entry && ctx.delivery.send.needsEntry) return Promise.resolve();
    // The bot's config names a connector that can't deliver (e.g. an unknown type): said once, then no
    // more re-sends of this wake, as for a first delivery it rejected. A dry run sends through no connector.
    if (entry?.error && ctx.delivery.send.needsEntry) {
      const takeovers = takeoverOn ? deps.readTakeovers().threads : {};
      if (resendStillWanted(bot, threadId, rec, takeovers)) {
        log("notify-failed", { bot, threadId, status: payload.status, resend: n, http: null, attempts: 0, error: entry.error, permanent: true });
        ctx.delivery.record(threadId, { ...state.threads[threadId], resends: MAX_RESENDS, resentAt: isoNow(), lastResend: "rejected" });
      }
      return Promise.resolve();
    }
    inFlight.add(threadId);
    /** An approval re-send's payload as it went out (its `approvals` read afresh). */
    let listed = null;
    return ctx.delivery.usageFor(threadId)
      // Again just before the POST: read, settled or paused since it was planned.
      .then((usage) => {
        const takeovers = takeoverOn ? deps.readTakeovers().threads : {};
        // A change to the resume under way: the re-send waits for it (planned again once it is done).
        if (limitChangeHolds(threadId, rec.key, payload.status)) return null;
        if (!(resendStillWanted(bot, threadId, rec, takeovers) && ctx.canSend())) return null;
        const finalPayload = withLimitResume(threadId, rec.key, payload);
        // An approval's blocks read again: the approvals pending now, not those when it first went out.
        if (finalPayload.status === APPROVAL_STATUS) {
          return Promise.resolve(ctx.delivery.withApproval({ bot, threadId, key: rec.key, payload: freshApprovalPayload(finalPayload) })).then(withPr).then((p) => {
            const takeoversNow = takeoverOn ? deps.readTakeovers().threads : {};
            if (!(resendStillWanted(bot, threadId, rec, takeoversNow) && ctx.canSend())) return null;
            listed = p;
            return send(entry, withUsage(ctx.delivery.withFlags(threadId, p, rec.key), usage));
          });
        }
        if (!wantsResult(finalPayload.status)) {
          return withPr(finalPayload).then((p) => {
            if (!(resendStillWanted(bot, threadId, rec, takeoverOn ? deps.readTakeovers().threads : {}) && ctx.canSend())) return null;
            return send(entry, withUsage(ctx.delivery.withFlags(threadId, p, rec.key), usage));
          });
        }
        return ctx.delivery.withResult({ bot, threadId, key: rec.key, payload: finalPayload }).then((p) => {
          // Re-check: withResult is async (projection lookup); things may have changed since.
          const takeoversNow = takeoverOn ? deps.readTakeovers().threads : {};
          if (!(resendStillWanted(bot, threadId, rec, takeoversNow) && ctx.canSend())) return null;
          return send(entry, withUsage(ctx.delivery.withFlags(threadId, p, rec.key), usage));
        });
      })
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then((res) => {
        if (res === null) return;
        if (!res.dryRun) log(res.ok ? "notified" : "notify-failed", {
          bot,
          threadId,
          status: payload.status,
          resend: n,
          http: res.status ?? null,
          attempts: res.attempts,
          ...(res.ok ? {} : failureFields(res)),
        });
        if (res.ok) stats.notified++;
        // Not for a bot that lost the thread to a claim while it went out (claims.js).
        if (res.ok && !claimedAway(ctx, threadId, bot)) {
          // A re-send costs the bot a turn too: counted for the thread's wake cap (cap.js), kept with the record below.
          ctx.cap.note(threadId, bot);
          // The approvals it listed now are told with it.
          if (listed) ctx.woken.noteListed(threadId, rec.key, listed, isoNow());
        }
        // Counted either way, so a webhook that keeps failing can't make this unbounded.
        done(res.ok ? (res.dryRun ? "dry-run" : "notified") : "failed");
      })
      .finally(() => inFlight.delete(threadId))
      .then(() => ctx.afterFlight(threadId, claimedAway(ctx, threadId, bot) ? null : rec.key));
  }
  return { planResends, resend };
}
