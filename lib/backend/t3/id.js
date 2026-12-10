/**
 * Whether `raw` is a full T3 thread id (`thread:…`), as opposed to a short one: a leaf of its own, so the backend
 * contract tells this backend's ids (lib/backend/builtins.js) without loading the backend.
 */
export const isFullThreadId = (raw) => String(raw).includes(":");
