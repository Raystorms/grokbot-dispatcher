import { readNotifyState } from "../../state/notify-state-store.js";
import { DEFAULT_PAUSE_AT, DEFAULT_PAUSE_AT_WEEKLY, defaultPauseAt, defaultPauseAtWeekly } from "../../state/settings.js";
import { filterWindowsForModel, windowScope } from "../windows.js";

export { DEFAULT_PAUSE_AT, DEFAULT_PAUSE_AT_WEEKLY, defaultPauseAt, defaultPauseAtWeekly };

/**
 * The low-usage pause's settings and checks: thresholds (one for the 5-hour window, one for the weekly one), the
 * usage that trips or ends a pause,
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
/** The resume before the reset: the usage is back at or above the thread's thresholds (one changed, say). */
export const RESUME_EARLY_MESSAGE = "Continue where you left off. (Usage is back above the pause threshold.)";
/**
 * The resume once no threshold that held the pause is on any more (`pause-at --no-pause`, `notify pause-at --off`, a
 * setting): usage may still be low. Not "for this thread": the bot's or the dispatcher's may have changed.
 */
export const RESUME_OFF_MESSAGE = "Continue where you left off. (The usage pause was turned off.)";
/**
 * With no reset time known, a window that held a pause and is no longer in any usage read (a provider that lists a
 * window only while it is in use, a renamed limit) is taken as gone after this long of reads that show the rest
 * recovered: else nothing would ever resume the thread.
 */
export const BLOCKER_GONE_MS = 60 * 60_000;

/**
 * The highest `--pause-at` taken as a plain number. The threshold is the percent of usage LEFT, so a higher one
 * pauses while most of the usage is still there: almost always someone thinking in percent used (`90` for "at 90%
 * used" pauses at once, with 53% left). A higher one is taken only with `left` after it (`70left`).
 */
export const PAUSE_AT_PLAIN_MAX = 50;

/**
 * `--pause-at` / `--pause-at-weekly` / `notify pause-at` value: the percent of usage left (a whole number 1–99, `%` allowed) below which the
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
 * A pause under way for `read` and `auto-resume`, from the watcher's state file: its phase (`armed`, `asked`,
 * `compacting`, `paused`), the threshold that tripped and its window (`pauseWindow`: `5-hour` | `weekly`; null for a
 * pause kept from before the split), both thresholds it is judged by (`thresholds`, when it kept them), usage left when
 * it was asked, reset and resume times. null if none.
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
    pauseWindow: PAUSE_WINDOW_NAMES[p.pauseWindow] ?? null,
    ...(p.thresholds ? { thresholds: { session: p.thresholds.session ?? null, weekly: p.thresholds.weekly ?? null } } : {}),
    percentLeft: p.percentLeft ?? null,
    askedAt: p.askedAt ?? null,
    ...(p.phase === ARMED ? { armedAt: p.armedAt ?? null } : {}),
    resetAt: p.resetAt ?? null,
    ...(p.phase === "paused" ? { resumeAt: p.resumeAt ?? null, compacted: p.compacted ?? "unknown" } : {}),
  };
}

/**
 * A pause's phase while usage is under a threshold but there is no running turn to ask (see arm in actions.js): the next
 * run that starts is asked. The others are `asked`, `compacting` and `paused`.
 */
export const ARMED = "armed";

/** A window's scope as `--pause-at` options and wake text name it. */
export const PAUSE_WINDOW_NAMES = { session: "5-hour", weekly: "weekly" };

/**
 * The thread's two thresholds, each resolved on its own: `session` (the 5-hour window, and any window that is neither
 * 5-hour nor weekly) and `weekly`. Each is the thread's own (`pauseAt` / `pauseAtWeekly` in its launch record, null =
 * off), else the bot's default (`pauseAt` / `pauseAtWeekly` in notify.json, null = off), else the dispatcher-wide one
 * (`settings.json` `defaultPauseAt` / `defaultPauseAtWeekly`, defaulting to DEFAULT_PAUSE_AT = 10% and
 * DEFAULT_PAUSE_AT_WEEKLY = 2%). A thread or bot that has only the single `pauseAt` (set before the split) keeps it as
 * its 5-hour threshold and gets the weekly one from the next level down. `from` says where each came from
 * (`thread`, `bot`, `settings`, `default`).
 * @returns {{ session: number | null, weekly: number | null, from: { session: string, weekly: string } }}
 */
