import { UUID_PATTERN } from "../../text.js";

/**
 * The codex backend's full thread ids, `codex-<Codex thread id>` (a UUID; ids.js has the rest of the id rules): a leaf
 * of its own, so the backend contract tells this backend's ids (lib/backend/builtins.js) without loading the backend.
 */
const FULL_RE = new RegExp(`^codex-${UUID_PATTERN}$`, "i");

/** Whether `id` is a full thread id of this backend (no I/O). */
export const isThreadId = (id) => FULL_RE.test(String(id ?? ""));
