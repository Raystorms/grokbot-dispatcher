import { buildNotifyPayload, deriveNotifyState, isHeldForDelegatedTask, isShellThreadSettled } from "../../watcher/core/planning.js";
import { APPROVAL_STATUS, isLimitStopped, PAUSED_STATUS, QUESTION_STATUS } from "../../wake/statuses.js";
import { readNotifyState } from "../../state/notify-state-store.js";
import { HELD_STATES } from "../../takeover.js";
import { findActiveRun, turnCapabilitiesForActiveRun } from "../../backend/t3/thread-control.js";
import { newCommandId, newMessageId } from "../../backend/t3/ws-rpc.js";

/**
 * Graceful low-usage pause (opt-in per thread: `launch --pause-at <percent>`, or a per-bot default:
 * `notify pause-at`).
 *
 * While a thread with a threshold runs, the watcher reads the usage left on its provider instance (the
 * same numbers as the wake's `usage` block). Once that drops below the threshold:
 *
 * 1. `asked`: it sends the thread one short message (steered into the running turn when the provider
 *    can without cutting off a running tool, else queued behind it; see pauseDispatchMode) asking it
 *    to finish the step it is on, commit or note what's left, and stop.
 *    Only once per pause; never an interrupt or a stop. The watcher then waits, however long the turn
 *    takes. Nothing is asked while a question or approval is waiting (a message would answer it).
 * 2. `compacting`: once the turn has ended (completed, nothing pending, no delegated task out), it
 *    compacts the thread at once, while the provider's cache is warm (T3's `/compact`, as `compact` does).
 * 3. `paused`: once compaction ends (or after COMPACT_WAIT_MS), it wakes the bot with
 *    `paused-low-usage` and the reset time, and resumes the thread then ("Continue where you left off.")
 *    when nothing else happened in it meanwhile.
 *
 * The user stepping in (takeover) drops the pause: nothing more is sent or resumed. So does the thread
 * being settled, archived or deleted, and a turn that ends other than `completed` (its own wake goes
 * out as usual; a usage limit is a `limit` wake). A bot or user following up while paused cancels the
 * resume. Every message the watcher sends is recorded in the bot's sent log first, so it is never taken
 * for the user stepping in.
 *
 * Kept in the notify state (`pauses`), so a restart carries on where the last watcher was.
 */

/** Look at a running thread's usage at most this often (the usage reader caches 30 s anyway). */
export const PAUSE_CHECK_MS = 30_000;
/** Wake the bot after this long even if the compaction hasn't ended. */
export const COMPACT_WAIT_MS = 5 * 60_000;
/** Resume this long after the reset time, so the provider's own window has turned over. */
export const RESUME_MARGIN_MS = 60_000;
/** Dispatch attempts (same command id each time, so T3 applies it once) before giving up. */
export const MAX_PAUSE_DISPATCHES = 3;
const RETRY_MS = 10_000;
/** A send that was held back (the user may be stepping in, a request came up): tried again after RETRY_MS. */
const HELD_BACK = Symbol("held-back");

export const PAUSE_MESSAGE =
  "Usage on this account is running low. Please finish the step you are on, commit your work or note what is left, then stop. Don't start anything new: this thread will be resumed after the usage limit resets.";
export const RESUME_MESSAGE = "Continue where you left off. (The usage limit has reset.)";

/**
 * `--pause-at` / `notify pause-at` value: a whole percent 1–99, or `off` (also 0 or `none`) → null.
 * @returns {number | null}
 */
export function parsePauseAt(raw) {
  const s = String(raw ?? "").trim().replace(/%$/, "").toLowerCase();
  if (s === "off" || s === "none" || s === "0") return null;
  const n = Number(s);
  if (!s || !Number.isInteger(n) || n < 1 || n > 99) throw new Error(`Invalid --pause-at "${raw}" (expected a percent 1-99, or off)`);
  return n;
}

