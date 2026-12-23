import { isShellThreadSettled } from "../../shell-thread.js";
import { isBusy } from "../../wake/run-status.js";
import { ARMED } from "../../usage/pause/policy.js";

/**
 * The Settled section (the thread store's Settled threads, lib/state/thread-store.js): a tracked thread that is done is moved out of the watcher's
 * active set, and back once it isn't. Done is one rule for every backend: the thread is settled
 * (isShellThreadSettled; a CLI backend's shell thread counts an archived session as settled, and its `stop`
 * archives it). The rest of the pass sees only the active threads, so a settled one gets no wake, stall check,
 * hold, re-send or poll, and every per-thread cache and state-file entry of it is dropped (pruneThreadCaches);
 * its last recorded wake goes with it, without the payload, and with the wakes kept as sent for it (`woken`), so it
 * isn't woken again for that state, or any turn it was told of, when it comes back (or when a final wake is owed for a
 * turn that ended across a restart, until that is decided). A thread is
 * A settled thread the backend shows unsettled comes back only when the bot reopened it (a `send` into it, `unsettle`
 * or `unarchive`: the store's `reopenedAt`, lib/state/thread-store.js markReopened); one the user reopened by typing
 * in it stays here, quiet. A thread is
 * moved only once nothing is left to do for it: not busy, no delivery in flight or
 * queued, no final wake owed, no run end still being looked up, no settle window, low-usage pause or job hold
 * under way. Nothing is dropped by age. Moving every done thread is also what the first pass after an upgrade does
 * with the threads settled before (idempotent: a thread already in the section stays there). A thread the bot keeps
 * open (keep-open.js) is unsettled at that point instead, and stays active.
 * @param {object} ctx the core's shared context
 */
