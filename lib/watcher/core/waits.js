import { awaitedWork } from "../../wake/derive.js";
import { isLimitStopped } from "../../wake/run-status.js";

/**
 * Deliberate waits: a thread that is quiet on purpose until a known time, so a stall (pending-work, unwoken or
 * worktree) is not due before then. The stall window counts from that time instead: a thread still quiet a stall
 * window after it was expected to resume is a real hang, and wakes as one.
 *
 * What says when a thread expects to resume (the latest of them counts):
 * - its pending work (the backend's `events.pendingWork`) describes a timed wait: `sleep 1800`, `Start-Sleep -Seconds
 *   600`, `timeout /t 60`, "wait 20 minutes", "sleep until 19:10", an ISO time or a Unix time it waits for
 *   (workWaitUntilMs). A duration counts from the turn's end (or when the hold was first seen): the command started
 *   in the turn, so that end is never earlier than the command's own;
 * - a low-usage pause (lib/watcher/core/pause/controller.js, `--pause-at`) with a `resumeAt`;
 * - the latest run stopped on the account's usage limit, with its reset time;
 * - its account at 0% left in some usage window with a reset ahead (noted by the delivery's last check before a stall
 *   goes out, createWaits().noteAccountReset): the thread can't do anything before that reset.
 *
 * A wait read off a description counts for at most WAIT_MAX_MS past the turn's end: a description that names a time
 * days away doesn't silence a stall for that long. A pause's resume, a limit's reset and an account's reset are the
 * backend's own times and count as they are (a weekly window may reset days later).
 */

/** A wait read off a description counts for at most this long past the turn's end. */
export const WAIT_MAX_MS = 24 * 60 * 60_000;

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
/** A word for a unit (`20m`, `20 min`, `2 hours`) as its one-letter form. */
const unitOf = (word) => {
  const w = String(word ?? "").toLowerCase();
  if (!w || /^s/.test(w)) return "s";
  if (/^m/.test(w)) return "m";
  if (/^h/.test(w)) return "h";
  if (/^d/.test(w)) return "d";
  return "s";
};

