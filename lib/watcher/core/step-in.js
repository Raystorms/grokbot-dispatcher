import { findBotConfig, notifyUserName } from "../../state/notify-config.js";
import { deriveNotifyState, isShellThreadSettled, wakeTitle } from "./planning.js";
import { classifyNewUserMessages } from "../../takeover.js";
import { HELD_STATES } from "../../state/takeover-store.js";
import { STEPPED_IN_STATUS } from "../../wake/statuses.js";
import { MAX_DELIVERY_ROUNDS, STEPPED_IN_BACKOFF_MS, USER_RECHECK_MS } from "./constants.js";
import { rejectedOutcome, withUsage } from "./delivery.js";
import { withHints } from "../../wake/hints.js";
import { redactStrict } from "../../redact.js";

/** How much of what the user typed a `user-stepped-in` wake carries (`message`), so the bot needn't read the thread. */
export const STEPPED_IN_MESSAGE_MAX = 600;

/** The user's message for the wake: secrets redacted, cut at STEPPED_IN_MESSAGE_MAX (`…` marks a cut). */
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
 * that no bot sent and that answers nothing pending means the user stepped in. The bot is woken once
 * (`user-stepped-in`) and its notifications for that thread are held (states recorded, not sent) until
 * it hands the thread back. See lib/takeover.js.
 * @param {object} ctx the core's shared context
 */