export function createRetire(ctx) {
  const { deps, state, log, liveById, inFlight, queued, isoNow, persistNow } = ctx;
  /** { threads: threadId -> { bot, settledAt, record? } } (mutated; the lane keeps it in its own file) */
  const settled = deps.settled ?? { threads: {} };
  settled.threads ??= {};
  const persistSettled = deps.persistSettled ?? (() => {});

  // Result blocks recorded before they were left out of the state file (delivery.js record): never read again.
  let stripped = 0;
  for (const rec of Object.values(state.threads ?? {})) {
    if (rec?.payload && typeof rec.payload === "object" && Object.hasOwn(rec.payload, "result")) {
      delete rec.payload.result;
      stripped++;
    }
  }
  if (stripped) {
    log("state-results-stripped", { records: stripped });
    ctx.schedulePersist();
  }

  const isSettled = (threadId) => Object.hasOwn(settled.threads, threadId);
  /** Settled threads the user reopened (logged once each; they stay in the section). */
  const userReopened = new Set();
  /** The bot reopened the thread after it settled at `settledAt` (an unreadable settle time: any mark counts). */
  const reopenedSince = (t, settledAt) => {
    const r = Date.parse(t.reopenedAt ?? "");
    if (!Number.isFinite(r)) return false;
    const s = Date.parse(settledAt ?? "");
    return !Number.isFinite(s) || r >= s;
  };
  /** When the backend settled the thread (its own time when it gives one), else now. */
  const settleTimeOf = (live) => (typeof live?.settledAt === "string" && Number.isFinite(Date.parse(live.settledAt)) ? live.settledAt : isoNow());
  /** The section in memory is ahead of its file (a write that failed after threads came back): written on the next pass. */
  let unsaved = false;

  /** Nothing is left for the watcher to do for this thread before it can go. */
  function movable(threadId, live) {
    return (
      !isBusy(live) &&
      !inFlight.has(threadId) &&
      !queued.has(threadId) &&
      !ctx.finals.isWatched(threadId) &&
      !ctx.snapshot.hiddenEnds.get(threadId)?.length &&
      !state.settling?.[threadId] &&
      // An armed low-usage pause (nothing under way, nothing to resume) doesn't keep a finished thread here.
      (!state.pauses?.[threadId] || state.pauses[threadId].phase === ARMED) &&
      !state.jobHolds?.[threadId] &&
      // Held for its wake group, settled (groups.js keepsSettled): the group's wake still carries it.
      !ctx.groups.keepsSettled(threadId)
    );
  }

  /**
   * Move what is done into the section and what came back out of it; returns the active threads.
   *
   * Each move is kept only once its write landed, and in the order that never leaves a wake record in neither file:
   * one coming back is written to the state file before the section drops it, one going out to the section before the
   * state file drops it (pruneThreadCaches, for what isSettled names). A write that fails, or that this watcher may no
   * longer make (a successor owns the files), undoes that pass's moves, so the next pass tries again.
   * @param {{ bot: string, threadId: string }[]} tracked every tracked thread of this backend
   */
  function partition(tracked) {
    const active = [];
    /** threads going out: { t, entry } */
    const outs = [];
    /** threads coming back: { t, record (to restore, or null), why } */
    const backs = [];
    for (const t of tracked) {
      const { threadId } = t;
      const live = liveById.get(threadId);
      // Settled in the store behind the watcher's back (`settle` of a thread its backend had deleted or archived moves
      // it there at once, since the backend will never show it settled): it joins the section here, so a running
      // watcher stops tracking it as it would after a restart. A thread the backend still shows live and not archived
      // is left to that rule below.
      const out = !live || live.deletedAt || (live.archivedAt != null && !isShellThreadSettled(live));
      if (t.settled === true && !isSettled(threadId) && out && !inFlight.has(threadId) && !queued.has(threadId)) {
        const rec = state.threads[threadId];
        const { payload: _payload, ...record } = rec && typeof rec === "object" ? rec : {};
        const woken = ctx.woken.entriesOf(threadId);
        if (rec && woken) record.woken = woken;
        outs.push({ t, entry: { bot: t.bot, settledAt: t.settledAt ?? isoNow(), ...(rec ? { record } : {}) } });
        continue;
      }
      if (isSettled(threadId)) {
        // Unknown to the backend for now (a snapshot without it), deleted there, or archived there and not settled
        // (settling is refused for it, so it never shows settled): left where it is (nothing is dropped from the
        // store). One unarchived in the app shows live again, and comes back below.
        if (out) continue;
        // Settled, unless a turn of it ended (or still runs) across a restart: then its final wake is owed, which only
        // an active thread gets, and it comes back until that is decided.
        const finalOwed = ctx.finals.isWatched(threadId);
        if (isShellThreadSettled(live) && !finalOwed) continue;
        // Unsettled by the user typing in it, not by the bot (a send, unsettle or unarchive marks it reopened in the
        // store first, markReopened, after it settled): it stays settled and quiet, so the bot gets no wake of any kind
        // for it, not even a final wake for a turn the user ran while no watcher did.
        if (t.settled === true && !reopenedSince(t, settled.threads[threadId].settledAt)) {
          if (!userReopened.has(threadId)) {
            userReopened.add(threadId);
            log("settled-reopened-by-user", { bot: t.bot, threadId });
          }
          continue;
        }
        userReopened.delete(threadId);
        const { record } = settled.threads[threadId];
        // Back only for its final wake: the settle it was left settled for (keep-open.js) stands once that is decided.
        if (isShellThreadSettled(live)) ctx.keepOpen.leaveSettled(threadId, live);
        backs.push({ t, record: record && !state.threads[threadId] ? record : null, why: isShellThreadSettled(live) ? "thread-final-owed" : "thread-unsettled" });
        continue;
      }
      if (live && !live.deletedAt && isShellThreadSettled(live) && movable(threadId, live)) {
        // Kept open by the bot (keep-open.js): unsettled instead, now that its settle's final wake is decided.
        if (ctx.keepOpen.hold(t, live)) {
          active.push(t);
          continue;
        }
        const rec = state.threads[threadId];
        const { payload: _payload, ...record } = rec && typeof rec === "object" ? rec : {};
        const woken = ctx.woken.entriesOf(threadId);
        if (rec && woken) record.woken = woken;
        outs.push({ t, entry: { bot: t.bot, settledAt: settleTimeOf(live), ...(rec ? { record } : {}) } });
        continue;
      }
      active.push(t);
    }
    // Another watcher owns the files now: nothing moves (this one is on its way out).
    const owns = !deps.ownsState || deps.ownsState();
    if (!outs.length && !backs.length) {
      if (unsaved && owns) unsaved = persistSettled() === false;
      return active;
    }
    if (!owns) {
      for (const { t } of outs) active.push(t);
      return active;
    }

    // Back: each record into the state file (its `woken` in their own place), written now; only then out of the section.
    const restoring = backs.filter((b) => b.record);
    for (const b of restoring) {
      const { woken, ...record } = b.record;
      state.threads[b.t.threadId] = record;
      ctx.woken.adopt(b.t.threadId, woken);
    }
    const backOk = !restoring.length || persistNow() !== false;
    if (!backOk) {
      for (const b of restoring) {
        delete state.threads[b.t.threadId];
        ctx.woken.unadopt(b.t.threadId, b.record.woken);
      }
    }
    if (backOk) {
      for (const { t, why } of backs) {
        delete settled.threads[t.threadId];
        log(why, { bot: t.bot, threadId: t.threadId });
        active.push(t);
      }
    }
    // Out: into the section, written now; the state file drops them after (pruneThreadCaches).
    for (const { t, entry } of outs) settled.threads[t.threadId] = entry;
    const changed = outs.length || (backOk && backs.length) || unsaved;
    if (changed && persistSettled() === false) {
      // Not written: what went out stays active (its record still in the state file); a thread that came back keeps
      // its record in both files until a write lands. Every next pass writes the section again (`unsaved`), so a write
      // that landed only in part (a thread in both store files) is brought back in line with what is kept here.
      unsaved = true;
      for (const { t } of outs) {
        delete settled.threads[t.threadId];
        active.push(t);
      }
      return active;
    }
    unsaved = false;
    if (outs.length) log("threads-settled", { moved: outs.length, settled: Object.keys(settled.threads).length });
    return active;
  }

  /** A bot claimed the thread (claims.js): one in the section is `bot`'s now, with `record` (or none) as its last wake. @returns {boolean} whether it is there */
  function claimed(threadId, bot, record) {
    if (!isSettled(threadId)) return false;
    settled.threads[threadId] = { bot, settledAt: settled.threads[threadId].settledAt, ...(record ? { record } : {}) };
    userReopened.delete(threadId);
    unsaved = true;
    return true;
  }

  /** How many threads the section holds. */
  const count = () => Object.keys(settled.threads).length;

  return { partition, isSettled, claimed, count };
}
