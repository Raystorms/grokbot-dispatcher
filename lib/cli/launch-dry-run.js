import { existsSync } from "node:fs";
import { validateAttachmentInputs } from "../attachment-download.js";
import { summarizeAttachments } from "../attachment-files.js";
import { FALLBACK_RUNTIME_MODE } from "../backend/default.js";
import { expandHome } from "../paths.js";
import { redactedError } from "../redact.js";
import { botDisplayName, validateBotName } from "../state/bots.js";
import { attachmentsDigest, inspectKey, launchRunningError } from "../state/command-keys.js";
import { readNotifyConfig } from "../state/notify-config.js";
import { readSettings } from "../state/settings.js";
import { listThreads } from "../state/thread-store.js";
import { resolvePauseThresholds } from "../usage/pause/policy.js";
import { botTitle, titleNameFor } from "../thread-title.js";
import { assertWorktreeOnBranch } from "../worktree/git-runner.js";
import { pathsEqual } from "../worktree/paths.js";
import { recreateMissingWorktree } from "../worktree/recreate.js";
import { checkWorktreeHasPullRequest } from "../worktree/command.js";
import { lookupByPath } from "../worktree/plan.js";
import { skipLfsByPath } from "../state/worktree-options.js";
import { pickReviewer, resolveAutoPick } from "../usage/pick.js";
import { reviewWanted, withReviewLoop } from "../usage/review.js";
import { buildAutoHoldReason, earliestResetStartAt } from "../usage/held-launches.js";
import { buildLaunchKeySpec, dryRunFailure, makeProblem, matchProject, modelErrorCheck, modelErrorFix, skipLfsUnusedWarning, unsureLaunchError } from "./launch-check.js";

/** `--pr` with a `--worktree-path` that is gone: the real launch checks the PR's head once the worktree is made again. */
const goneWorktreePrWarning = (wtPath, pr) =>
  `${wtPath} is gone and would be made again first: whether it has pull request #${pr}'s head is checked by the real launch then (worktree-not-on-pr if not).`;

function classifyWorktreeCheck(e) {
  if (["bad-base", "invalid-branch", "dry-run-ancestry-unverified", "worktree-branch-mismatch", "worktree-branch-checked-out", "worktree-branch-busy", "worktree-not-fast-forward", "worktree-branch-gone", "pr-not-found", "worktree-not-on-pr"].includes(e?.code)) {
    return "branch";
  }
  return "worktree";
}

function defaultWorktreeFix(e) {
  if (e?.hint) return e.hint;
  const m = String(e?.message ?? "");
  if (/uncommitted changes/i.test(m)) return "Commit or stash uncommitted changes, or launch in a separate --worktree.";
  if (/active turn/i.test(m)) return "Wait for the active turn on the project checkout to finish, or launch in a separate --worktree.";
  if (/not a git repository/i.test(m)) return "Pass a git repository folder with --repo-path <path>.";
  return "Check the repository, worktree path, and branch state, then try again.";
}

function backendConnectFix(backend, e) {
  if (e?.code === "auth-required" || e?.code === "auth-renew-failed" || /No T3 API key/i.test(e?.message ?? "")) {
    return backend === "t3" ? 'Run "grokbot-dispatcher auth" (or "auth --renew") and verify T3 Code is running.' : `Sign in to the ${backend} backend and run "grokbot-dispatcher doctor".`;
  }
  return `Ensure the "${backend}" backend is running and reachable (run "grokbot-dispatcher doctor").`;
}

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

/**
 * Full read-only `launch --dry-run`: runs every check a real launch runs (flags, bot name, prompt, attachments,
 * project, instance, model & options / effort, runtime mode, worktree availability & branch) and returns either
 * what it would do (`ok: true, dryRun: true, ...`) or every problem at once with a fix (`ok: false, dryRun: true, problems`).
 * Creates no thread, worktree, branch, key claim, or state file.
 * `--model auto --difficulty <1-5>` makes the usage-paced pick a real launch would (it only reads usage), then checks
 * the picked model like any other: `pick` in the output, or `wouldHold` when every candidate is under its floor.
 */
