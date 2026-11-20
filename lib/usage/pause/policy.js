import { readNotifyState } from "../../state/notify-state-store.js";
import { DEFAULT_PAUSE_AT, defaultPauseAt } from "../../state/settings.js";
import { filterWindowsForModel } from "../windows.js";

export { DEFAULT_PAUSE_AT, defaultPauseAt };

/**
 * The low-usage pause's settings and checks: thresholds, the usage that trips or ends a pause,
 * the messages it sends, and what `read` and `auto-resume` show of it. The watcher's side is
 * lib/usage/pause/controller.js.
 */

/** Look at a running thread's usage at most this often (the usage reader caches 30 s anyway). */
export const PAUSE_CHECK_MS = 30_000;
/** Wake the bot after this long even if the compaction hasn't ended. */
export const COMPACT_WAIT_MS = 5 * 60_000;
/** Resume this long after the reset time, so the provider's own window has turned over. */
export const RESUME_MARGIN_MS = 60_000;
/** Dispatch attempts (same command id each time, so T3 applies it once) before giving up. */
export const MAX_PAUSE_DISPATCHES = 3;

export const PAUSE_MESSAGE =
  "Usage on this account is running low. Please finish the step you are on, commit your work or note what is left, then stop. Don't start anything new: this thread will be resumed after the usage limit resets.";
export const RESUME_MESSAGE = "Continue where you left off. (The usage limit has reset.)";

/**
 * The highest `--pause-at` taken as a plain number. The threshold is the percent of usage LEFT, so a higher one
 * pauses while most of the usage is still there: almost always someone thinking in percent used (`90` for "at 90%
 * used" pauses at once, with 53% left). A higher one is taken only with `left` after it (`70left`).
 */
export const PAUSE_AT_PLAIN_MAX = 50;

/**
 * `--pause-at` / `notify pause-at` value: the percent of usage left (a whole number 1–99, `%` allowed) below which the
 * thread is paused, or `off` (also 0 or `none`) → null. Above PAUSE_AT_PLAIN_MAX only as `<n>left` (`<n>% left`);
 * a plain one is refused (`pause-at-ambiguous`). `flag`: the option it came from, for the messages.
 * @returns {number | null}
 */
export function parsePauseAt(raw, flag = "--pause-at") {
  const s = String(raw ?? "").trim().toLowerCase();
  const m = /^(\d+)\s*%?(\s*left)?$/.exec(s);
  if (s === "off" || s === "none" || (m && Number(m[1]) === 0 && !m[2])) return null;
  const n = m ? Number(m[1]) : NaN;
  if (!m || n < 1 || n > 99) throw new Error(`Invalid ${flag} "${raw}" (expected the percent of usage left to pause at, 1-99, or off)`);
  if (n > PAUSE_AT_PLAIN_MAX && !m[2]) {
    const e = new Error(
      `${flag} ${n} is the percent of usage LEFT: it would pause as soon as less than ${n}% is left. To pause at ${n}% used, pass ${100 - n}; to mean ${n}% left, pass ${n}left.`,
    );
    e.code = "pause-at-ambiguous";
    e.hint = `${flag} ${100 - n} (pause when ${100 - n}% is left), or ${flag} ${n}left`;
    throw e;
  }
  return n;
}

/**
 * A pause under way for `read` and `auto-resume`, from the watcher's state file: its phase (`asked`,
 * `compacting`, `paused`), threshold, usage left when it was asked, reset and resume times. null if none.
 * `deps.backend`: the thread's backend, whose state file has it (left out: the default backend's).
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
 * (`pauseAt` in notify.json, null = off), else the dispatcher-wide default (`settings.json` `defaultPauseAt`,
 * defaulting to DEFAULT_PAUSE_AT = 10%).
 */
export function resolvePauseAt(tracked, config, settings) {
  if (tracked && Object.prototype.hasOwnProperty.call(tracked, "pauseAt")) return validPercent(tracked.pauseAt);
  const defaults = config?.pauseAt;
  if (defaults && typeof defaults === "object" && tracked?.bot) {
    const lower = String(tracked.bot).toLowerCase();
    const name = Object.keys(defaults).find((k) => k.toLowerCase() === lower);
    if (name !== undefined) return validPercent(defaults[name]);
  }
  return defaultPauseAt(settings);
}

function validPercent(v) {
  return Number.isInteger(v) && v >= 1 && v <= 99 ? v : null;
}

/**
 * The thread's instance is below `threshold` in the wake's usage block: judges only the windows that
 * apply to the thread's model (via `filterWindowsForModel`, matching `pick`), returning the lowest
 * percent left and when those low windows reset (the latest of them; null if any has no reset time).
 * Expired windows (past their reset) don't count. null when at or above the threshold, or unknown.
 */
export function lowUsage(usage, threshold, { instanceId, model, config } = {}) {
  const self = usage?.self;
  const entry = self?.provider ? usage[self.provider]?.[self.instanceId] : null;
  if (!entry || !Array.isArray(entry.windows) || !Number.isFinite(threshold)) return null;
  const relevant = filterWindowsForModel(entry.windows, { instanceId: instanceId ?? self?.instanceId, model, config });
  const low = relevant.filter((w) => !w.expired && Number.isFinite(w.percentLeft) && w.percentLeft < threshold);
  if (!low.length) return null;
  const resets = low.map((w) => Date.parse(w.resetsAt ?? ""));
  const resetAt = resets.every(Number.isFinite) ? new Date(Math.max(...resets)).toISOString() : null;
  return {
    percentLeft: Math.min(...low.map((w) => w.percentLeft)),
    resetAt,
    windows: low.map((w) => ({ id: w.id, label: w.label, kind: w.kind, percentLeft: w.percentLeft, resetsAt: w.resetsAt })),
  };
}

/** Usage for the thread's model windows is known and none of its current relevant windows is below the threshold. */
export function usageRecovered(usage, threshold, { instanceId, model, config } = {}) {
  const self = usage?.self;
  const entry = self?.provider ? usage[self.provider]?.[self.instanceId] : null;
  if (!entry || !Array.isArray(entry.windows)) return false;
  const relevant = filterWindowsForModel(entry.windows, { instanceId: instanceId ?? self?.instanceId, model, config });
  const hasKnown = relevant.some((w) => !w.expired && Number.isFinite(w.percentLeft));
  return hasKnown && lowUsage(usage, threshold, { instanceId, model, config }) === null;
}

