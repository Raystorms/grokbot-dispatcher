import { randomUUID } from "node:crypto";
import { heldLaunchesPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { RESUME_MARGIN_MS } from "./pause/policy.js";
import { filterWindowsForModel, windowIdMatches, windowRemainingPercent, windowScope, windowsForModel } from "./windows.js";

/**
 * Held launches queue (`held-launches.json`) and pre-launch floor checks.
 *
 * When a `launch` is under its usage floor (every candidate in a `--model auto --difficulty <1-5>`
 * tier is below its 5-hour floor, or an explicit model's relevant window is below its floor), the
 * launch is stored here instead of starting a turn that would be paused right away. The watcher
 * (`lib/watcher/held-launch-watch.js`) starts it automatically once the first relevant window resets
 * and sends a non-pooling informational `held-launch` wake.
 */

export const HELD_LAUNCH_MAX_WAKE_ATTEMPTS = 5;

const round1 = (n) => Math.round(n * 10) / 10 || 0;
const fmtPct = (n) => (Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`);

function parseResetMs(value) {
  if (value == null || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function fileOf(deps = {}) {
  return deps.heldLaunchesFile ?? heldLaunchesPath();
}

/** Read all held launches as `{ [holdId]: entry }`. */
export function readHeldLaunches(deps = {}) {
  const data = readJsonSafe(fileOf(deps), () => ({}));
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

/** Enqueue a new held launch and return its stored record. */
export function enqueueHeldLaunch(entry, deps = {}) {
  const id = entry.id ?? `hold_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const record = {
    id,
    state: "held",
    createdAt: entry.createdAt ?? new Date(deps.now ? deps.now() : Date.now()).toISOString(),
    ...entry,
  };
  updateJsonFile(
    fileOf(deps),
    (data) => {
      data[id] = record;
    },
    deps,
  );
  return record;
}

/** Update one held launch entry in place (no-op if missing). */
export function updateHeldLaunch(id, fn, deps = {}) {
  return updateJsonFile(
    fileOf(deps),
    (data) => {
      if (!data[id]) return null;
      const next = fn(data[id]);
      if (next === null) {
        delete data[id];
        return null;
      }
      data[id] = next ?? data[id];
      return data[id];
    },
    deps,
  );
}

/** Move a held launch to the `wake` state so the watcher delivers its informational wake (even across restarts). */
export function markHeldLaunchWake(id, payload, deps = {}) {
  return updateHeldLaunch(
    id,
    (cur) => ({ ...cur, state: "wake", wakePayload: payload, wakeAttempts: 0 }),
    deps,
  );
}

/** Remove a held launch once its wake has been delivered. */
export function heldLaunchWakeDelivered(id, deps = {}) {
  return updateHeldLaunch(id, () => null, deps);
}

/** Record a failed wake delivery; drops the entry once permanent or past HELD_LAUNCH_MAX_WAKE_ATTEMPTS. */
export function heldLaunchWakeFailed(id, { permanent = false } = {}, deps = {}) {
  let dropped = false;
  updateHeldLaunch(
    id,
    (cur) => {
      const attempts = (cur.wakeAttempts ?? 0) + 1;
      if (permanent || attempts >= HELD_LAUNCH_MAX_WAKE_ATTEMPTS) {
        dropped = true;
        return null;
      }
      return { ...cur, wakeAttempts: attempts };
    },
    deps,
  );
  return dropped;
}

/** Earliest expected start time among candidate-level blocks (first relevant window reset + margin). */
export function earliestResetStartAt(blockedBy, { marginMs = RESUME_MARGIN_MS } = {}) {
  const times = (Array.isArray(blockedBy) ? blockedBy : [])
    .map((b) => parseResetMs(b?.resetsAt))
    .filter((ms) => ms !== null);
  if (!times.length) return null;
  return new Date(Math.min(...times) + marginMs).toISOString();
}

/** Human-readable one-line reason for a held auto-picked launch. */
export function buildAutoHoldReason({ difficulty, floor, blockedBy = [], expectedStartAt = null }) {
  const parts = blockedBy.map(
    (b) => `${b.instance}/${b.model} ${b.windowId} ${fmtPct(b.percentLeft)} < ${fmtPct(b.floor)}${b.resetsAt ? ` (resets ${b.resetsAt})` : ""}`,
  );
  const when = expectedStartAt ? `; expected start ${expectedStartAt}` : "";
  return `Held: all difficulty ${difficulty} candidates below ${fmtPct(floor)} session floor${parts.length ? ` (${parts.join(", ")})` : ""}${when}`;
}

/**
 * Pre-launch floor check for an explicit `--model <id>` launch.
 * Judges only the windows that apply to `(instanceId, model)` via the shared model-to-window mapping.
 * `floor`: the thread's pause thresholds `{ session, weekly }` (each window against its own, as the low-usage pause
 * judges it: lib/usage/windows.js windowScope; null = none), or one number for every window. `minSession` adds to the
 * 5-hour window's. Never blocks when usage data is absent or unavailable.
 */
export function checkExplicitLaunchFloor({
  accounts = [],
  instanceId,
  model,
  floor = null,
  minSession = null,
  nowMs = Date.now(),
  config = null,
  marginMs = RESUME_MARGIN_MS,
} = {}) {
  const floors = floor !== null && typeof floor === "object" ? { session: floor.session ?? null, weekly: floor.weekly ?? null } : { session: floor, weekly: floor };
  if (floors.session === null && floors.weekly === null && minSession === null) return { ok: true };
  const account = (Array.isArray(accounts) ? accounts : []).find((a) => a?.instanceId === instanceId) ?? null;
  if (!account || !account.limitsAvailable || !Array.isArray(account.windows)) return { ok: true };

  const mapping = windowsForModel(instanceId, model, config);
  const relevant = filterWindowsForModel(account.windows, { instanceId, model, config });
  const allowPrefix = typeof instanceId === "string" && instanceId.trim().toLowerCase() === "codex";
  const blockedBy = [];

  for (const w of relevant) {
    const resetsAtMs = parseResetMs(w?.resetsAt);
    if (resetsAtMs !== null && resetsAtMs < nowMs) continue;
    const rem = windowRemainingPercent(w);
    if (rem === null) continue;
    const isSession = mapping?.sessionWindowId ? windowIdMatches(w.id, mapping.sessionWindowId, { allowPrefix }) : false;
    const own = floors[windowScope(w, { instanceId, model, config })];
    const effectiveFloor = isSession ? Math.max(own ?? -1, minSession ?? -1) : own ?? -1;
    if (effectiveFloor >= 0 && rem < effectiveFloor) {
      blockedBy.push({
        instance: instanceId,
        model,
        windowId: w.id ?? "unknown",
        ...(typeof w.label === "string" && w.label ? { label: w.label } : {}),
        percentLeft: round1(rem),
        floor: effectiveFloor,
        resetsAt: resetsAtMs !== null ? new Date(resetsAtMs).toISOString() : null,
      });
    }
  }

  if (!blockedBy.length) return { ok: true };

  // For one explicit model, all of its blocking windows must reset before it clears the floor.
  const resetTimes = blockedBy.map((b) => parseResetMs(b.resetsAt));
  const expectedStartAt = resetTimes.every((ms) => ms !== null)
    ? new Date(Math.max(...resetTimes) + marginMs).toISOString()
    : null;
  const parts = blockedBy.map(
    (b) => `${b.windowId} ${fmtPct(b.percentLeft)} < ${fmtPct(b.floor)}${b.resetsAt ? ` (resets ${b.resetsAt})` : ""}`,
  );
  const when = expectedStartAt ? `; expected start ${expectedStartAt}` : "";
  const reason = `Held: ${instanceId}/${model} under usage floor (${parts.join(", ")})${when}`;
  return { ok: false, blockedBy, expectedStartAt, reason };
}