/** A unit after a number: `30m`, `30 min`, `2 hours`, `90 seconds` (seconds when there is none). */
const UNIT = "(?:\\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[smhd])\\b)?";
/** `sleep 600`, `sleep 30m`, `sleep 2 hours`, `Start-Sleep -Seconds 600`, `Start-Sleep -s 600`, `timeout /t 600`. */
const SLEEP_RE = new RegExp(`\\b(?:sleep|start-sleep(?:\\s+-(?:s|seconds))?|timeout\\s+\\/t)\\s+(\\d{1,7}(?:\\.\\d+)?)${UNIT}`, "gi");
/** `Start-Sleep -Minutes 5` (PowerShell 7). */
const PS_MINUTES_RE = /\bstart-sleep\s+-(?:m|minutes)\s+(\d{1,5}(?:\.\d+)?)/gi;
/** "wait 20 minutes", "waiting for 2 hours", "sleep for 90 seconds", "pause 10 min". */
const PROSE_RE = /\b(?:wait|waiting|sleep|sleeping|pause|pausing)\s+(?:for\s+)?(?:about\s+)?(\d{1,5}(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[smhd])\b/gi;
/** A clock time it waits for: "until 19:10", "till 7:10 pm", "resumes at 19:10" (not any "at 14:02": a time stamp). */
const CLOCK_RE = /\b(?:until|till|til|resumes?\s+at|reset(?:s)?\s+at)\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?\b/gi;
/** A clock time counts only when its next occurrence is this close after the turn's end (else it is one that passed). */
const CLOCK_AHEAD_MAX_MS = 12 * 60 * 60_000;
/** An ISO date-time (a zone, or none: local time). */
const ISO_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
/** A Unix time in seconds (2020 … 2286), as a shell loop compares `date +%s` against. */
const EPOCH_RE = /\b(1[6-9]\d{8}|[2-9]\d{9})\b/g;
/** The description is about waiting: only then does a date or a clock time in it say when the wait ends. */
const WAIT_WORDS_RE = /\b(?:sleep|start-sleep|wait|waiting|until|till|resume|resumes|reset|resets|pause|paused|timeout)\b|date\s+\+%s/i;

/**
 * When a pending-work entry's description says its wait ends (ms), or NaN when it names no timed wait.
 * @param {string} description
 * @param {number} baseMs when the wait started at the latest (the turn's end): a duration counts from here, and a
 *   clock time is its next occurrence after it (local time)
 */
export function workWaitUntilMs(description, baseMs) {
  const text = typeof description === "string" ? description.slice(0, 2000) : "";
  if (!text || !Number.isFinite(baseMs) || !WAIT_WORDS_RE.test(text)) return NaN;
  // Durations: the commands' sleeps add up (`sleep 600 && sleep 600`); prose ("wait 30 minutes") says how long the
  // wait is, often of the same sleep (`sleep 1800 # wait 30 minutes`), so the longer of the two counts, not their sum.
  // Each stretch of text counts once (`sleep 30 minutes` is both); a total past WAIT_MAX_MS counts as WAIT_MAX_MS.
  const taken = [];
  const sum = (re, unit) => {
    let n = 0;
    for (const m of text.matchAll(re)) {
      const from = m.index;
      const to = from + m[0].length;
      if (taken.some(([a, b]) => from < b && to > a)) continue;
      taken.push([from, to]);
      n += Number(m[1]) * UNIT_MS[unit ?? unitOf(m[2])];
    }
    return n;
  };
  const shell = sum(PS_MINUTES_RE, "m") + sum(SLEEP_RE);
  const prose = [...text.matchAll(PROSE_RE)]
    .filter((m) => !taken.some(([a, b]) => m.index < b && m.index + m[0].length > a))
    .map((m) => Number(m[1]) * UNIT_MS[unitOf(m[2])]);
  const total = Math.max(shell, ...prose);
  // Times it names: only one within WAIT_MAX_MS after the turn's end (a far one is no wait this turn is in).
  const found = [];
  for (const m of text.matchAll(ISO_RE)) {
    const t = Date.parse(m[0].replace(" ", "T"));
    if (Number.isFinite(t)) found.push(t);
  }
  for (const m of text.matchAll(EPOCH_RE)) found.push(Number(m[1]) * 1000);
  for (const m of text.matchAll(CLOCK_RE)) {
    let hour = Number(m[1]);
    const minute = Number(m[2]);
    const second = Number(m[3] ?? 0);
    const half = m[4]?.toLowerCase();
    if (half === "pm" && hour < 12) hour += 12;
    if (half === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59 || second > 59) continue;
    const day = new Date(baseMs);
    day.setHours(hour, minute, second, 0);
    let t = day.getTime();
    if (t <= baseMs) {
      day.setDate(day.getDate() + 1);
      t = day.getTime();
    }
    if (t - baseMs <= CLOCK_AHEAD_MAX_MS) found.push(t);
  }
  const usable = found.filter((t) => Number.isFinite(t) && t > baseMs && t <= baseMs + WAIT_MAX_MS);
  if (total > 0) usable.push(baseMs + Math.min(total, WAIT_MAX_MS));
  return usable.length ? Math.max(...usable) : NaN;
}

/** When the thread's latest turn ended (else when its hold was first seen): what a wait's duration counts from. */
export function waitBaseMs(live, heldSinceMs) {
  for (const v of [live?.latestRunCompletedAt, live?.latestRunStartedAt, live?.latestRunRequestedAt]) {
    const t = Date.parse(v ?? "");
    if (Number.isFinite(t)) return t;
  }
  return Number.isFinite(heldSinceMs) ? heldSinceMs : NaN;
}

/**
 * When the thread expects to resume (ms), or NaN when nothing says: pure, see the top of this file.
 * @param {object} live the shell thread
 * @param {{ pending?: object[], heldSinceMs?: number, pause?: { resumeAt?: string } | null, accountResetMs?: number }} [options]
 */
export function threadWaitUntilMs(live, { pending, heldSinceMs, pause, accountResetMs } = {}) {
  if (!live) return NaN;
  const base = waitBaseMs(live, heldSinceMs);
  // Each already within WAIT_MAX_MS of the turn's end (workWaitUntilMs); the backend's own times as they are.
  const times = awaitedWork(pending).map((w) => workWaitUntilMs(w?.description, base));
  times.push(Date.parse(pause?.resumeAt ?? ""));
  if (isLimitStopped(live)) times.push(Date.parse(live.usageLimitResetAt ?? ""));
  times.push(accountResetMs);
  const usable = times.filter(Number.isFinite);
  return usable.length ? Math.max(...usable) : NaN;
}

/**
 * The account's next reset when it has nothing left in some usage window (a `usage` block, lib/wake/usage.js: the
 * thread's own instance, `self`), else NaN: the latest reset among its windows at 0% (all must have reset before it
 * can run again).
 */
export function exhaustedResetMs(usage, nowMs = Date.now()) {
  const self = usage?.self;
  const entry = self?.provider && self.instanceId ? usage?.[self.provider]?.[self.instanceId] : null;
  const resets = (Array.isArray(entry?.windows) ? entry.windows : [])
    .filter((w) => w && !w.expired && Number.isFinite(w.percentLeft) && w.percentLeft <= 0)
    .map((w) => Date.parse(w.resetsAt ?? ""))
    .filter((t) => Number.isFinite(t) && t > nowMs);
  return resets.length ? Math.max(...resets) : NaN;
}

/**
 * The watcher's side: `until(live)`, when the thread expects to resume as of now (threadWaitUntilMs with its pending
 * work, the pause state and the account reset noted for its latest run), and `noteAccountReset`, kept per run (in
 * memory: a restart's first stall check reads usage again).
 * @param {object} ctx the core's shared context
 */
export function createWaits(ctx) {
  const { state, liveById, nowMs } = ctx;
  /** threadId -> { runId, resetMs }: the account had nothing left when this run's stall was due */
  const accountResets = new Map();

  function until(live) {
    if (!live?.id) return NaN;
    const noted = accountResets.get(live.id);
    return threadWaitUntilMs(live, {
      pending: ctx.pendingOf(live),
      heldSinceMs: ctx.tasks?.heldSince(live.id),
      pause: state.pauses?.[live.id] ?? null,
      accountResetMs: noted && noted.runId === live.latestRunId ? noted.resetMs : NaN,
    });
  }

  /**
   * A stall is due: the account's reset (ms) when the thread's account has nothing left until a reset still ahead (the
   * stall waits), else NaN. The reset is kept for the thread's latest run, so the stall's window counts from it.
   */
  function noteAccountReset(threadId, usage) {
    const live = liveById.get(threadId);
    const resetMs = exhaustedResetMs(usage, nowMs());
    if (!live || !Number.isFinite(resetMs)) return NaN;
    accountResets.set(threadId, { runId: live.latestRunId ?? null, resetMs });
    return resetMs;
  }

  /** threadId -> when a look is scheduled for (the end of a noted wait plus the stall window) */
  const timers = new Map();
  /** Look at the thread again when its wait plus the stall window ends (the stall planners decide then; the poll is the fallback). */
  function recheck(threadId) {
    const until_ = until(liveById.get(threadId));
    if (Number.isFinite(until_)) ctx.scheduleAt(timers, threadId, until_ + ctx.stallMs);
  }

  function prune(gone) {
    for (const map of [accountResets, timers]) for (const id of [...map.keys()]) if (gone(id)) map.delete(id);
  }

  return { until, noteAccountReset, recheck, prune };
}
