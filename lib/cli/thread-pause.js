import { readNotifyConfig } from "../state/notify-config.js";
import { readSettings } from "../state/settings.js";
import { setPauseThresholds } from "../state/thread-store.js";
import { parsePauseAt, resolvePauseThresholds } from "../usage/pause/policy.js";

/**
 * A live thread's own low-usage pause thresholds, changed without relaunching it: `send --pause-at <n|off>
 * --pause-at-weekly <n|off> | --no-pause` and `pause-at --percent <n> | --off --weekly <n|off> [--reset] | --no-pause`.
 * The same values and checks as `launch` (lib/usage/pause/policy.js parsePauseAt: 1-99, above 50 only as `<n>left`, `off`), kept in the
 * thread's record (lib/state/thread-store.js setPauseThresholds), where the watcher reads them on its next pass: a
 * running thread is judged by them on its next usage look, and a paused one on its next look before the reset.
 */

/** Both windows' thresholds off: `--no-pause` (launch, next, fork, send, pause-at). */
export const NO_PAUSE = Object.freeze({ pauseAt: null, pauseAtWeekly: null });

/** The threshold flags given, as `--pause-at` / `--pause-at-weekly`. */
const givenThresholds = (values) => ["pause-at", "pause-at-weekly"].filter((name) => values[name] !== undefined).map((name) => `--${name}`);

/** `--no-pause` turns both thresholds off, so it takes no threshold of its own. */
function assertNoPauseAlone(given, flags) {
  if (given.length) throw new Error(`--no-pause turns off both pause thresholds: leave out ${given.join(" and ")}`);
  if (flags["keep-pause"]) throw new Error("--no-pause and --keep-pause contradict each other: give one");
}

/**
 * Whether a new thread (`launch`, `next`) runs with no low-usage pause on either window: "flag" for `--no-pause`,
 * "force" for a `--force` launch with no `--pause-at` / `--pause-at-weekly` of its own and no `--keep-pause` (a forced
 * launch, under its floor, would only be paused straight away; a held launch's replay is forced too, and keeps them
 * with `--keep-pause`), else null. Throws when `--no-pause` comes with a threshold or `--keep-pause`.
 */
export function launchNoPause(values, flags) {
  const given = givenThresholds(values);
  if (flags["no-pause"]) {
    assertNoPauseAlone(given, flags);
    return "flag";
  }
  return flags.force && !given.length && !flags["keep-pause"] ? "force" : null;
}

/**
 * `send`'s `--pause-at` / `--pause-at-weekly` / `--no-pause`: `{ pauseAt?, pauseAtWeekly? }`, or null when none is
 * given. Throws on a bad value, as `launch` does.
 */
export function parseThreadPauseFlags(values, flags = {}) {
  if (flags["no-pause"]) {
    assertNoPauseAlone(givenThresholds(values), {});
    return { ...NO_PAUSE };
  }
  const change = {};
  if (values["pause-at"] !== undefined) change.pauseAt = parsePauseAt(values["pause-at"]);
  if (values["pause-at-weekly"] !== undefined) change.pauseAtWeekly = parsePauseAt(values["pause-at-weekly"], "--pause-at-weekly");
  return Object.keys(change).length ? change : null;
}

/** The thread's thresholds in effect (`{ session, weekly, from }`), from its record, the bot's and the dispatcher's. */
export function effectivePause(record) {
  const safe = (read, fallback) => {
    try {
      return read();
    } catch {
      return fallback;
    }
  };
  return resolvePauseThresholds(record, safe(() => readNotifyConfig(), null), safe(() => readSettings(), {}));
}

/**
 * Store `change` (`{ pauseAt?, pauseAtWeekly?, reset? }`) on the thread. Returns what the output shows: the thread's
 * own thresholds (each only when it has one), `pauseThresholds` (in effect) and `changed`. Throws when the store
 * doesn't have the thread (the watcher pauses only the threads it has).
 */
export function setThreadPause(threadId, change, deps = {}) {
  const done = setPauseThresholds(threadId, change, deps);
  if (!done) throw new Error(`Thread "${threadId}" is not in the thread store, so the watcher doesn't pause it`);
  return { ...ownPause(done.record), pauseThresholds: effectivePause(done.record), pauseChanged: done.changed };
}

/** The record's own thresholds, each only when it has one. */
export function ownPause(record) {
  return {
    ...(Object.hasOwn(record ?? {}, "pauseAt") ? { pauseAt: record.pauseAt } : {}),
    ...(Object.hasOwn(record ?? {}, "pauseAtWeekly") ? { pauseAtWeekly: record.pauseAtWeekly } : {}),
  };
}
