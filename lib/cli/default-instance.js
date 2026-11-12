import { listThreads } from "../state/thread-store.js";
import { projectDefaultInstance } from "../state/settings.js";
import { findProject } from "../worktree/thread-worktree.js";

/** How the hint on a launch's missing-instance error names the way to set a project's default. */
export const SET_DEFAULT_HINT = "`project instance --bot <id> --project <id|title|path> --instance <id>` sets the project's default so --instance can be left out";

/**
 * The provider instance a launch with no `--instance` runs on: the project's default (`project instance`; "default"),
 * else the instance of this bot's most recent thread in the project that recorded one ("recent"). Null when neither
 * is known. `project` is what `--project` says (id, title or folder): an id is looked up as it is, with no backend
 * call, and anything else is first resolved to its id through the backend's project list (which `worker` must be able
 * to read, else null).
 * @param {object} worker an opened worker (lib/backend/index.js)
 * @returns {Promise<{ instance: string, from: "default" | "recent", projectId: string } | null>}
 */
export async function defaultInstanceFor(worker, { bot, project }, deps = {}) {
  const ref = String(project ?? "").trim();
  if (!ref) return null;
  const lookup = (projectId) => {
    const set = projectDefaultInstance(projectId, deps.settings);
    if (set) return { instance: set, from: "default", projectId };
    const latest = listThreads({ bot, backend: worker.backend, newestFirst: true }, deps).find((rec) => rec.projectId === projectId && rec.instanceId);
    return latest ? { instance: latest.instanceId, from: "recent", projectId } : null;
  };
  const direct = lookup(ref);
  if (direct) return direct;
  try {
    await worker.connect();
  } catch {
    return null;
  }
  const found = await findProject(worker, ref);
  return found?.id && found.id !== ref ? lookup(found.id) : null;
}
