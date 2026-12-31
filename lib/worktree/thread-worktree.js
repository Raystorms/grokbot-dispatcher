import { existsSync } from "node:fs";
import { findProject as matchProject } from "../projects-match.js";
import { skipLfsByPath } from "../state/worktree-options.js";
import { lookupByPath } from "./plan.js";
import { recreateMissingWorktree } from "./recreate.js";

/**
 * The folder of a project, by its id, title or folder as `launch --project` takes it (`projects.list`), or null when
 * the backend has no projects, can't say or has no such project.
 * @param {object} worker an opened worker (lib/backend/index.js)
 */
export async function projectRoot(worker, project) {
  return (await findProject(worker, project))?.workspaceRoot ?? null;
}

/**
 * The project (`{ id, title, workspaceRoot }`) a `--project` value names (its id, title or workspace path), from the
 * backend's project list; null when there is none, the value is empty, or the backend has no projects or can't be read.
 * @param {object} worker an opened worker (lib/backend/index.js), connected
 */
export async function findProject(worker, project) {
  if (!project || !worker?.supports?.("projects")) return null;
  try {
    const projects = await worker.projects.list();
    return matchProject(projects, project);
  } catch {
    return null;
  }
}

/**
 * Before a thread's next turn (`send`, `next`): when its stored worktree folder is gone, make it again at that path
 * on its stored branch (lib/worktree/recreate.js), looking for the repository next to it and in its project's folder.
 * Null when there is nothing to do (no worktree, or it is there); else what was made: `{ path, branch, from, headSha,
 * repoPath }`; `deps.skipLfs`: made without LFS content (`next --skip-lfs`). Refusals carry their code (`worktree-missing`, `worktree-branch-gone`, `worktree-branch-checked-out`).
 * @param {object} worker an opened worker
 * @param {{ worktreePath?: string, branch?: string, projectId?: string } | null | undefined} rec the thread's record
 */
export async function ensureThreadWorktree(worker, rec, deps = {}) {
  if (!rec?.worktreePath || (deps.existsSync ?? existsSync)(rec.worktreePath)) return null;
  const root = await projectRoot(worker, rec.projectId);
  const skipLfs = deps.skipLfs ?? (rec.bot && lookupByPath(skipLfsByPath(rec.bot, deps), rec.worktreePath));
  return recreateMissingWorktree({ worktreePath: rec.worktreePath, branch: rec.branch, candidates: root ? [root] : [], dryRun: Boolean(deps.dryRun), skipLfs: Boolean(skipLfs) }, deps);
}
