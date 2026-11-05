import { existsSync } from "node:fs";
import { recreateMissingWorktree } from "./recreate.js";

/**
 * The folder of a project, by its id, title or folder as `launch --project` takes it (`projects.list`), or null when
 * the backend has no projects, can't say or has no such project.
 * @param {object} worker an opened worker (lib/backend/index.js)
 */
export async function projectRoot(worker, project) {
  if (!project || !worker?.supports?.("projects")) return null;
  try {
    const ref = String(project).trim();
    const slashed = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
    const projects = await worker.projects.list();
    const found =
      projects.find((p) => p?.id === ref) ??
      projects.find((p) => String(p?.title ?? "").toLowerCase() === ref.toLowerCase()) ??
      projects.find((p) => p?.workspaceRoot && slashed(p.workspaceRoot) === slashed(ref));
    return found?.workspaceRoot ?? null;
  } catch {
    return null;
  }
}

/**
 * Before a thread's next turn (`send`, `next`): when its stored worktree folder is gone, make it again at that path
 * on its stored branch (lib/worktree/recreate.js), looking for the repository next to it and in its project's folder.
 * Null when there is nothing to do (no worktree, or it is there); else what was made: `{ path, branch, from, headSha,
 * repoPath }`. Refusals carry their code (`worktree-missing`, `worktree-branch-gone`, `worktree-branch-checked-out`).
 * @param {object} worker an opened worker
 * @param {{ worktreePath?: string, branch?: string, projectId?: string } | null | undefined} rec the thread's record
 */
export async function ensureThreadWorktree(worker, rec, deps = {}) {
  if (!rec?.worktreePath || (deps.existsSync ?? existsSync)(rec.worktreePath)) return null;
  const root = await projectRoot(worker, rec.projectId);
  return recreateMissingWorktree({ worktreePath: rec.worktreePath, branch: rec.branch, candidates: root ? [root] : [] }, deps);
}
