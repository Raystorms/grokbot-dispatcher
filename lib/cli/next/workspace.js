import { recordBackend } from "../../backend/default.js";
import { isAutoModel } from "../../usage/pick-config.js";

/**
 * What `next` takes from the finished thread for the next one (lib/cli/next/resolve.js), the same for a real next and
 * a dry run: its project, instance and model, and its workspace.
 */

/** `--pr <n>` as given, without a leading `#` (launch checks it). */
export const prOf = (v) => (v.pr === undefined ? null : String(v.pr).trim().replace(/^#/, ""));

/**
 * Whether the next thread's worktree is prepared by launch from the finished thread's repository (settled first so its
 * worktree is free) rather than taken as it is: a `--branch` other than the finished thread's, or a `--pr` (whose head
 * the worktree is based on; with no `--branch`, launch's own `pr-<n>`, the finished thread's when it worked on that PR).
 */
function preparesWorktree(v, rec) {
  return Boolean(v.branch && v.branch !== rec.branch) || prOf(v) !== null;
}

/** The `reused` block of a next whose worktree launch prepares (preparesWorktree). */
export function reusedFrom(v, rec) {
  const pr = prOf(v);
  const branch = v.branch ?? (pr !== null ? `pr-${pr}` : null);
  return { from: rec.worktreePath, branch, newBranch: branch !== rec.branch, ...(pr !== null ? { pr: /^\d+$/.test(pr) ? Number(pr) : pr } : {}) };
}

/**
 * The finished thread's project, instance and model, for what the launch values `v` leave out (filled in place), when
 * the next one launches on the backend it ran on (`selected`): they mean nothing on another, which a note says. With
 * `--model auto` and no `--instance`, the instance is left off for the pick to choose.
 * @returns {string[]} the notes (a warning in the output)
 */
export function reuseFinished(v, rec, { threadId, selected }) {
  const notes = [];
  if (recordBackend(rec) === selected) {
    v.project ??= rec.projectId ?? undefined;
    if (!isAutoModel(v.model)) v.instance ??= rec.instanceId ?? undefined;
    v.model ??= rec.model ?? undefined;
  } else {
    notes.push(`thread ${threadId} ran on the ${recordBackend(rec)} backend and the next one launches on ${selected}: its project, instance and model were not reused`);
  }
  for (const k of ["project", "instance", "model"]) if (v[k] === undefined) delete v[k];
  return notes;
}

/**
 * Where the next thread works, when it has no workspace flag of its own (`--local`, `--worktree`, `--repo-path`,
 * `--worktree-path`) and the finished thread had a worktree (else null): in a worktree (`--worktree` set in `f`),
 * "prepared" by launch from its repository (preparesWorktree) or the "same" one, on its branch.
 */
export function workspaceKind(v, f, rec) {
  if (f.local || f.worktree || v["repo-path"] || v["worktree-path"] || !rec.worktreePath) return null;
  f.worktree = true;
  return preparesWorktree(v, rec) ? "prepared" : "same";
}

/** The finished thread's own worktree and branch, used as they are: set on the launch values `v`; the `reused` block. */
export function sameWorktree(v, rec) {
  v["worktree-path"] = rec.worktreePath;
  v.branch = rec.branch;
  return { worktreePath: rec.worktreePath, branch: rec.branch };
}

/** What stops a next on the finished thread's own worktree, as `{ error, fix }`. */
export const REFUSALS = {
  noBranch: (threadId) => ({
    error: `Thread ${threadId} has no recorded branch: pass --branch <name> (or a workspace flag)`,
    fix: "Pass --branch <name>, or pass --local or --worktree --repo-path <repo>.",
  }),
  baseWithoutBranch: () => ({
    error: "--base needs a new --branch: the finished thread's branch is used as it is",
    fix: "Drop --base to stay on the finished thread's branch, or pass a new --branch <name>.",
  }),
  noRepository: (threadId, worktreePath) => ({
    error: `Thread ${threadId}'s worktree ${worktreePath} is gone and no repository it belongs to was found: pass --repo-path <repo>`,
    fix: "Pass --repo-path <repository folder>.",
  }),
};
