import { overlapsToldPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";

/**
 * The overlaps bots were told of (`overlaps-told.json`): `{ [key]: atMs }`, one key per bot, pair of checkouts and file,
 * so each is told once, across watcher restarts too. One not seen for a while is forgotten.
 */

const KEEP_MS = 14 * 24 * 60 * 60_000;
const fileOf = (deps) => deps.overlapsFile ?? overlapsToldPath();

/** Those of `keys` no bot was told of. */
export function untoldOverlaps(keys, deps = {}) {
  const told = readJsonSafe(fileOf(deps), () => ({})) ?? {};
  return keys.filter((k) => !Object.hasOwn(told, k));
}

/** Notes `keys` as told (or still there) at `atMs`. */
export function noteOverlaps(keys, atMs, deps = {}) {
  if (!keys.length) return;
  updateJsonFile(fileOf(deps), (told) => {
    for (const k of keys) told[k] = atMs;
    for (const [k, at] of Object.entries(told)) if (!(atMs - at < KEEP_MS)) delete told[k];
  }, { ...deps, corrupt: () => ({}) });
}