export function resolvePauseThresholds(tracked, config, settings) {
  const session = resolveOne(tracked, "pauseAt", config?.pauseAt, () => defaultPauseAt(settings, { withSource: true }));
  const weekly = resolveOne(tracked, "pauseAtWeekly", config?.pauseAtWeekly, () => defaultPauseAtWeekly(settings, { withSource: true }));
  return { session: session.value, weekly: weekly.value, from: { session: session.from, weekly: weekly.from } };
}

/** Any threshold is on. */
export function pauseOn(thresholds) {
  return thresholds?.session != null || thresholds?.weekly != null;
}

function resolveOne(tracked, field, botDefaults, dispatcherDefault) {
  if (tracked && Object.prototype.hasOwnProperty.call(tracked, field)) return { value: validPercent(tracked[field]), from: "thread" };
  if (botDefaults && typeof botDefaults === "object" && tracked?.bot) {
    const lower = String(tracked.bot).toLowerCase();
    const name = Object.keys(botDefaults).find((k) => k.toLowerCase() === lower);
    if (name !== undefined) return { value: validPercent(botDefaults[name]), from: "bot" };
  }
  return dispatcherDefault();
}

function validPercent(v) {
  return Number.isInteger(v) && v >= 1 && v <= 99 ? v : null;
}

/** `{ session, weekly }`; a single number applies to every window (as one threshold did before the split). */
function thresholdsOf(t) {
  if (typeof t === "number") return { session: t, weekly: t };
  return { session: Number.isFinite(t?.session) ? t.session : null, weekly: Number.isFinite(t?.weekly) ? t.weekly : null };
}

/**
 * The thread's instance is below its threshold on some window in the wake's usage block: judges only the windows that
 * apply to the thread's model (via `filterWindowsForModel`, matching `pick`), each against its own threshold
 * (`thresholds.weekly` for the weekly window, `thresholds.session` for the 5-hour one and any other; a null one is off;
 * a plain number applies to every window). Returns the lowest percent left, when those low windows reset (the latest of
 * them; null if any has no reset time), and the low windows, each with its `scope` (`session` | `weekly`) and the
 * `pauseAt` it went under, the one that decides the reset first (`windows[0]`: the latest reset, a window without one
 * counting as latest; then the lowest left). Expired windows (past their reset) don't count. null when no window is
 * under its threshold, or usage is unknown.
 */
export function lowUsage(usage, thresholds, { instanceId, model, config } = {}) {
  const self = usage?.self;
  const entry = self?.provider ? usage[self.provider]?.[self.instanceId] : null;
  const th = thresholdsOf(thresholds);
  if (!entry || !Array.isArray(entry.windows) || (th.session === null && th.weekly === null)) return null;
  const inst = instanceId ?? self?.instanceId;
  // The usage block's provider key: a second account of a provider maps its windows as its first does.
  const provider = self.provider;
  const relevant = filterWindowsForModel(entry.windows, { instanceId: inst, model, config, provider });
  const low = [];
  for (const w of relevant) {
    if (w.expired || !Number.isFinite(w.percentLeft)) continue;
    const scope = windowScope(w, { instanceId: inst, model, config, provider });
    const pauseAt = th[scope];
    if (pauseAt !== null && w.percentLeft < pauseAt) low.push({ w, scope, pauseAt, reset: Date.parse(w.resetsAt ?? "") });
  }
  if (!low.length) return null;
  const resets = low.map((l) => l.reset);
  const resetAt = resets.every(Number.isFinite) ? new Date(Math.max(...resets)).toISOString() : null;
  const resetRank = (l) => (Number.isFinite(l.reset) ? l.reset : Infinity);
  low.sort((a, b) => resetRank(b) - resetRank(a) || a.w.percentLeft - b.w.percentLeft);
  // Compared unrounded above; reported to one decimal (100 - 91.6 is 8.400000000000006), as the launch floor reports it.
  const round1 = (n) => Math.round(n * 10) / 10;
  return {
    percentLeft: round1(Math.min(...low.map((l) => l.w.percentLeft))),
    resetAt,
    windows: low.map(({ w, scope, pauseAt }) => ({ id: w.id, label: w.label, kind: w.kind, scope, pauseAt, percentLeft: round1(w.percentLeft), resetsAt: w.resetsAt })),
  };
}

