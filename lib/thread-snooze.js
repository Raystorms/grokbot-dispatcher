/**
 * T3's snooze as a thread shows it (a shell thread, or a projection's `thread`): the one rule the watcher, `threads`,
 * `read` and `sessions` read it by, and the fields they show it with. T3 keeps the state (`snoozedUntil`, set by
 * `thread.snooze`, lib/backend/t3/thread-manage.js); nothing here writes it.
 */

/**
 * T3's snooze always has a wake time (`snoozedUntil` is required, and T3 only checks that it is in the future), and
 * T3 has no "until I unsnooze it". A snooze until this time is that: the thread stays snoozed until it is unsnoozed,
 * or until T3 wakes it itself (a message sent into it, a settle, a pin).
 */
export const SNOOZE_INDEFINITE_UNTIL = "9999-12-31T23:59:59.000Z";

/** `snoozedUntil` from this time on is SNOOZE_INDEFINITE_UNTIL's year: a snooze with no wake time. */
const INDEFINITE_FROM_MS = Date.parse("9999-01-01T00:00:00.000Z");

/** T3's rule: snoozed while `snoozedUntil` is set and still ahead (a snooze whose time has passed has woken). */
export function isSnoozed(thread, nowMs = Date.now()) {
  if (thread?.snoozedUntil == null) return false;
  const until = Date.parse(thread.snoozedUntil);
  return Number.isFinite(until) && until > nowMs;
}

/**
 * The snooze T3 puts on a thread stopped by a usage limit itself (its `snoozeLimitedThreads` setting): until the
 * limit resets, marked on its `limitRecovery`. T3 tells it apart the same way (it takes that snooze off when the
 * recovery changes). Not a hold: the thread's `limit` wake still goes out. The mark outlives the watcher's own writes
 * of the recovery (arm, disarm, `auto-resume --off`, which leave `snooze` out): T3 keeps it for the same run and reset
 * time, and for another one takes this snooze off in the same update (its `thread.metadata.update`).
 */
export function isLimitSnooze(thread) {
  const r = thread?.limitRecovery;
  if (!r?.snooze || thread?.snoozedUntil == null) return false;
  const until = Date.parse(thread.snoozedUntil);
  return Number.isFinite(until) && until === Date.parse(r.resetAt ?? "");
}

/**
 * Snoozed by someone (the `snooze` command, or in T3's app), not by T3's usage-limit snooze: the watcher holds the
 * thread's wakes and arms no limit resume while this holds.
 */
export function isSnoozeHold(thread, nowMs = Date.now()) {
  return isSnoozed(thread, nowMs) && !isLimitSnooze(thread);
}

/**
 * The fields a listing shows for the thread: `snoozed: true` while it is snoozed, with `snoozedUntil` when the snooze
 * has a wake time (one set in T3's app, or T3's usage-limit snooze); nothing when it isn't snoozed.
 */
export function snoozeFields(thread, nowMs = Date.now()) {
  if (!isSnoozed(thread, nowMs)) return {};
  return Date.parse(thread.snoozedUntil) >= INDEFINITE_FROM_MS ? { snoozed: true } : { snoozed: true, snoozedUntil: thread.snoozedUntil };
}

/** The same fields, carried over from something that already has them (a backend's thread summary, a sessions row). */
export function carriedSnoozeFields(from) {
  return from?.snoozed ? { snoozed: true, ...(typeof from.snoozedUntil === "string" ? { snoozedUntil: from.snoozedUntil } : {}) } : {};
}
