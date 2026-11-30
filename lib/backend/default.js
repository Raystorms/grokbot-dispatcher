/**
 * The default backend's name, apart from lib/backend/index.js so the state readers can use it without
 * loading every backend.
 */

/** Used when GROKBOT_DISPATCHER_BACKEND is unset, and for a thread record that names no backend. */
export const DEFAULT_BACKEND = "t3";

/**
 * The backend that owns a thread record (the thread store, lib/state/thread-store.js): its `backend`, lower-cased; a
 * record written before records named their backend (or with a blank one) is the default backend's.
 */
export function recordBackend(record) {
  const name = typeof record?.backend === "string" ? record.backend.trim().toLowerCase() : "";
  return name || DEFAULT_BACKEND;
}

/**
 * The runtime mode a thread runs in when the bot gave no `--runtime` and its backend has no default of its own (T3's is
 * the default runtime mode in T3's settings: lib/backend/t3/runtime-default.js). `turns.launch` takes `runtimeMode: null`
 * for that.
 */
export const FALLBACK_RUNTIME_MODE = "auto";

/** T3's runtime modes, narrowest first (its RUNTIME_MODE_RANK): what a mode lets an agent do without asking. */
export const RUNTIME_MODE_RANK = Object.freeze(["approval-required", "auto-accept-edits", "auto", "full-access"]);

/** `mode` lets an agent do less without asking than `than` does; false when either is not a mode in RUNTIME_MODE_RANK. */
export function isNarrowerRuntimeMode(mode, than) {
  const a = RUNTIME_MODE_RANK.indexOf(mode);
  const b = RUNTIME_MODE_RANK.indexOf(than);
  return a >= 0 && b >= 0 && a < b;
}