export async function runLaunchDryRun({ worker, values, flags, lists, stage1, parentThreadId = null, releaseThreadId = null, precheckedWorktree = null, skipWorktreeRecreate = false, deps = {} }) {
  const { problems, required, parsed } = stage1;
  let { instanceId, instanceFrom } = stage1;
  const bot = values.bot;
  const project = values.project;
  let model = values.model;
  let effort = values.effort;
  const warnings = [];
  /** `--model auto`: what the usage-paced pick chose (null until then), or why the launch would be held. */
  let picked = null;
  let wouldHold = null;
  if (parsed.autoModel && parsed.autoDifficulty !== null) {
    try {
      picked = await (deps.resolveAutoPick ?? resolveAutoPick)(worker, {
        difficulty: parsed.autoDifficulty,
        minSession: values["min-session"],
        long: Boolean(flags.long),
        short: Boolean(flags.short),
        instance: values.instance,
        force: Boolean(flags.force),
        settings: deps.settings,
      });
      if (!instanceId) {
        instanceId = picked.instance;
        instanceFrom = "auto";
      }
      model = picked.model;
      if (effort === undefined && picked.effort) effort = picked.effort;
    } catch (e) {
      if (!flags.force && e?.code === "no-eligible-candidate" && e.details?.belowFloor?.length) {
        const blockedBy = e.details.belowFloor;
        const expectedStartAt = earliestResetStartAt(blockedBy);
        const reason = buildAutoHoldReason({ difficulty: parsed.autoDifficulty, floor: parsed.autoFloor, blockedBy, expectedStartAt });
        wouldHold = { reason, blockedBy, expectedStartAt };
      } else {
        const fix = e?.hint ?? 'Run "grokbot-dispatcher pick --difficulty <1-5>" to see the candidates, or pass an explicit --instance and --model.';
        problems.push(makeProblem("model", redactedError(e), fix, { code: e?.code }));
      }
    }
  }
  // The review loop a real launch would append (lib/usage/review.js), with this machine's reviewer (pickReviewer).
  const reviewer = reviewWanted(parsed.review, { values, flags })
    ? await pickReviewer(worker, { settings: deps.settings, ...(deps.resolveReviewer ? { resolve: deps.resolveReviewer } : {}) })
    : null;
  /** `--model auto` with nothing picked: no model to check (a held launch's is picked when it starts). */
  const modelToCheck = parsed.autoModel ? (picked ? model : null) : model;

  // Stage 2: bot display name, attachments (read-only), model/instance/effort
  let title = null;
  if (bot) {
    try {
      if (values["bot-name"] !== undefined) validateBotName(values["bot-name"]);
      const displayName = values["bot-name"] ?? botDisplayName(bot);
      const name = titleNameFor(bot, displayName);
      title = values.title?.trim() ? botTitle(name, values.title) : null;
    } catch (e) {
      problems.push(makeProblem("bot-name", e.message, e.hint ?? `Pass --bot-name <your display name> (with --bot ${bot}) so threads are titled with your name.`, { code: e.code }));
    }
  }

  let attachmentSpecs = [];
  let attachmentsValid = true;
  if (lists?.attach?.length) {
    try {
      attachmentSpecs = validateAttachmentInputs(lists.attach).specs;
    } catch (e) {
      attachmentsValid = false;
      problems.push(makeProblem("attachments", e.message, "Fix or remove the invalid --attach path/URL (local file or public https:// link within size limits)."));
    }
  }

  let modelSelection = null;
  if (modelToCheck && (!required.includes("instance") || instanceId)) {
    try {
      const validation = await worker.models.validate({ instanceId, model: modelToCheck, effort });
      modelSelection = validation.modelSelection;
      if (validation.warnings?.length) warnings.push(...validation.warnings);
    } catch (e) {
      problems.push(makeProblem(modelErrorCheck(e), redactedError(e), modelErrorFix(e, { instanceId, model }), { code: e.code }));
    }
  }

  // Read-only idempotency key check right after model validation (matching live launch's claimKey order):
  // a verified replay returns before connecting or preparing the workspace.
  let keyUnverified = false;
  if (parsed.key && bot && attachmentsValid) {
    const canDigestAttachments = attachmentSpecs.every((a) => typeof a.path === "string" && a.path);
    const attachmentsSum = canDigestAttachments ? attachmentsDigest(attachmentSpecs) : null;
    const { intent, digest } = buildLaunchKeySpec({ values, flags, parsed, attachmentsSum });
    try {
      const inspected = inspectKey({ bot, key: parsed.key, command: "launch", digest, intent });
      if (inspected.unverified) {
        keyUnverified = true;
        warnings.push(
          `--key "${parsed.key}" already exists (${inspected.existingState}), but digest verification requires downloading URL attachments; live launch will replay if identical or reject with command-key-reused if different.`,
        );
      } else if (inspected.replay) {
        if (!problems.length) {
          return {
            ok: true,
            dryRun: true,
            wouldReplay: true,
            ...(inspected.wouldAdopt ? { wouldAdopt: true } : {}),
            key: parsed.key,
            replay: inspected.replay,
            backend: worker.backend,
            ...(warnings.length ? { warnings } : {}),
          };
        }
      } else if (inspected.waiting) {
        const err = launchRunningError(parsed.key, inspected.waiting);
        problems.push(makeProblem("key", err.message, "Wait for the in-flight launch to finish, then retry with the same --key.", { code: err.code }));
      } else if (inspected.unsure) {
        const err = unsureLaunchError(bot, parsed.key, title ?? values.title?.trim() ?? "", inspected.unsure);
        problems.push(makeProblem("key", err.message, "Inspect the earlier launch attempt before launching again with a new --key.", { code: err.code }));
      }
    } catch (e) {
      const fix =
        e?.code === "command-key-reused"
          ? "Use a new --key for a different launch, or re-run with the original flags to replay."
          : "Wait for the in-flight launch to finish before retrying with the same --key.";
      problems.push(makeProblem("key", redactedError(e), fix, { code: e.code }));
    }
  }

  // Stage 3: backend connection, project, worktree & branch, backend-specific constraints & runtime mode
  let connected = false;
  let resolvedProject = null;
  if (worker.supports("projects")) {
    try {
      await worker.connect();
      connected = true;
    } catch (e) {
      problems.push(makeProblem("backend", redactedError(e), backendConnectFix(worker.backend, e), { code: e.code }));
    }
    if (connected && project) {
      try {
        const projects = await worker.projects.list();
        resolvedProject = matchProject(projects, project);
        if (!resolvedProject) {
          const sample = projects.slice(0, 8).map((p) => p.title || p.id).filter(Boolean);
          const fix = sample.length
            ? `Pass an existing --project (available: ${sample.join(", ")}; run "grokbot-dispatcher projects" for the full list, or register one with "project add").`
            : `Register the folder with "grokbot-dispatcher project add --bot ${bot ?? "<id>"} --path <folder>".`;
          problems.push(makeProblem("project", `Project not found for "${project}" (use id, title, or workspaceRoot)`, fix));
        }
      } catch (e) {
        problems.push(makeProblem("backend", redactedError(e), backendConnectFix(worker.backend, e), { code: e.code }));
      }
    }
  } else {
    try {
      await worker.connect();
      connected = true;
    } catch (e) {
      problems.push(makeProblem("backend", redactedError(e), backendConnectFix(worker.backend, e), { code: e.code }));
    }
  }

  // Worktree & branch availability check (read-only)
  let worktreeInfo = null;
  let worktreePlan = null;
  const ambiguousWorkspace = (flags.local && flags.worktree) || (values["worktree-path"] && values["repo-path"]);
  if (flags.worktree && !ambiguousWorkspace && parsed.branchValid !== false) {
    if (values["worktree-path"] && values.branch) {
      const wtPath = expandHome(values["worktree-path"]);
      const skipLfs = Boolean(flags["skip-lfs"]);
      if (existsSync(wtPath)) {
        try {
          assertWorktreeOnBranch(wtPath, values.branch);
          // As a real launch: with --pr the worktree must have the pull request's head (read, not fetched).
          let pr = null;
          if (parsed.prValid && parsed.pr !== null) {
            const head = (deps.checkWorktreeHasPullRequest ?? checkWorktreeHasPullRequest)({ worktreePath: wtPath, pr: parsed.pr, dryRun: true });
            pr = { number: head.number, from: head.from, headSha: head.headSha };
            if (!head.verified) warnings.push(`Pull request #${head.number}'s head (${head.headSha.slice(0, 12)}) isn't fetched here yet, so whether ${wtPath} has it is checked by the real launch.`);
          }
          const recordedSkipLfs = skipLfs && bot ? Boolean(lookupByPath(skipLfsByPath(bot), wtPath)) : false;
          if (skipLfs && !recordedSkipLfs) warnings.push(skipLfsUnusedWarning(wtPath));
          worktreeInfo = { path: wtPath, branch: values.branch, ...(recordedSkipLfs ? { skipLfs: true } : {}) };
          worktreePlan = { action: "use-existing", reused: true, path: wtPath, branch: values.branch, ...(pr ? { pr } : {}), ...(recordedSkipLfs ? { skipLfs: true } : {}) };
        } catch (e) {
          problems.push(makeProblem(classifyWorktreeCheck(e), redactedError(e), defaultWorktreeFix(e), { code: e.code, worktreePath: e.worktreePath }));
        }
      } else if (precheckedWorktree) {
        if (parsed.pr !== null) warnings.push(goneWorktreePrWarning(wtPath, parsed.pr));
        // next makes it again first, with --skip-lfs without LFS content.
        worktreeInfo = { path: wtPath, branch: values.branch, ...(skipLfs ? { skipLfs } : {}) };
        worktreePlan = { action: "recreate", reused: true, path: wtPath, branch: values.branch, wouldRecreate: { from: precheckedWorktree.from, repoPath: precheckedWorktree.repoPath }, ...(skipLfs ? { skipLfs } : {}) };
      } else if (skipWorktreeRecreate) {
        // Already checked and reported by `next --dry-run` against the source thread's project.
      } else {
        const known = bot ? listThreads({ bot }).some((r) => r.worktreePath && pathsEqual(r.worktreePath, wtPath)) : false;
        const root = resolvedProject?.workspaceRoot ?? null;
        try {
          const recreated = recreateMissingWorktree({ worktreePath: wtPath, branch: values.branch, candidates: root ? [root] : [], onlyRegistered: !known, dryRun: true });
          if (recreated) {
            if (parsed.pr !== null) warnings.push(goneWorktreePrWarning(wtPath, parsed.pr));
            worktreeInfo = { path: wtPath, branch: values.branch, ...(skipLfs ? { skipLfs } : {}) };
            worktreePlan = { action: "recreate", reused: true, path: wtPath, branch: values.branch, wouldRecreate: { from: recreated.from, repoPath: recreated.repoPath }, ...(skipLfs ? { skipLfs } : {}) };
          } else {
            assertWorktreeOnBranch(wtPath, values.branch);
          }
        } catch (e) {
          problems.push(makeProblem(classifyWorktreeCheck(e), redactedError(e), defaultWorktreeFix(e), { code: e.code, worktreePath: e.worktreePath }));
        }
      }
    } else if (!values["worktree-path"]) {
      const repoPath = values["repo-path"] ?? resolvedProject?.workspaceRoot ?? null;
      const prConflict = !parsed.prValid || (parsed.pr !== null && values.base !== undefined);
      if (repoPath && !prConflict && bot) {
        const expandedRepo = expandHome(repoPath);
        if (!existsSync(expandedRepo)) {
          problems.push(makeProblem("worktree", `Repository path not found: ${repoPath}`, "Pass an existing git repository folder with --repo-path <path>."));
        } else if (!worker.supports("worktrees")) {
          problems.push(makeProblem("worktree", `The "${worker.backend}" backend does not support worktrees`, "Launch with --local or switch to a backend that supports worktrees.", { code: "unsupported-capability" }));
        } else if (connected || !worker.supports("projects")) {
          try {
            const wt = await worker.worktrees.prepare({
              botId: bot,
              repoPath,
              branch: values.branch,
              base: values.base,
              ...(parsed.pr !== null ? { pr: parsed.pr } : {}),
              skipLfs: Boolean(flags["skip-lfs"]),
              ...(releaseThreadId ? { releaseThreadId } : {}),
              dryRun: true,
            });
            worktreeInfo = { path: wt.path, branch: wt.branch, skipLfs: Boolean(wt.skipLfs) };
            worktreePlan = {
              action: wt.action,
              reused: wt.reused,
              path: wt.path,
              branch: wt.branch,
              base: wt.base,
              baseSha: wt.baseSha,
              fastForwarded: wt.fastForwarded,
              ...(wt.baseIgnored ? { baseIgnored: true, baseIgnoredReason: wt.baseIgnoredReason } : {}),
              ...(wt.skipLfs ? { skipLfs: true } : {}),
              ...(wt.skipLfsIgnored ? { skipLfsIgnored: true } : {}),
              ...(wt.reusedSquashMerged ? { reusedSquashMerged: wt.reusedSquashMerged } : {}),
              ...(wt.reusedDiscarded ? { reusedDiscarded: wt.reusedDiscarded } : {}),
              ...(wt.wouldRecreate ? { wouldRecreate: wt.wouldRecreate } : {}),
              ...(wt.pr ? { pr: wt.pr } : {}),
              ...(wt.upstream ? { upstream: wt.upstream } : {}),
              ...(wt.branchedLocally ? { branchedLocally: true, note: wt.note } : {}),
              ...(wt.note && !wt.branchedLocally ? { note: wt.note } : {}),
            };
            if (wt.warning) warnings.push(wt.warning);
          } catch (e) {
            problems.push(makeProblem(classifyWorktreeCheck(e), redactedError(e), defaultWorktreeFix(e), { code: e.code, worktreePath: e.worktreePath }));
          }
        }
      } else if (!repoPath && resolvedProject) {
        problems.push(makeProblem("worktree", `--worktree needs --repo-path: the project "${project}" has no folder the ${worker.backend} backend knows`, "Pass --repo-path <the repository's folder>.", { code: "worktree-missing" }));
      }
    }
  }

  // Backend-level launch dry-run: independent checks (attachments, prompt size) still run even when runtime or
  // workspace checks failed so bots get every problem in one call.
  let launched = null;
  const workspaceResolved =
    !ambiguousWorkspace &&
    parsed.branchValid !== false &&
    (!flags.worktree || Boolean(worktreeInfo)) &&
    !(values.base !== undefined && !flags.worktree && !values.branch);
  const canCheckBackendLaunch =
    connected &&
    (!worker.supports("projects") || (Boolean(resolvedProject) && parsed.runtimeValid && workspaceResolved));
  if (canCheckBackendLaunch) {
    try {
      launched = await worker.turns.launch({
        project: resolvedProject?.id ?? project,
        title: title ?? values.title?.trim() ?? "",
        modelSelection: modelSelection ?? { instanceId: instanceId ?? "", model: model ?? "" },
        runtimeMode: parsed.runtimeMode,
        ...(parentThreadId ? { parentThreadId } : {}),
        workspace: flags.worktree
          ? { type: "worktree", path: worktreeInfo?.path, branch: worktreeInfo?.branch }
          : { type: "local", ...(values.branch ? { branch: values.branch, base: values.base } : {}) },
        prompt: reviewer && parsed.promptText ? withReviewLoop(parsed.promptText) : (parsed.promptText ?? ""),
        attachments: attachmentSpecs,
        ...(flags["remote-control"] ? { remoteControl: true } : {}),
        dryRun: true,
        workspaceResolved,
        runtimeValid: parsed.runtimeValid,
      });
      if (launched?.warnings?.length) warnings.push(...launched.warnings);
    } catch (e) {
      if (Array.isArray(e?.problems) && e.problems.length) {
        for (const p of e.problems) problems.push(makeProblem(p.check ?? "backend", p.error, p.fix ?? defaultWorktreeFix(e), { code: p.code, worktreePath: p.worktreePath }));
      } else {
        problems.push(makeProblem(classifyWorktreeCheck(e), redactedError(e), defaultWorktreeFix(e), { code: e.code, worktreePath: e.worktreePath }));
      }
    }
  }

  if (problems.length) {
    return dryRunFailure(problems, warnings);
  }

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
    ...(picked && effort ? { effort } : {}),
    ...(picked
      ? {
          pick: {
            difficulty: picked.difficulty,
            instance: picked.instance,
            model: picked.model,
            ...(picked.effort ? { effort: picked.effort } : {}),
            reason: picked.reason,
            ...(picked.forced ? { forced: true } : {}),
            ...(picked.fallback ? { fallback: true } : {}),
            runnerUp: picked.runnerUp,
          },
        }
      : {}),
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
    ...(attachmentSpecs.length ? { attachments: summarizeAttachments(attachmentSpecs) } : {}),
    runtimeMode: launched?.runtimeMode ?? parsed.runtimeMode ?? FALLBACK_RUNTIME_MODE,
    runtimeFrom: launched?.runtimeFrom ?? (parsed.runtimeMode ? "flag" : "default"),
    ...(warnings.length ? { warnings } : {}),
  };
}