/** Usage for the thread's model windows is known and none of its current relevant windows is below its threshold. */
export function usageRecovered(usage, thresholds, { instanceId, model, config } = {}) {
  const self = usage?.self;
  const entry = self?.provider ? usage[self.provider]?.[self.instanceId] : null;
  if (!entry || !Array.isArray(entry.windows)) return false;
  const relevant = filterWindowsForModel(entry.windows, { instanceId: instanceId ?? self?.instanceId, model, config, provider: self.provider });
  const hasKnown = relevant.some((w) => !w.expired && Number.isFinite(w.percentLeft));
  return hasKnown && lowUsage(usage, thresholds, { instanceId, model, config }) === null;
}

/**
 * The windows that hold a pause: those that tripped it (`p.windows`, with the ones that went low since) whose threshold
 * is still on. One whose threshold was turned off since (`pause-at --weekly off` on a weekly pause) holds it no more.
 */
function blockerIds(p, thresholds, { instanceId, model, config, provider = null } = {}) {
  const th = thresholdsOf(thresholds);
  const opts = { instanceId: p?.instanceId ?? instanceId, model: p?.model ?? model, config, provider: p?.provider ?? provider };
  return (Array.isArray(p?.windows) ? p.windows : [])
    .filter((w) => w?.id && th[w.scope ?? windowScope(w, opts)] !== null)
    .map((w) => w.id);
}

/**
 * A window that tripped the pause has a lower threshold now than the one it tripped (or none): `pause-at`, `send
 * --pause-at`, the bot's or the dispatcher's changed since, or a pause kept from before the split, whose single
 * threshold was applied to every window. Before a known reset only that brings the resume forward: usage left that
 * climbs back over an unchanged threshold by itself (a rolling window, a provider that re-estimates) would only trip
 * the pause again on the next run.
 */
export function thresholdLowered(p, thresholds, { instanceId, model, config, provider = null } = {}) {
  const th = thresholdsOf(thresholds);
  const opts = { instanceId: p?.instanceId ?? instanceId, model: p?.model ?? model, config, provider: p?.provider ?? provider };
  return (Array.isArray(p?.windows) ? p.windows : []).some((w) => {
    const was = Number.isFinite(w?.pauseAt) ? w.pauseAt : p.pauseAt;
    const now = th[w?.scope ?? windowScope(w, opts)];
    return Number.isFinite(was) && (now === null || now < was);
  });
}

/**
 * Every window that holds the pause (blockerIds) is in this usage read, with a number or past its reset. A read without
 * one (a provider that showed only the 5-hour window after a weekly pause) says nothing about it: neither an early
 * resume nor an earlier resume time is taken from it.
 */
export function blockersKnown(usage, p, thresholds, { instanceId, model, config } = {}) {
  const self = usage?.self;
  const entry = self?.provider ? usage[self.provider]?.[self.instanceId] : null;
  const ids = blockerIds(p, thresholds, { instanceId: instanceId ?? self?.instanceId, model, config, provider: self?.provider });
  if (!ids.length) return true;
  if (!entry || !Array.isArray(entry.windows)) return false;
  const relevant = filterWindowsForModel(entry.windows, { instanceId: instanceId ?? self.instanceId, model, config, provider: self.provider });
  return ids.every((id) => relevant.some((w) => w.id === id && (w.expired || Number.isFinite(w.percentLeft))));
}

/**
 * No threshold that held the pause is on any more: every window that tripped it had its threshold turned off since, or
 * every threshold is off. The resume then says the pause was turned off, not that usage recovered.
 */
export function pauseReleased(p, thresholds, { instanceId, model, config } = {}) {
  const th = thresholdsOf(thresholds);
  return (th.session === null && th.weekly === null) || !blockerIds(p, th, { instanceId, model, config }).length;
}

/**
 * A pause can end before its reset. With no threshold on any more: at once. Else the usage is readable and no window is
 * under its threshold, and every window that holds it (blockerIds: those that tripped it, threshold still on) is in the
 * read and current (or past its reset); with none holding it any more (each one's threshold turned off), readable usage
 * with no window under its threshold is enough. A read that shows only some of the windows (a 5-hour one, after a
 * weekly pause) is no evidence the rest recovered, and a read that failed is evidence of nothing.
 */
export function pauseRecovered(usage, p, thresholds, { instanceId, model, config } = {}) {
  const th = thresholdsOf(thresholds);
  if (th.session === null && th.weekly === null) return true;
  const opts = { instanceId, model, config };
  if (!usageRecovered(usage, th, opts)) return false;
  return pauseReleased(p, th, { ...opts, instanceId: instanceId ?? usage?.self?.instanceId }) || blockersKnown(usage, p, th, opts);
}
