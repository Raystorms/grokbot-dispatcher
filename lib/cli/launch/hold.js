import { modelToggles } from "../../model-toggles.js";
import path from "node:path";
import { expandHome } from "../../paths.js";
import { finishKey } from "../../state/command-keys.js";
import { enqueueHeldLaunch } from "../../state/held-launch-store.js";
import { parseMinSession } from "../../usage/pick-config.js";

const resolveHeldPath = (p) => (p ? path.resolve(expandHome(p)) : undefined);
const resolveHeldAttach = (raw) => (/^[a-z][a-z0-9+.-]*:\/\//i.test(String(raw)) ? raw : path.resolve(expandHome(raw)));

/** The launch's options as a held launch keeps them, to run it with when it starts (lib/watcher/held-launch-watch.js). */
function heldLaunchArgs({ values, flags, parsed, worker, project, instanceId, modelSelection, effort, ownPause }) {
  const { autoModel, autoDifficulty, runtimeMode, pr, group } = parsed;
  const floorInstance = modelSelection?.instanceId ?? instanceId ?? worker.backend;
  return {
    autoModel,
    ...(project ? { project } : {}),
    ...(autoModel ? (values.instance ? { instance: values.instance } : {}) : instanceId ? { instance: instanceId } : {}),
    ...(!autoModel && floorInstance ? { floorInstance } : {}),
    model: autoModel ? "auto" : modelSelection.model,
    ...(autoDifficulty !== null ? { difficulty: autoDifficulty } : {}),
    ...(values["min-session"] !== undefined ? { minSession: parseMinSession(values["min-session"]) } : {}),
    ...(flags.long ? { long: true } : {}),
    ...(flags.short ? { short: true } : {}),
    ...(effort ? { effort } : {}),
    ...modelToggles(flags),
    ...(runtimeMode ? { runtimeMode } : {}),
    ...(flags["allow-full-access"] ? { allowFullAccess: true } : {}),
    ...(flags.local ? { local: true } : {}),
    ...(flags.worktree ? { worktree: true } : {}),
    ...(values.branch ? { branch: values.branch } : {}),
    ...(values.base ? { base: values.base } : {}),
    ...(pr !== null ? { pr } : {}),
    ...(values["repo-path"] ? { repoPath: resolveHeldPath(values["repo-path"]) } : {}),
    ...(values["worktree-path"] ? { worktreePath: resolveHeldPath(values["worktree-path"]) } : {}),
    ...(flags["skip-lfs"] ? { skipLfs: true } : {}),
    ...(flags["remote-control"] ? { remoteControl: true } : {}),
    ...ownPause,
    ...(group ? { group } : {}),
    ...(flags["keep-open"] ? { keepOpen: true } : {}),
    // `reviewDefault`: no --review given, so the default applies when it starts (an entry held before --review existed has neither: off).
    ...(parsed.review ? { review: parsed.review } : { reviewDefault: true }),
  };
}

/**
 * Hold the launch until its usage allows it (lib/state/held-launch-store.js): queued, and its output (`held: true`,
 * with `extraOut` before the reason) kept under its key for a retry.
 */
export function holdLaunch(ctx, { reason, blockedBy, expectedStartAt, extraOut = {} }) {
  const { bot, worker, parentThreadId, values, flags, lists, parsed, title, deps, track } = ctx;
  const heldRecord = (deps.enqueueHeldLaunch ?? enqueueHeldLaunch)(
    {
      bot,
      backend: worker.backend,
      cwd: process.cwd(),
      ...(parentThreadId ? { parentThreadId } : {}),
      title: values.title.trim(),
      prompt: parsed.promptText,
      attachments: Array.isArray(lists.attach) ? lists.attach.map(resolveHeldAttach) : [],
      launchArgs: heldLaunchArgs(ctx),
      blockedBy,
      reason,
      expectedStartAt,
    },
    deps,
  );
  const heldOut = {
    ok: true,
    held: true,
    holdId: heldRecord.id,
    bot,
    title,
    ...extraOut,
    ...modelToggles(flags),
    reason,
    blockedBy,
    expectedStartAt,
    ...(flags.wait ? { warnings: ["--wait ignored while launch is held; a held-launch wake will be sent when it starts"] } : {}),
  };
  track((k) => finishKey(bot, k, { ...heldOut }));
  return heldOut;
}
