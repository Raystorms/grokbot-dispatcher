/**
 * The two forms a T3 thread id takes, and when they name the same thread. T3 keeps each thread under one id: a bare
 * UUID (`<uuid>`, what a launch with attachments or a fork picks for itself, and what newer T3 clients make) or a
 * project one (`thread:project:<project>:<uuid>`). It does not alias them: asked for a thread by the form it does not
 * hold, T3 answers "Failed to load orchestration V2 thread". So the form T3 reports is the id sent back to it, and
 * these helpers only say that the other form of an id is the same thread, so a command takes either one.
 * Pure: no I/O, and no other module of this repo.
 */

const PROJECT_FORM = /^thread:project:([^:]+):([^:]+)$/;

/** `{ projectId, own }` for `thread:project:<project>:<uuid>`; null for any other id. */
export function parseProjectThreadId(id) {
  const m = PROJECT_FORM.exec(String(id ?? ""));
  return m ? { projectId: m[1], own: m[2] } : null;
}

/** A bare thread id: no `:`, not empty. */
export const isBareThreadId = (id) => typeof id === "string" && id !== "" && !id.includes(":");

/** The thread's own id (lower case) of a bare or project form id; null for any other (`thread:delegated…`, short ids). */
export function ownThreadId(id) {
  const project = parseProjectThreadId(id);
  if (project) return project.own.toLowerCase();
  return isBareThreadId(id) ? id.toLowerCase() : null;
}

/**
 * Whether two ids name one T3 thread: the same id, or the bare form of a project form id (its own part, any case).
 * Two project forms of different projects are two threads.
 */
export function sameThreadId(a, b) {
  if (a === b) return true;
  const own = ownThreadId(a);
  if (own === null || own !== ownThreadId(b)) return false;
  return isBareThreadId(a) !== isBareThreadId(b);
}

/** The ids of `ids` that are `id` itself or its other form, `id` itself first when it is among them. */
export function sameThreadIds(id, ids) {
  const found = [...new Set(ids.filter((x) => typeof x === "string" && sameThreadId(id, x)))];
  return found.includes(id) ? [id] : found;
}
