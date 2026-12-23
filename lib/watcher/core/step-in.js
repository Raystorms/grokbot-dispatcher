import { deriveNotifyState } from "../../wake/derive.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { claimFloor } from "./claims.js";
import { userMark } from "./planning.js";
import { classifyNewUserMessages } from "../../takeover.js";
import { HELD_STATES } from "../../state/takeover-store.js";
import { MAX_DELIVERY_ROUNDS, USER_RECHECK_MS } from "./constants.js";
import { redactStrict } from "../../redact.js";

/** How much of what the user typed the takeover entry keeps (`message`), for `threads` and the setup page. */
export const STEPPED_IN_MESSAGE_MAX = 600;

/** The user's message for the takeover entry: secrets redacted, cut at STEPPED_IN_MESSAGE_MAX (`…` marks a cut). */
export function steppedInMessage(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const s = redactStrict(text.trim());
  return s.length > STEPPED_IN_MESSAGE_MAX ? `${s.slice(0, STEPPED_IN_MESSAGE_MAX - 1)}…` : s;
}

const newer = (a, b) => {
  const x = Date.parse(a ?? "");
  if (!Number.isFinite(x)) return false;
  const y = Date.parse(b ?? "");
  return !Number.isFinite(y) || x > y;
};

/**
 * Takeover detection (on when `deps.fetchProjection` is given): a new user message in a bot's thread
 * that no bot sent and that answers nothing pending means the user stepped in. The thread is paused silently: no wake
 * says so (the bot learns it when it next acts on the thread: `threads`, `read` and `send` show `takeover`; a send into a
 * CLI session is refused), and its
 * notifications for that thread are held (states recorded, not sent) until it is handed back. See lib/takeover.js.
 * @param {object} ctx the core's shared context
 */
