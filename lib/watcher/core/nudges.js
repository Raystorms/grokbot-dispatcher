/**
 * The messages the watcher sends into a thread by itself instead of waking its bot (the bot's `nudgeEarlyEnd`), each once:
 * - a turn that ended mid-step is told to carry on (NUDGE_MESSAGE);
 * - one that finished work which conflicts with what landed meanwhile (`result.landing`, lib/repo/landing-check.js) is
 *   told to resolve it, while it still has the context.
 * The bot is woken by the turn that follows, or at once when the message can't be sent.
 */
import { redactSecrets } from "../../redact.js";
import { resolveMessage } from "../../wake/landing.js";
import { NUDGE_MESSAGE } from "../../wake/policy.js";
import { isBusy } from "../../wake/run-status.js";
import { runOfKey } from "./runs.js";

/**
 * @param {object} ctx the core's shared context
 * @param {{ send: object, endedEarly: Function, handedBack: Function, recordUnlessHandedBack: Function }} delivery
 */
export function createNudges(ctx, { send, endedEarly, handedBack, recordUnlessHandedBack }) {
  const { state, log, liveById, isoNow, schedulePersist } = ctx;
  /** threadId -> { runId, at }: the turn nudged to carry on, until a wake for the thread is delivered */
  state.nudges ??= {};
  /** threadId -> { runId, at, resolvedBy? }: the turn told of its conflict, and the later one whose work had none any more */
  state.conflictsTold ??= {};

  const forget = (from, threadId) => {
    if (!from[threadId]) return;
    delete from[threadId];
    schedulePersist();
  };
  const mayNudge = (it) => send.canNudge() && ctx.wakePolicyFor(it.bot)?.nudgeEarlyEnd === true;

  /** `runId` is the run a nudge (`prior`) started, or the one right after it: by run order, else within a stall window. */
  function followsNudge(prior, runId) {
    const a = ctx.runOrdinal(prior.runId);
    const b = ctx.runOrdinal(runId);
    if (a > 0 && b > 0) return b > a && b - a <= 2;
    return ctx.nowMs() - Date.parse(prior.at ?? "") <= ctx.stallMs;
  }

  /** Whether this wake is a turn's own `completed` end, which awaits nothing. */
  const isOwnEnd = (it, payload) =>
    payload.status === "completed" && !payload.awaiting && !payload.unstarted && !(it.final || it.hidden || it.earlierEnd || it.unwoken || it.poolRelease || it.groupRelease || it.capRelease);

  /** Whether the thread is idle since that turn, so a message starts its next one. */
  function isLatest(it) {
    const live = liveById.get(it.threadId);
    return Boolean(live && live.latestRunId === runOfKey(it.key) && !isBusy(live));
  }

  /** A turn that ended mid-step (wake-blocks.js endedEarly): `{ payload, text? }`; a second one in a row wakes the bot (`nudged`). */
  function earlyEnd(it, payload) {
    const early = { ...payload, earlyEnd: true };
    if (!isLatest(it)) return { payload: early };
    const runId = runOfKey(it.key);
    let prior = state.nudges[it.threadId];
    // Only the turn the nudge started (or the one after a follow-up it cancelled) ends early "again": a nudge whose
    // turn's end reached the bot some other way (carried in another wake, folded) is forgotten by a later early end.
    if (prior && prior.runId !== runId && !followsNudge(prior, runId)) {
      forget(state.nudges, it.threadId);
      prior = undefined;
    }
    if (prior && prior.runId !== runId) return { payload: { ...early, nudged: { at: prior.at, runId: prior.runId } } };
    return { payload: early, ...(mayNudge(it) && !prior ? { text: NUDGE_MESSAGE, told: state.nudges } : {}) };
  }

  /** Finished work, checked against what landed: `{ payload, text? }`; once told, the bot hears how it went (`told`). */
  function landed(it, payload) {
    const { landing } = payload.result;
    const runId = runOfKey(it.key);
    let prior = state.conflictsTold[it.threadId];
    // Over with that turn, whose wake may be decided more than once (a send that failed): a later conflict is a new one.
    if (prior?.resolvedBy && prior.resolvedBy !== runId) {
      forget(state.conflictsTold, it.threadId);
      prior = undefined;
    }
    if (!landing.conflicts.length) {
      if (prior && !prior.resolvedBy) {
        prior.resolvedBy = runId;
        schedulePersist();
      }
      return { payload: prior ? { ...payload, result: { ...payload.result, landing: { ...landing, resolved: true } } } : payload };
    }
    if (prior && prior.runId !== runId) return { payload: { ...payload, result: { ...payload.result, landing: { ...landing, told: true } } } };
    return { payload, ...(mayNudge(it) && !prior && isLatest(it) ? { text: resolveMessage(landing), told: state.conflictsTold } : {}) };
  }

  /** The wake as it goes out, with `text` when the thread is to be sent that instead (`send` below). */
  function decide(it, payload) {
    if (!isOwnEnd(it, payload)) return { payload };
    if (endedEarly(it.threadId, it.key)) return earlyEnd(it, payload);
    return payload.result?.landing ? landed(it, payload) : { payload };
  }

  /**
   * Send the thread `text` (send.js): the wake is recorded `nudged` (not told: a nudge that starts nothing still gets the
   * unwoken stall) and its end folded into the thread's next wake (`nudged: true`). Resolves false when the message
   * couldn't be sent (the wake then goes out as usual).
   */
  function sendNudge(w, { payload: { earlyEnd: _early, ...payload }, text, told }) {
    const { item } = w;
    const runId = runOfKey(item.key);
    const failed = (e) => {
      // The id stays recorded: a send that timed out may still have landed, and must never read as the user typing.
      log("nudge-failed", { bot: item.bot, threadId: item.threadId, runId, error: redactSecrets(String(e?.message ?? e)) });
      return false;
    };
    let ids;
    try {
      ids = send.nudgeIds();
    } catch (e) {
      return Promise.resolve(failed(e));
    }
    return Promise.resolve()
      .then(() => {
        if (handedBack(w)) throw new Error("the user took the thread meanwhile");
        return send.nudge({ bot: item.bot, threadId: item.threadId, runId }, ids, text);
      })
      .then(() => {
        const at = isoNow();
        told[item.threadId] = { runId, at };
        log("wake-nudged", { bot: item.bot, threadId: item.threadId, runId, status: payload.status, ...(told === state.conflictsTold ? { conflict: true } : {}) });
        ctx.folds.add(item.threadId, { key: item.key, status: payload.status, at: payload.at, notice: { nudged: true } });
        ctx.woken.setRoundsFailed(item.threadId, item.key, 0);
        recordUnlessHandedBack(w, { ...w.base, at, outcome: "nudged", payload });
        return true;
      }, failed);
  }

  return {
    decide,
    send: sendNudge,
    /** The bot has heard from the thread again: a later early end is nudged afresh. */
    heard: (threadId) => forget(state.nudges, threadId),
    prune(gone) {
      for (const from of [state.nudges, state.conflictsTold]) for (const id of Object.keys(from)) if (gone(id)) forget(from, id);
    },
  };
}
