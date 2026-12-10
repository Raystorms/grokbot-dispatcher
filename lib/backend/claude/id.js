import { UUID_RE } from "../../text.js";

/**
 * The claude backend's thread ids, `claude-<session id>` (the session id a UUID): a leaf of its own, so the backend
 * contract tells this backend's ids (lib/backend/builtins.js) without loading the backend.
 */
export const THREAD_ID_PREFIX = "claude-";

/** Whether `id` is a full thread id of this backend (no I/O). */
export const ownsThreadId = (id) => typeof id === "string" && id.startsWith(THREAD_ID_PREFIX) && UUID_RE.test(id.slice(THREAD_ID_PREFIX.length));
