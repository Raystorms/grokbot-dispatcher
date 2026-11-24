import { randomUUID } from "node:crypto";
import { heldLaunchesPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";

/**
 * Held launches queue (`held-launches.json`).
 *
 * When a `launch` is under its usage floor (every candidate in a `--model auto --difficulty <1-5>`
 * tier is below its 5-hour floor, or an explicit model's relevant window is below its floor: the
 * pre-launch floor policy in lib/usage/launch-gate.js), the launch is stored here instead of starting
 * a turn that would be paused right away. The watcher (`lib/watcher/held-launch-watch.js`) starts it
 * automatically once the first relevant window resets and sends a non-pooling informational
 * `held-launch` wake.
 */

export const HELD_LAUNCH_MAX_WAKE_ATTEMPTS = 5;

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
