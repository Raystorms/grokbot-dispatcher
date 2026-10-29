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