export function createStepIn(ctx) {
  const { deps, state, log, liveById, queued, nowMs, isoNow, schedulePersist, persistNow, takeoverOn } = ctx;
  /** threadIds whose new user messages are being classified */
  const userChecks = new Set();
  /** threadId -> { attempts, notBefore }: classification to look at again (projection behind, or failed) */
  const userCheckRetry = new Map();
  /** threadId -> handbacks applied; work started before a handback must not undo it */
  const handbackGen = new Map();

  /** A new user message is being classified, or is to be looked at again. */
  const checking = (threadId) => userChecks.has(threadId) || userCheckRetry.has(threadId);
  /** How many handbacks the thread has had: a delivery started before one must not record over it. */
  const handbackGenOf = (threadId) => handbackGen.get(threadId) ?? 0;

  /** The user has the thread, or may: stepped in, or a user message not classified yet (it may be the user stepping in). */
  function heldByUser(threadId) {
    return userHold(threadId) !== null;
  }

  /**
   * heldByUser, telling why: "held" (its takeover entry: stepped in or taken over), "pending" (a user message being
   * classified, or takeover.json unreadable: it may be held), "unseen" (a user message newer than the last one looked
   * at, not classified yet: one in a settled thread never is, its mark is only moved), or null (the bot has it).
   */
  function userHold(threadId) {
    if (!takeoverOn) return null;
    if (userChecks.has(threadId) || userCheckRetry.has(threadId)) return "pending";
    const seen = state.userSeen[threadId];
    if (seen !== undefined && newer(userMark(liveById.get(threadId)), seen)) return "unseen";
    try {
      return HELD_STATES.has(deps.readTakeovers().threads[threadId]?.state) ? "held" : null;
    } catch {
      return "pending";
    }
  }

  /**
   * Classify new user messages and apply handbacks.
   * @returns {Record<string, object>} takeover entries by threadId
   */
  function scanUserMessages(tracked) {
    const threads = deps.readTakeovers().threads;
    let dirty = false;
    // Asked once per bot in a pass, not once per thread: it looks at the bot's sent log on disk.
    const tells = new Map();
    const canTellFor = (bot) => {
      if (!deps.hasSentLog) return true;
      if (!tells.has(bot)) tells.set(bot, deps.hasSentLog(bot));
      return tells.get(bot);
    };
    for (const { bot, threadId } of tracked) {
      const live = liveById.get(threadId);
      if (!live || live.deletedAt) continue;
      const latest = userMark(live);
      const entry = threads[threadId];
      if (entry?.state === "handed-back") {
        handBack(bot, threadId, live, entry);
        continue;
      }
      const seen = state.userSeen[threadId];
      // First sight (incl. the launch prompt), settled, already held, or a bot whose grokbot-dispatcher doesn't
      // record what it sends (no sent log: its messages can't be told from the user's): just move the mark.
      if (seen === undefined || isShellThreadSettled(live) || HELD_STATES.has(entry?.state) || !canTellFor(bot)) {
        userCheckRetry.delete(threadId);
        if (seen !== latest) {
          state.userSeen[threadId] = latest;
          dirty = true;
        }
      } else if (newer(latest, seen)) {
        const retry = userCheckRetry.get(threadId);
        if (!retry || nowMs() >= retry.notBefore) startUserCheck(bot, threadId, seen, latest);
      } else {
        userCheckRetry.delete(threadId);
      }
    }
    if (dirty) schedulePersist();
    return deps.readTakeovers().threads;
  }

  /** Look again later (the projection was behind the shell, or could not be read); bounded. */
  function retryUserCheck(bot, threadId, latest, reason) {
    const attempts = (userCheckRetry.get(threadId)?.attempts ?? 0) + 1;
    if (attempts >= MAX_DELIVERY_ROUNDS) {
      // Don't hold the thread's notifications forever.
      userCheckRetry.delete(threadId);
      state.userSeen[threadId] = latest;
      log("user-check-gave-up", { bot, threadId, reason, attempts });
      return;
    }
    userCheckRetry.set(threadId, { attempts, notBefore: nowMs() + USER_RECHECK_MS });
    deps.later?.(USER_RECHECK_MS, () => ctx.evaluate());
  }

  function startUserCheck(bot, threadId, seen, latest) {
    if (userChecks.has(threadId)) return;
    userChecks.add(threadId);
    const gen = handbackGen.get(threadId) ?? 0;
    Promise.resolve()
      .then(() => deps.fetchProjection(threadId))
      .then((projection) => {
        // Handed back while this ran: the handback's baseline wins over anything seen before it.
        if ((handbackGen.get(threadId) ?? 0) !== gen) return;
        const result = classifyNewUserMessages(projection, seen || null, deps.readSent(threadId), claimFloor(ctx, threadId));
        if (result.steppedIn) {
          const { messageId, at } = result.steppedIn;
          const message = steppedInMessage(result.steppedIn.text);
          const entry = deps.updateTakeover(threadId, (prev) =>
            HELD_STATES.has(prev?.state)
              ? prev
              : { bot, state: "paused", since: at, messageId, at: isoNow(), ...(message ? { message } : {}) },
          );
          // The pass's takeovers (wake groups read them between passes) see it now, not on the next pass.
          ctx.passTakeovers = { ...ctx.passTakeovers, [threadId]: entry ?? { state: "paused", since: at } };
          queued.delete(threadId);
          userCheckRetry.delete(threadId);
          log("user-stepped-in", { bot, threadId, at });
          state.userSeen[threadId] = latest;
        } else {
          // Only as far as the messages actually seen: one the shell already reports but the
          // projection doesn't show yet is classified on the next look, not skipped.
          const reached = newer(result.seenUpTo, seen) ? result.seenUpTo : seen;
          state.userSeen[threadId] = reached;
          if (newer(latest, reached)) retryUserCheck(bot, threadId, latest, "projection-behind");
          else userCheckRetry.delete(threadId);
        }
        schedulePersist();
      })
      .catch((e) => {
        log("user-check-failed", { bot, threadId, error: e?.message ?? String(e) });
        if ((handbackGen.get(threadId) ?? 0) !== gen) return;
        retryUserCheck(bot, threadId, latest, "fetch-failed");
        schedulePersist();
      })
      .finally(() => {
        userChecks.delete(threadId);
        ctx.evaluate();
      });
  }

  /**
   * The bot has the thread as of `at` (a handback, a claim): what was looked up of the user's messages, queued or on its way for it before is
   * dropped, and the user messages up to then are not classified. Later ones are, as usual.
   */
  function startAfresh(threadId, live, at) {
    handbackGen.set(threadId, (handbackGen.get(threadId) ?? 0) + 1);
    userCheckRetry.delete(threadId);
    queued.delete(threadId);
    const latest = userMark(live);
    state.userSeen[threadId] = Number.isFinite(Date.parse(at ?? "")) && newer(latest, at) ? at : latest;
  }

  /**
   * Resume from the thread's state at handback: record it as already seen, replay nothing. A state
   * reached after the handback is new and is left for the planner to send.
   */
  function handBack(bot, threadId, live, entry) {
    startAfresh(threadId, live, entry?.at);
    ctx.snapshot.hiddenEnds.delete(threadId); // ended before the handback: absorbed like everything else
    const handedAt = Date.parse(entry?.at ?? "");
    // Even a completed run held for pending work: the handback absorbs it (and so its `stalled`,
    // see isCoveredBy). A follow-up queued behind a task has no such state; a stall already due is absorbed. So is a
    // request a delegated helper asked while the user had the thread (lib/wake/helpers.js), as the thread's own is.
    const derived = deriveNotifyState(live, nowMs(), { ignoreHold: true, threads: ctx.liveById }) ?? ctx.derive(live);
    const afterHandback = Boolean(derived) && Number.isFinite(handedAt) && Date.parse(derived.at ?? "") > handedAt;
    if (derived && !afterHandback) {
      state.threads[threadId] = { bot, key: derived.key, status: derived.status, at: isoNow(), outcome: "handed-back" };
    }
    deps.updateTakeover(threadId, (prev) => (prev?.state === "handed-back" ? null : prev));
    // With takeover.json: the messages the handback absorbed must not be classified again after a restart.
    persistNow();
    log("handed-back", { bot, threadId, status: derived?.status ?? null, ...(afterHandback ? { sendsNext: derived.status } : {}) });
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone) {
    for (const map of [handbackGen, userCheckRetry]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
  }

  /** A user message is being classified (the auto-update waits for it). */
  const busy = () => userChecks.size > 0;

  return { checking, handbackGenOf, startAfresh, heldByUser, userHold, scanUserMessages, busy, prune };
}
