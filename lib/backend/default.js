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