/**
 * A pause under way for `read` and `auto-resume`, from the watcher's state file: its phase (`asked`,
 * `compacting`, `paused`), threshold, usage left when it was asked, reset and resume times. null if none.
 */
export function pauseView(threadId, deps = {}) {
  let p;
  try {
    p = readNotifyState(deps).state.pauses?.[threadId];
  } catch {
    return null;
  }
  if (!p) return null;
  return {
    phase: p.phase,
    pauseAt: p.pauseAt ?? null,
    percentLeft: p.percentLeft ?? null,
    askedAt: p.askedAt ?? null,
    resetAt: p.resetAt ?? null,
    ...(p.phase === "paused" ? { resumeAt: p.resumeAt ?? null, compacted: p.compacted ?? "unknown" } : {}),
  };
}

/**
 * The thread's threshold: its own (`pauseAt` in its launch record, null = off), else the bot's default
 * (`pauseAt` in notify.json), else none.
 */
export function resolvePauseAt(tracked, config) {
  if (tracked && Object.prototype.hasOwnProperty.call(tracked, "pauseAt")) return validPercent(tracked.pauseAt);
  const defaults = config?.pauseAt;
  if (!defaults || typeof defaults !== "object" || !tracked?.bot) return null;
  const lower = String(tracked.bot).toLowerCase();
  const name = Object.keys(defaults).find((k) => k.toLowerCase() === lower);
  return name === undefined ? null : validPercent(defaults[name]);
}

function validPercent(v) {
  return Number.isInteger(v) && v >= 1 && v <= 99 ? v : null;
}

/**
 * The thread's instance is below `threshold` in the wake's usage block: the lowest percent left, and
 * when the low windows reset (the latest of them; null if any has no reset time). Expired windows (past
 * their reset) don't count. null when the instance is at or above the threshold, or unknown.
 */
export function lowUsage(usage, threshold) {
  const self = usage?.self;
  const entry = self?.provider ? usage[self.provider]?.[self.instanceId] : null;
  if (!entry || !Array.isArray(entry.windows) || !Number.isFinite(threshold)) return null;
  const low = entry.windows.filter((w) => !w.expired && Number.isFinite(w.percentLeft) && w.percentLeft < threshold);
  if (!low.length) return null;
  const resets = low.map((w) => Date.parse(w.resetsAt ?? ""));
  const resetAt = resets.every(Number.isFinite) ? new Date(Math.max(...resets)).toISOString() : null;
  return {
    percentLeft: Math.min(...low.map((w) => w.percentLeft)),
    resetAt,
    windows: low.map((w) => ({ id: w.id, label: w.label, kind: w.kind, percentLeft: w.percentLeft, resetsAt: w.resetsAt })),
  };
}

/**
 * How the pause message reaches a running turn without interrupting anything: steered in when the
 * provider steers without cutting off a running tool (T3's `activeSteeringInterruptsTools`; Codex),
 * else queued behind the turn (Claude, whose steering interrupts the running tool), else not at all.
 * Never `restart_active`, which interrupts the turn.
 * @returns {{ mode: "steer" | "queue" | "none" | "idle", dispatchMode?: object }}
 */
export function pauseDispatchMode(projection) {
  const active = findActiveRun(projection);
  if (!active) return { mode: "idle" };
  const turns = turnCapabilitiesForActiveRun(projection, active);
  if (turns?.supportsActiveSteering === true && turns.activeSteeringInterruptsTools !== true) {
    return { mode: "steer", dispatchMode: { type: "steer_active", targetRunId: active.id } };
  }
  if (turns?.supportsQueuedMessages === true) return { mode: "queue", dispatchMode: { type: "queue_after_active" } };
  return { mode: "none" };
}

/** Usage for the instance is known and none of its current windows is below the threshold. */
function usageRecovered(usage, threshold) {
  const self = usage?.self;
  const entry = self?.provider ? usage[self.provider]?.[self.instanceId] : null;
  return Boolean(entry) && Number.isFinite(entry.minPercentLeft) && lowUsage(usage, threshold) === null;
}

