import { summarizeAttachments } from "../../attachment-files.js";
import { FALLBACK_RUNTIME_MODE } from "../../backend/default.js";
import { readNotifyConfig } from "../../state/notify-config.js";
import { readSettings } from "../../state/settings.js";
import { resolvePauseThresholds } from "../../usage/pause/policy.js";
import { dryRunFailure } from "./check.js";

/**
 * `launch --dry-run` (and `next --dry-run`'s launch): every check a real launch runs, read-only, each in the `dryRun`
 * of the launch stage that runs it for real (lib/cli/launch/stages/), reported at once. A stage's dry run adds what it
 * found to the context's `found` (`{ problems, warnings }`, each problem with its fix) instead of stopping, so the
 * report has every problem; only a key that would replay ends it early (the `key` stage). The `record` stage reports
 * (dryRunOutput): what the launch would do (`ok: true, dryRun: true, ...`), or every problem (`ok: false, dryRun: true,
 * problems`). Creates no thread, worktree, branch, key claim, or state file.
 */

/** What a dry run has found so far, in the order its checks ran. */
export const dryRunFindings = () => ({ problems: [], warnings: [] });

/** `--pr` with a `--worktree-path` that is gone: the real launch checks the PR's head once the worktree is made again. */
export const goneWorktreePrWarning = (wtPath, pr) =>
  `${wtPath} is gone and would be made again first: whether it has pull request #${pr}'s head is checked by the real launch then (worktree-not-on-pr if not).`;

/** The check a worktree or branch refusal is reported under. */
export function classifyWorktreeCheck(e) {
  if (["bad-base", "invalid-branch", "dry-run-ancestry-unverified", "worktree-branch-mismatch", "worktree-branch-checked-out", "worktree-branch-busy", "worktree-not-fast-forward", "worktree-branch-gone", "pr-not-found", "worktree-not-on-pr"].includes(e?.code)) {
    return "branch";
  }
  return "worktree";
}

/** The fix for a worktree, branch or backend refusal: its own hint, else one read from its message. */
export function defaultWorktreeFix(e) {
  if (e?.hint) return e.hint;
  const m = String(e?.message ?? "");
  if (/uncommitted changes/i.test(m)) return "Commit or stash uncommitted changes, or launch in a separate --worktree.";
  if (/active turn/i.test(m)) return "Wait for the active turn on the project checkout to finish, or launch in a separate --worktree.";
  if (/not a git repository/i.test(m)) return "Pass a git repository folder with --repo-path <path>.";
  return "Check the repository, worktree path, and branch state, then try again.";
}

/** The fix for a backend that can't be reached. */
export function backendConnectFix(backend, e) {
  if (e?.code === "auth-required" || e?.code === "auth-renew-failed" || /No T3 API key/i.test(e?.message ?? "")) {
    return backend === "t3" ? 'Run "grokbot-dispatcher auth" (or "auth --renew") and verify T3 Code is running.' : `Sign in to the ${backend} backend and run "grokbot-dispatcher doctor".`;
  }
  return `Ensure the "${backend}" backend is running and reachable (run "grokbot-dispatcher doctor").`;
}

/** Workspace flags that contradict each other (the flag checks report them): no workspace is checked. */
export const ambiguousWorkspace = ({ flags, values }) => (flags.local && flags.worktree) || (values["worktree-path"] && values["repo-path"]);

/** The launch's effective pause thresholds for the dry run's output; config files that can't be read count as unset. */
function dryRunPauseThresholds(bot, parsed) {
  const own = {
    ...(parsed.pauseAt !== undefined ? { pauseAt: parsed.pauseAt } : {}),
    ...(parsed.pauseAtWeekly !== undefined ? { pauseAtWeekly: parsed.pauseAtWeekly } : {}),
  };
  const safe = (read, fallback) => {
    try {
      return read();
    } catch {
      return fallback;
    }
  };
  return resolvePauseThresholds({ bot, ...own }, safe(() => readNotifyConfig(), null), safe(() => readSettings(), {}));
}

/** The auto pick in a dry run's output. */
const pickOut = (picked) => ({
  difficulty: picked.difficulty,
  instance: picked.instance,
  model: picked.model,
  ...(picked.effort ? { effort: picked.effort } : {}),
  reason: picked.reason,
  ...(picked.forced ? { forced: true } : {}),
  ...(picked.fallback ? { fallback: true } : {}),
  runnerUp: picked.runnerUp,
});

/** The dry run's report, from what its stages left on the context: every problem, or what the launch would do. */
export function dryRunOutput(ctx) {
  const { worker, bot, values, flags, parsed, found, keyUnverified, title, resolvedProject, instanceId, instanceFrom, model, effort, modelSelection } = ctx;
  const { picked, wouldHold, launched, worktreePlan, worktreeInfo, reviewer, attachments } = ctx;
  const { problems, warnings } = found;
  if (problems.length) return dryRunFailure(problems, warnings);
  return {
    ok: true,
    dryRun: true,
    backend: worker.backend,
    ...(keyUnverified ? { keyVerification: "unverified" } : {}),
    title,
    projectId: launched?.projectId ?? resolvedProject?.id ?? null,
    ...(resolvedProject ? { project: resolvedProject } : {}),
    ...(instanceId ? { instance: instanceId, instanceFrom: instanceFrom ?? "flag" } : {}),
    model: modelSelection?.model ?? model,
    ...(modelSelection ? { modelSelection } : {}),
    ...(flags.fast ? { fast: true } : {}),
    ...(picked && effort ? { effort } : {}),
    ...(picked ? { pick: pickOut(picked) } : {}),
    // Every candidate under its floor: a real launch is held (not made) and starts when usage resets.
    ...(wouldHold ? { wouldHold } : {}),
    workspaceStrategy: launched?.workspaceStrategy ?? null,
    ...(worktreePlan ? { worktree: worktreePlan } : {}),
    branch: launched?.branch ?? worktreeInfo?.branch ?? values.branch ?? null,
    ...(launched?.checkout ? { checkout: launched.checkout } : {}),
    ...(launched?.session ? { session: launched.session } : {}),
    ...(parsed.pauseAt !== undefined ? { pauseAt: parsed.pauseAt } : {}),
    ...(parsed.pauseAtWeekly !== undefined ? { pauseAtWeekly: parsed.pauseAtWeekly } : {}),
    // Both off: "flag" for --no-pause, "force" for --force with no threshold given.
    ...(parsed.noPause ? { noPause: parsed.noPause } : {}),
    // The thresholds the thread would run with (null = off) and where each comes from: the flag (`thread`), the bot's
    // `notify pause-at`, settings.json, or the default (10% on the 5-hour window, 2% on the weekly one).
    pauseThresholds: dryRunPauseThresholds(bot, parsed),
    ...(parsed.group ? { group: parsed.group } : {}),
    ...(flags["keep-open"] ? { keepOpen: true } : {}),
    ...(reviewer ? { review: reviewer } : {}),
    ...(worktreeInfo?.skipLfs ? { skipLfs: true } : {}),
    ...(attachments.length ? { attachments: summarizeAttachments(attachments) } : {}),
    runtimeMode: launched?.runtimeMode ?? parsed.runtimeMode ?? FALLBACK_RUNTIME_MODE,
    runtimeFrom: launched?.runtimeFrom ?? (parsed.runtimeMode ? "flag" : "default"),
    ...(warnings.length ? { warnings } : {}),
  };
}
