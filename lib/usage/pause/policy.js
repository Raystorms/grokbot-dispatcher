import { readNotifyState } from "../../state/notify-state-store.js";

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

/** Usage for the instance is known and none of its current windows is below the threshold. */
export function usageRecovered(usage, threshold) {
  const self = usage?.self;
  const entry = self?.provider ? usage[self.provider]?.[self.instanceId] : null;
  return Boolean(entry) && Number.isFinite(entry.minPercentLeft) && lowUsage(usage, threshold) === null;
}

const BUSY = new Set(["preparing", "starting", "running", "waiting", "queued"]);
/** The thread has a run going (or about to). */
export const isBusy = (live) => live.activeRunId != null || BUSY.has(live.status);