const BUSY = new Set(["preparing", "starting", "running", "waiting", "queued"]);
const isBusy = (live) => live.activeRunId != null || BUSY.has(live.status);
const ordinalOf = (runId) => {
  const m = /(\d+)$/.exec(String(runId ?? ""));
  return m ? Number(m[1]) : 0;
};

/**
 * The watcher's side. `deps` (from lib/watcher/core/index.js): state, persist, log, nowMs, isoNow, later, liveById,
 * usageFor(threadId), fetchProjection, dispatchCommand(command), recordSent(bot, threadId, messageId),
 * canSend, dryRun, evaluate. Off (plans nothing) without dispatchCommand, recordSent and usageFor.
 */
export function createPauseController(deps) {
  const { state, persist, log, nowMs, isoNow, liveById } = deps;
  state.pauses ??= {};
  /** threadId -> run the pause was last asked for (never asked twice for one run) */
  state.pauseAsked ??= {};
  const on = typeof deps.dispatchCommand === "function" && typeof deps.recordSent === "function" && typeof deps.usageFor === "function";
  /** threadIds with a usage look, a dispatch or a lookup in flight */
  const busy = new Set();
  /** threadId -> last usage look (ms) */
  const lastCheck = new Map();
  /** threadId -> run a dry run already logged */
  const dryLogged = new Map();
  /** threadId -> due time of a scheduled look */
  const timers = new Map();
  /** threadId -> no new send before this (ms), after one was held back */
  const backoff = new Map();
  const ready = (threadId) => !(backoff.get(threadId) > nowMs());
  const mayDispatch = () => !deps.dryRun && (deps.canSend?.() ?? true);
  /** The pause is still this one and the user hasn't taken the thread (checked again right before each send). */
  const stillWanted = (threadId, p) => state.pauses[threadId] === p && !deps.heldByUser?.(threadId) && mayDispatch();

  function scheduleAt(threadId, dueMs) {
    if (!(dueMs > nowMs()) || timers.get(threadId) === dueMs) return;
    timers.set(threadId, dueMs);
    deps.later?.(Math.min(dueMs - nowMs() + 50, 2_000_000_000), () => {
      if (timers.get(threadId) === dueMs) timers.delete(threadId);
      deps.evaluate();
    });
  }

  function drop(threadId, p, reason) {
    delete state.pauses[threadId];
    timers.delete(threadId);
    persist();
    log("pause-dropped", { bot: p.bot, threadId, phase: p.phase, reason });
  }

  /** Run `fn` for a thread unless something is already in flight for it; evaluate again after. */
  function inFlight(threadId, fn) {
    if (busy.has(threadId)) return;
    busy.add(threadId);
    Promise.resolve()
      .then(fn)
      .then((r) => {
        // Held back: not again at once (that would spin), but after a short wait.
        if (r !== HELD_BACK) return;
        backoff.set(threadId, nowMs() + RETRY_MS);
        scheduleAt(threadId, nowMs() + RETRY_MS);
      })
      .catch((e) => log("pause-error", { threadId, error: e?.message ?? String(e) }))
      .finally(() => {
        busy.delete(threadId);
        deps.evaluate();
      });
  }

  /**
   * A message to the thread, with a fixed command and message id (a retry is applied once by T3).
   * @returns {Promise<boolean>} false when nothing was sent (the pause was dropped or the user took over meanwhile)
   */
  async function dispatchMessage(p, threadId, { text, commandId, messageId, mode }) {
    if (!stillWanted(threadId, p)) return false;
    const command = {
      type: "message.dispatch",
      commandId,
      createdBy: "user",
      creationSource: "mcp",
      threadId,
      messageId,
      text,
      attachments: [],
      dispatchMode: mode,
    };
    // Before dispatch: the watcher must never see the message without knowing who sent it.
    deps.recordSent(p.bot, threadId, messageId);
    await deps.dispatchCommand(command);
    return true;
  }

  function checkUsage(t, live, threshold) {
    const { bot, threadId } = t;
    lastCheck.set(threadId, nowMs());
    inFlight(threadId, async () => {
      const usage = await deps.usageFor(threadId);
      const low = lowUsage(usage, threshold);
      if (!low) return;
      const cur = liveById.get(threadId);
      // Still running the same run, nothing pending, and not paused meanwhile.
      if (!cur || !isBusy(cur) || cur.pendingRuntimeRequest?.id || state.pauses[threadId] || cur.latestRunId !== live.latestRunId) return;
      if (!mayDispatch()) {
        if (deps.dryRun && dryLogged.get(threadId) !== cur.latestRunId) {
          dryLogged.set(threadId, cur.latestRunId);
          log("pause-dry-run", { bot, threadId, percentLeft: low.percentLeft, pauseAt: threshold, resetAt: low.resetAt });
        }
        return;
      }
      const p = {
        bot,
        phase: "asked",
        runId: cur.latestRunId,
        pauseAt: threshold,
        instanceId: usage?.self?.instanceId ?? null,
        percentLeft: low.percentLeft,
        resetAt: low.resetAt,
        windows: low.windows,
        askedAt: isoNow(),
        commandId: newCommandId(),
        messageId: newMessageId(),
        attempts: 0,
      };
      state.pauses[threadId] = p;
      state.pauseAsked[threadId] = cur.latestRunId;
      persist();
      log("pause-low-usage", { bot, threadId, runId: p.runId, percentLeft: p.percentLeft, pauseAt: threshold, resetAt: p.resetAt });
      return ask(threadId, p);
    });
  }

  /** Send the pause message to the running turn (see pauseDispatchMode). An idle thread needs none. */
  async function ask(threadId, p) {
    if (!stillWanted(threadId, p)) return HELD_BACK;
    p.attempts = (p.attempts ?? 0) + 1;
    try {
      const projection = await deps.fetchProjection(threadId);
      const { dispatchMode, mode } = pauseDispatchMode(projection);
      if ((projection?.runtimeRequests ?? []).some((r) => r?.status === "pending")) {
        // A question or approval appeared: a message now would answer it. Asked once it is resolved.
        p.attempts--;
        return HELD_BACK;
      }
      if (mode === "idle") {
        // The turn ended before the message went out: nothing to ask.
        p.asked = "turn-ended";
      } else if (mode === "none") {
        // The provider can neither steer without interrupting nor queue: wait for the turn to end.
        p.asked = "cannot-deliver";
        log("pause-not-asked", { bot: p.bot, threadId, runId: p.runId, reason: "provider can't take it without an interrupt" });
      } else {
        if (!(await dispatchMessage(p, threadId, { text: PAUSE_MESSAGE, commandId: p.commandId, messageId: p.messageId, mode: dispatchMode }))) {
          p.attempts--;
          return HELD_BACK;
        }
        p.asked = mode;
        log("pause-asked", { bot: p.bot, threadId, runId: p.runId, delivery: mode });
      }
      delete p.retryAt;
    } catch (e) {
      log("pause-ask-failed", { bot: p.bot, threadId, attempts: p.attempts, error: e?.message ?? String(e) });
      if (p.attempts >= MAX_PAUSE_DISPATCHES) p.asked = "failed";
      else {
        p.retryAt = new Date(nowMs() + RETRY_MS).toISOString();
        scheduleAt(threadId, nowMs() + RETRY_MS);
      }
    }
    if (state.pauses[threadId] === p) persist();
  }

  async function compact(threadId, p) {
    p.compactCommandId ??= newCommandId();
    p.compactMessageId ??= newMessageId();
    // Kept before it goes out: after a restart the same ids are sent again, which T3 applies once.
    persist();
    try {
      const sent = await dispatchMessage(p, threadId, {
        text: "/compact",
        commandId: p.compactCommandId,
        messageId: p.compactMessageId,
        mode: { type: "start_immediately" },
      });
      // Not sent (a user message still being classified, say): tried again shortly.
      if (!sent) return HELD_BACK;
      p.compactRequestedAt = isoNow();
      log("pause-compacting", { bot: p.bot, threadId, runId: p.endedRunId });
    } catch (e) {
      // e.g. "This provider does not support context compaction.": the pause goes on without it.
      p.compactRequestedAt = isoNow();
      p.compactError = String(e?.message ?? e).slice(0, 200);
      log("pause-compact-failed", { bot: p.bot, threadId, error: e?.message ?? String(e) });
    }
    if (state.pauses[threadId] === p) persist();
  }

  /** Nothing happened in the thread since the pause (checked again after anything awaited). */
  function stillPaused(threadId, p) {
    const live = liveById.get(threadId);
    return Boolean(live) && !isBusy(live) && live.latestRunId === p.lastRunId && !live.pendingRuntimeRequest?.id;
  }

  async function resume(threadId, p) {
    if (!mayDispatch() || !stillPaused(threadId, p)) return HELD_BACK;
    p.resumeAttempts = (p.resumeAttempts ?? 0) + 1;
    p.resumeCommandId ??= newCommandId();
    p.resumeMessageId ??= newMessageId();
    persist();
    try {
      const sent = await dispatchMessage(p, threadId, {
        text: RESUME_MESSAGE,
        commandId: p.resumeCommandId,
        messageId: p.resumeMessageId,
        mode: { type: "start_immediately" },
      });
      if (!sent) return HELD_BACK;
      if (state.pauses[threadId] === p) delete state.pauses[threadId];
      persist();
      log("pause-resumed", { bot: p.bot, threadId, resetAt: p.resetAt });
    } catch (e) {
      log("pause-resume-failed", { bot: p.bot, threadId, attempts: p.resumeAttempts, error: e?.message ?? String(e) });
      if (p.resumeAttempts >= MAX_PAUSE_DISPATCHES) drop(threadId, p, "resume-failed");
      else scheduleAt(threadId, nowMs() + RETRY_MS);
    }
  }

  function wakeItem(threadId, p, live) {
    const derived = { status: PAUSED_STATUS, key: p.wakeKey, at: p.endedAt ?? isoNow() };
    return {
      bot: p.bot,
      threadId,
      key: p.wakeKey,
      runId: p.endedRunId,
      ...(p.covers ? { covers: p.covers } : {}),
      payload: {
        ...buildNotifyPayload({ bot: p.bot, shellThread: live, derived, nowIso: isoNow() }),
        resetAt: p.resetAt ?? null,
        resumeAt: p.resumeAt ?? null,
        pauseAt: p.pauseAt,
        percentLeft: p.percentLeft,
        compacted: p.compacted ?? "unknown",
      },
    };
  }

  /**
   * One pass. @returns {{ hold: Set<string>, items: object[] }} `hold`: threads whose usual wakes wait for
   * the pause wake (the turn ended and the pause took it over); `items`: pause wakes to deliver.
   */
  function plan(tracked, config, takeovers, isHeldByUser) {
    const hold = new Set();
    const items = [];
    if (!on) return { hold, items };
    const trackedIds = new Set(tracked.map((t) => t.threadId));
    for (const [threadId, p] of Object.entries(state.pauses)) {
      if (!trackedIds.has(threadId)) drop(threadId, p, "untracked");
    }
    for (const threadId of Object.keys(state.pauseAsked)) if (!trackedIds.has(threadId)) delete state.pauseAsked[threadId];
    for (const t of tracked) {
      const { threadId } = t;
      const live = liveById.get(threadId);
      if (!live) continue;
      const p = state.pauses[threadId];
      const gone = live.deletedAt ? "deleted" : live.archivedAt ? "archived" : isShellThreadSettled(live) ? "settled" : null;
      if (!p) {
        const threshold = resolvePauseAt(t, config);
        if (threshold === null || gone || busy.has(threadId)) continue;
        if (!isBusy(live) || live.pendingRuntimeRequest?.id || isHeldByUser(threadId)) continue;
        if (state.pauseAsked[threadId] === live.latestRunId) continue;
        const due = (lastCheck.get(threadId) ?? -Infinity) + PAUSE_CHECK_MS;
        if (nowMs() >= due) checkUsage(t, live, threshold);
        continue;
      }
      // The user has the thread: do nothing more.
      if (HELD_STATES.has(takeovers[threadId]?.state)) {
        drop(threadId, p, "takeover");
        continue;
      }
      if (gone) {
        drop(threadId, p, gone);
        continue;
      }
      if (busy.has(threadId)) {
        if (p.phase !== "asked") hold.add(threadId);
        continue;
      }
      if (p.phase === "asked") {
        const ended = !isBusy(live) && !live.pendingRuntimeRequest?.id && !isHeldForDelegatedTask(live);
        if (!ended) {
          // Not sent yet (a failed attempt, or a restart before it went out): again, with the same ids.
          // Never while a question or approval waits: the message would answer it.
          if (!p.asked && !live.pendingRuntimeRequest?.id && ready(threadId) && !(Date.parse(p.retryAt ?? "") > nowMs())) inFlight(threadId, () => ask(threadId, p));
          continue;
        }
        if (live.status !== "completed") {
          drop(threadId, p, `ended-${live.status}`);
          continue;
        }
        p.phase = "compacting";
        p.endedRunId = live.latestRunId;
        p.endedAt = live.latestRunCompletedAt ?? isoNow();
        persist();
        hold.add(threadId);
        inFlight(threadId, () => compact(threadId, p));
        continue;
      }
      if (p.phase === "compacting") {
        // A question or approval that comes up meanwhile is not held: it wakes the bot as usual.
        if (!live.pendingRuntimeRequest?.id) hold.add(threadId);
        if (!p.compactRequestedAt) {
          if (ready(threadId)) inFlight(threadId, () => compact(threadId, p));
          continue;
        }
        const timedOut = nowMs() - Date.parse(p.compactRequestedAt) >= COMPACT_WAIT_MS;
        const compactEnded = !isBusy(live) && live.latestRunId !== p.endedRunId;
        if (!p.compactError && !compactEnded && !timedOut) {
          scheduleAt(threadId, Date.parse(p.compactRequestedAt) + COMPACT_WAIT_MS);
          continue;
        }
        // The compaction itself hit the usage limit: that is a `limit` stop, woken as such (the planner
        // sends it once the hold is gone); T3's own recovery (armed by default, see `auto-resume`) resumes it.
        if (compactEnded && isLimitStopped(live)) {
          hold.delete(threadId);
          drop(threadId, p, "compaction-hit-limit");
          continue;
        }
        p.compacted = p.compactError ? false : compactEnded ? live.status === "completed" : "unknown";
        p.phase = "paused";
        p.wakeKey = `${PAUSED_STATUS}:${p.endedRunId}`;
        if (!p.compactError && !compactEnded && isBusy(live)) {
          // Still compacting at the cap: woken now, and the compaction's end is waited for before the resume.
          p.awaitRunId = live.latestRunId;
          p.lastRunId = null;
        } else {
          p.lastRunId = live.latestRunId;
          // The compaction's completed end: the pause wake stands for it. Anything else (a failure) wakes as usual.
          const now = deriveNotifyState(live, nowMs(), { ignoreDelegatedHold: true });
          if (now?.status === "completed" && now.key !== p.wakeKey) p.covers = now.key;
        }
        const reset = Date.parse(p.resetAt ?? "");
        p.resumeAt = Number.isFinite(reset) ? new Date(reset + RESUME_MARGIN_MS).toISOString() : null;
        persist();
        log("pause-ready", { bot: p.bot, threadId, compacted: p.compacted, resumeAt: p.resumeAt });
      }
      if (p.phase === "paused") {
        // Woken once its wake is recorded (whatever is recorded after it, e.g. a failed compaction's end).
        if (!p.woken && state.threads[threadId]?.key === p.wakeKey) {
          p.woken = true;
          persist();
        }
        if (!p.woken) {
          // A question or approval goes out first, as usual; the pause wake follows once it is answered.
          if (live.pendingRuntimeRequest?.id) continue;
          hold.add(threadId);
          items.push(wakeItem(threadId, p, live));
          continue;
        }
        if (p.awaitRunId) {
          // The compaction that outlasted the cap: wait for it, then go on from its end.
          // Still that run (a question or approval in it included: it wakes the bot as usual).
          if (live.latestRunId === p.awaitRunId && isBusy(live)) continue;
          if (live.latestRunId === p.awaitRunId && !isBusy(live)) {
            if (isLimitStopped(live)) {
              drop(threadId, p, "compaction-hit-limit");
              continue;
            }
            p.lastRunId = p.awaitRunId;
            delete p.awaitRunId;
            const end = deriveNotifyState(live, nowMs(), { ignoreDelegatedHold: true });
            const rec = state.threads[threadId];
            if (end?.status === "completed" && rec?.key === p.wakeKey && !rec.covers) {
              // Only while the pause wake is still the thread's record: it then stands for this end too.
              rec.covers = end.key;
              p.covers = end.key;
            } else if (end?.status === "completed") {
              // A question or approval in the compaction woke the bot after the pause wake: the compaction's end
              // is still the pause's (it wakes nobody), recorded below.
              p.covers = end.key;
            }
            p.compacted = live.status === "completed";
            persist();
          }
        }
        // The compaction's end stands for itself in the record while the thread is still at it: a question or
        // approval wake recorded over it (its delivery may land after the end) would otherwise let it wake the bot.
        const rec = state.threads[threadId];
        if (
          p.covers &&
          !p.awaitRunId &&
          rec?.key !== p.covers &&
          rec?.covers !== p.covers &&
          (rec?.status === QUESTION_STATUS || rec?.status === APPROVAL_STATUS) &&
          deriveNotifyState(live, nowMs(), { ignoreDelegatedHold: true })?.key === p.covers
        ) {
          state.threads[threadId] = { bot: p.bot, key: p.covers, status: "completed", at: isoNow(), outcome: "pause-pending" };
          persist();
        }
        const movedOn = isBusy(live) || live.latestRunId !== p.lastRunId || Boolean(live.pendingRuntimeRequest?.id);
        if (movedOn) {
          drop(threadId, p, "moved-on");
          continue;
        }
        const resumeAt = Date.parse(p.resumeAt ?? "");
        if (Number.isFinite(resumeAt)) {
          if (nowMs() >= resumeAt) {
            if (ready(threadId)) inFlight(threadId, () => resume(threadId, p));
          }
          else scheduleAt(threadId, resumeAt);
        } else if (nowMs() >= (lastCheck.get(threadId) ?? -Infinity) + PAUSE_CHECK_MS) {
          // No reset time known: resume once the usage shows the account above the threshold again.
          lastCheck.set(threadId, nowMs());
          inFlight(threadId, async () => {
            // resume() checks the thread again: a follow-up may have come and gone during the read.
            if (usageRecovered(await deps.usageFor(threadId), p.pauseAt)) return resume(threadId, p);
          });
        }
      }
    }
    return { hold, items };
  }

  /**
   * A run's end found behind a newer run (planHiddenEnds) that the pause stands for: a completion of the
   * paused run or a later one, while the pause is under way and its wake not yet recorded.
   */
  function coversHiddenEnd(threadId, runId, status) {
    const p = state.pauses[threadId];
    if (!p || status !== "completed" || ordinalOf(runId) < ordinalOf(p.runId)) return false;
    return p.phase !== "paused" || state.threads[threadId]?.key !== p.wakeKey;
  }

  return { plan, coversHiddenEnd, get on() { return on; } };
}
