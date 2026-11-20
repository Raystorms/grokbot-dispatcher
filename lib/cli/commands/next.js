import { existsSync } from "node:fs";
import { openThreadWorker, selectBackend } from "../../backend/index.js";
import { recordBackend } from "../../backend/default.js";
import { redactedError } from "../../redact.js";
import { organizeThread } from "../../sessions/thread-actions.js";
import { getThread } from "../../state/thread-store.js";
import { ensureThreadWorktree, projectRoot } from "../../worktree/thread-worktree.js";
import { repoCandidates } from "../../worktree/recreate.js";
import * as launch from "./launch.js";
import { readPromptForCommand } from "../flag-values.js";
import { isAutoModel, validateAutoLaunchRole } from "../../usage/pick.js";

/**
 * `next --bot <id> --thread <finished id> --title <text> (--prompt <text> | --prompt-file <path>) [launch flags...]`:
 * settle a finished thread and launch the next one in one call. Left out, the project, instance and model are the
 * finished thread's, and so is the workspace: its worktree and branch, or with a different `--branch`, that branch in
 * a worktree of the same repository (the finished thread is settled first, so its worktree is free to reuse). Any
 * workspace flag of its own (`--local`, `--worktree`, `--repo-path`, `--worktree-path`) is launch's as given.
 * The launch goes first otherwise, so a launch that fails leaves the finished thread as it was. A finished thread's
 * worktree folder that is gone is made again on its branch first (`worktreeRecreated`); with a new branch only its
 * repository is needed, so it is not.
 */
export async function run(parsed, _cmd, deps = {}) {
  const { values, flags, lists } = parsed;
  const bot = values.bot;
  if (!bot || !values.thread) throw new Error("next requires --bot <id> and --thread <the finished thread's id>");
  if (!values.title?.trim() || (!values.prompt && !values["prompt-file"])) throw new Error("next requires --title and --prompt or --prompt-file (the next thread's)");
  const { threadId, worker } = await (deps.resolveThread ?? openThreadWorker)(values.thread, { bot });
  const rec = (deps.getThread ?? getThread)(threadId);
  if (!rec || rec.bot.toLowerCase() !== String(bot).toLowerCase()) throw new Error(`Thread "${threadId}" is not one of this bot's threads`);

  // Read now, before anything is settled: a prompt that can't be read fails the command with nothing changed.
  const v = { ...values, prompt: readPromptForCommand(values, "next") };
  delete v["prompt-file"];
  delete v.thread;
  const f = { ...flags };
  const autoModel = isAutoModel(v.model);
  // Check `--model auto` flags before settling anything (a bad --role or --long --short leaves the thread as it was).
  if (autoModel) {
    validateAutoLaunchRole(v.role, {
      minSession: v["min-session"],
      long: Boolean(f.long),
      short: Boolean(f.short),
      settings: deps.settings,
    });
  }
  const notes = [];
  // Launch runs on the selected backend: the finished thread's project, instance and model only mean something there.
  const selected = deps.selectedBackend ?? selectBackend().name;
  if (recordBackend(rec) === selected) {
    v.project ??= rec.projectId ?? undefined;
    // With `--model auto` and no explicit --instance, leave instance off so launch picks it from usage pacing.
    if (!autoModel) v.instance ??= rec.instanceId ?? undefined;
    v.model ??= rec.model ?? undefined;
  } else {
    notes.push(`thread ${threadId} ran on the ${recordBackend(rec)} backend and the next one launches on ${selected}: its project, instance and model were not reused`);
  }
  for (const k of ["project", "instance", "model"]) if (v[k] === undefined) delete v[k];
  const ownWorkspace = f.local || f.worktree || v["repo-path"] || v["worktree-path"];
  let newBranch = false;
  let workspace = null;
  let worktreeRecreated = null;
  const gone = rec.worktreePath && !(deps.existsSync ?? existsSync)(rec.worktreePath);
  if (!ownWorkspace && rec.worktreePath) {
    f.worktree = true;
    if (v.branch && v.branch !== rec.branch) {
      newBranch = true;
      // Its folder gone: the repository it was a worktree of serves as well.
      const repo = gone ? repoCandidates(rec.worktreePath, [await projectRoot(worker, rec.projectId)], deps)[0] : rec.worktreePath;
      if (!repo) throw new Error(`Thread ${threadId}'s worktree ${rec.worktreePath} is gone and no repository it belongs to was found: pass --repo-path <repo>`);
      v["repo-path"] = repo;
      workspace = { from: rec.worktreePath, branch: v.branch, newBranch: true };
    } else {
      if (!rec.branch) throw new Error(`Thread ${threadId} has no recorded branch: pass --branch <name> (or a workspace flag)`);
      if (v.base !== undefined) throw new Error("--base needs a new --branch: the finished thread's branch is used as it is");
      if (gone) worktreeRecreated = await (deps.ensureThreadWorktree ?? ensureThreadWorktree)(worker, rec, deps);
      v["worktree-path"] = rec.worktreePath;
      v.branch = rec.branch;
      workspace = { worktreePath: rec.worktreePath, branch: rec.branch };
    }
  }
  const settle = () => (deps.organizeThread ?? organizeThread)({ bot, thread: threadId, action: "settle" }, deps);

  let settled = null;
  if (newBranch) settled = await settle();
  let launched;
  try {
    launched = await (deps.launch ?? launch.run)({ positional: ["launch"], values: v, flags: f, lists });
  } catch (e) {
    if (settled) e.message = `${e.message} (thread ${threadId} was settled before the launch)`;
    throw e;
  }
  const warnings = [...(launched.warnings ?? []), ...notes];
  if (!settled) {
    try {
      settled = await settle();
    } catch (e) {
      warnings.push(`launched, but thread ${threadId} could not be settled: ${redactedError(e)}`);
    }
  }
  return {
    ...launched,
    settledThreadId: settled ? threadId : null,
    ...(settled ? { settle: settled } : {}),
    ...(workspace ? { reused: workspace } : {}),
    ...(worktreeRecreated ? { worktreeRecreated } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