export function createStepIn(ctx) {
  const { deps, state, log, liveById, queued, stats, nowMs, isoNow, schedulePersist, persistNow, takeoverOn, dryRun } = ctx;
  const { post } = deps;
  /** threadIds whose new user messages are being classified */
  const userChecks = new Set();
  /** threadId -> { attempts, notBefore }: classification to look at again (projection behind, or failed) */
  const userCheckRetry = new Map();
  /** threadId -> handbacks applied; work started before a handback must not undo it */
  const handbackGen = new Map();
  const steppedInFlight = new Set();
  /** threadId -> delivery rounds of its stepped-in wake failed in a row (cleared once sent or backed off) */
  const steppedInRounds = new Map();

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
    if (seen !== undefined && newer(liveById.get(threadId)?.latestUserMessageAt, seen)) return "unseen";
    try {
      return HELD_STATES.has(deps.readTakeovers().threads[threadId]?.state) ? "held" : null;
    } catch {
      return "pending";
    }
  }

  /**
   * Classify new user messages, apply handbacks, and (re)send pending stepped-in wakes.
   * @returns {Record<string, object>} takeover entries by threadId
   */
  function scanUserMessages(tracked, config) {
    let threads = deps.readTakeovers().threads;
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
      const latest = live.latestUserMessageAt ?? "";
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
    threads = deps.readTakeovers().threads;
    for (const { bot, threadId } of tracked) {
      const entry = threads[threadId];
      const live = liveById.get(threadId);
      const waitUntil = Date.parse(entry?.retryAfter ?? "");
      if (
        entry?.state === "paused" &&
        entry.notified === false &&
        !(waitUntil > nowMs()) &&
        live &&
        !isShellThreadSettled(live)
      ) {
        deliverSteppedIn(bot, threadId, entry, live, config);
      }
    }
    return threads;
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
        const result = classifyNewUserMessages(projection, seen || null, deps.readSent(threadId));
        if (result.steppedIn) {
          const { messageId, at } = result.steppedIn;
          const message = steppedInMessage(result.steppedIn.text);
          deps.updateTakeover(threadId, (prev) =>
            HELD_STATES.has(prev?.state)
              ? prev
              : { bot, state: "paused", since: at, messageId, at: isoNow(), notified: false, ...(message ? { message } : {}) },
          );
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
   * Resume from the thread's state at handback: record it as already seen, replay nothing. A state
   * reached after the handback is new and is left for the planner to send.
   */
  function handBack(bot, threadId, live, entry) {
    handbackGen.set(threadId, (handbackGen.get(threadId) ?? 0) + 1);
    userCheckRetry.delete(threadId);
    ctx.snapshot.hiddenEnds.delete(threadId); // ended during the pause: absorbed like everything else
    const handedAt = Date.parse(entry?.at ?? "");
    // Even a completed run held for pending work: the handback absorbs it (and so its `stalled`,
    // see isCoveredBy). A follow-up queued behind a task has no such state; a stall already due is absorbed.
    const derived = deriveNotifyState(live, nowMs(), { ignoreHold: true }) ?? ctx.derive(live);
    const afterHandback = Boolean(derived) && Number.isFinite(handedAt) && Date.parse(derived.at ?? "") > handedAt;
    if (derived && !afterHandback) {
      state.threads[threadId] = { bot, key: derived.key, status: derived.status, at: isoNow(), outcome: "handed-back" };
    }
    // Messages up to the handback belong to the pause; later ones are classified as usual.
    const latest = live.latestUserMessageAt ?? "";
    state.userSeen[threadId] = Number.isFinite(handedAt) && newer(latest, entry.at) ? entry.at : latest;
    queued.delete(threadId);
    deps.updateTakeover(threadId, (prev) => (prev?.state === "handed-back" ? null : prev));
    // With takeover.json: the messages the handback absorbed must not be classified again after a restart.
    persistNow();
    log("handed-back", { bot, threadId, status: derived?.status ?? null, ...(afterHandback ? { sendsNext: derived.status } : {}) });
  }

  function deliverSteppedIn(bot, threadId, entry, live, config) {
    if (steppedInFlight.has(threadId)) return;
    const mark = (patch) =>
      deps.updateTakeover(threadId, (prev) =>
        prev?.messageId === entry.messageId && prev.state === "paused" ? { ...prev, ...patch } : prev,
      );
    const name = notifyUserName(config);
    const payload = {
      bot,
      threadId,
      title: wakeTitle(live.title),
      projectId: live.projectId ?? null,
      status: STEPPED_IN_STATUS,
      reason: STEPPED_IN_STATUS,
      at: entry.since ?? entry.at,
      user: name,
      text: `${name} stepped in`,
      // What they typed (redacted, clipped), so the bot can ask the right question without reading the thread.
      ...(typeof entry.message === "string" && entry.message ? { message: entry.message } : {}),
    };
    if (dryRun) {
      log("notify-dry-run", { payload: withHints(payload) });
      mark({ notified: true });
      stats.notified++;
      return;
    }
    const target = findBotConfig(config, bot);
    if (!target) {
      ctx.logNoConfig(bot, threadId, STEPPED_IN_STATUS);
      mark({ notified: "no-config" });
      return;
    }
    if (!ctx.canSend()) return;
    steppedInFlight.add(threadId);
    ctx.delivery
      .usageFor(threadId)
      .then((usage) => {
        // Again just before the POST: settled, handed back or already sent since this was scheduled.
        const current = liveById.get(threadId);
        if (current && isShellThreadSettled(current)) {
          ctx.delivery.logSkip("skip-settled", { bot, threadId, status: STEPPED_IN_STATUS });
          return null;
        }
        const now = deps.readTakeovers().threads[threadId];
        if (now?.state !== "paused" || now.messageId !== entry.messageId || now.notified !== false) return null;
        // This watcher may have lost its lock while usage was read.
        if (!ctx.canSend()) return null;
        ctx.delivery.resetSkipLog(threadId);
        return post(target, withUsage(payload, usage));
      })
      .catch((e) => ({ ok: false, attempts: 0, error: e?.message ?? String(e) }))
      .then((res) => {
        if (res === null) return;
        log(res.ok ? "notified" : "notify-failed", {
          bot,
          threadId,
          status: STEPPED_IN_STATUS,
          http: res.status ?? null,
          attempts: res.attempts,
          ...(res.ok ? {} : { error: res.error, permanent: Boolean(res.permanent) }),
        });
        if (res.ok || res.permanent) {
          steppedInRounds.delete(threadId);
          mark({ notified: res.ok ? true : rejectedOutcome(res), retryAfter: undefined });
          if (res.ok) stats.notified++;
          return;
        }
        const rounds = (steppedInRounds.get(threadId) ?? 0) + 1;
        if (rounds >= MAX_DELIVERY_ROUNDS) {
          // Unlike a state notify, never give up: the thread stays paused, so the bot must learn
          // why. Back off and keep trying (also after a restart).
          steppedInRounds.delete(threadId);
          const retryAfter = new Date(nowMs() + STEPPED_IN_BACKOFF_MS).toISOString();
          log("notify-backoff", { bot, threadId, status: STEPPED_IN_STATUS, rounds, retryAfter });
          mark({ retryAfter });
          deps.later?.(STEPPED_IN_BACKOFF_MS, () => ctx.evaluate());
        } else {
          steppedInRounds.set(threadId, rounds); // the next evaluate retries
        }
      })
      .finally(() => steppedInFlight.delete(threadId));
  }

  /** Drop what is kept for threads that are gone (see pruneThreadCaches). */
  function prune(gone) {
    for (const map of [handbackGen, steppedInRounds, userCheckRetry]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
  }

  /** A stepped-in wake is on its way, or a user message is being classified (the auto-update waits for both). */
  const busy = () => steppedInFlight.size > 0 || userChecks.size > 0;

  return { checking, handbackGenOf, heldByUser, userHold, scanUserMessages, busy, prune };
}
