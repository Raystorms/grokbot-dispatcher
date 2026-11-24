import { existsSync } from "node:fs";
import { openThreadWorker, selectBackend } from "../../backend/index.js";
import { recordBackend } from "../../backend/default.js";
import { redactedError } from "../../redact.js";
import { organizeThread } from "../../sessions/thread-actions.js";
import { getThread } from "../../state/thread-store.js";
import { assertBotMaySendInto, DESPITE_TAKEOVER_FLAG } from "../../state/thread-access.js";
import { findSession } from "../../state/session-registry.js";
import { ensureThreadWorktree, projectRoot } from "../../worktree/thread-worktree.js";
import { repoCandidates } from "../../worktree/recreate.js";
import * as launch from "./launch.js";
import { prNumber, readPromptForCommand } from "../flag-values.js";
import { validateAttachmentInputs } from "../../attachment-download.js";
import { checkPullRequestExists } from "../../worktree/pr-checks.js";
import { parseReviewFlag } from "../../usage/review.js";
import { setWorktreeSkipLfs } from "../../state/worktree-options.js";
import { workerFor } from "../helpers.js";
import { parseCommandKey, readKey } from "../../state/command-keys.js";
import { isAutoModel, parseMinSession, resolvePickConfig, validateAutoLaunchOptions } from "../../usage/pick-config.js";
import { resolveAutoPick } from "../../usage/pick.js";
import { checkExplicitLaunchFloor } from "../../usage/launch-gate.js";
import { parsePauseAt, pauseOn, resolvePauseThresholds } from "../../usage/pause/policy.js";
import { readNotifyConfig } from "../../state/notify-config.js";
import { readSettings } from "../../state/settings.js";
import { dryRunFailure, makeProblem } from "../launch-check.js";
import { launchNoPause, NO_PAUSE } from "../thread-pause.js";

/** `--pr <n>` as given, without a leading `#` (launch checks it). */
const prOf = (v) => (v.pr === undefined ? null : String(v.pr).trim().replace(/^#/, ""));

/**
 * Whether the next thread's worktree is prepared by launch from the finished thread's repository (settled first so its
 * worktree is free) rather than taken as it is: a `--branch` other than the finished thread's, or a `--pr` (whose head
 * the worktree is based on; with no `--branch`, launch's own `pr-<n>`, the finished thread's when it worked on that PR).
 */
function preparesWorktree(v, rec) {
  return Boolean(v.branch && v.branch !== rec.branch) || prOf(v) !== null;
}

/** The `reused` block of a next whose worktree launch prepares (preparesWorktree). */
function reusedFrom(v, rec) {
  const pr = prOf(v);
  const branch = v.branch ?? (pr !== null ? `pr-${pr}` : null);
  return { from: rec.worktreePath, branch, newBranch: branch !== rec.branch, ...(pr !== null ? { pr: /^\d+$/.test(pr) ? Number(pr) : pr } : {}) };
}

/**
 * `next --bot <id> --thread <finished id> --title <text> (--prompt <text> | --prompt-file <path>) [launch flags...] [--dry-run]`:
 * settle a finished thread and launch the next one in one call. Left out, the project, instance and model are the
 * finished thread's, and so is the workspace: its worktree and branch, or with a different `--branch` or a `--pr`, that
 * branch in a worktree of the same repository (the finished thread is settled first, so its worktree is free to reuse;
 * preparesWorktree). `--attach` goes to the launch. Any
 * workspace flag of its own (`--local`, `--worktree`, `--repo-path`, `--worktree-path`) is launch's as given.
 * The launch goes first otherwise, so a launch that fails leaves the finished thread as it was. A finished thread's
 * worktree folder that is gone is made again on its branch first (`worktreeRecreated`); with a new branch only its
 * repository is needed, so it is not. With `--dry-run`, nothing is settled, recreated, or launched.
 * A finished thread the user has taken over is refused (code session-taken-over, lib/state/thread-access.js): next
 * would settle it and launch into its worktree under them. Checked when the command starts and again right before
 * each of those steps; `--despite-takeover` goes ahead anyway.
 */
export async function run(parsed, _cmd, deps = {}) {
  const { values, flags, lists } = parsed;
  const bot = values.bot;
  const dryRun = Boolean(flags["dry-run"]);

  if (dryRun) return nextDryRun({ values, flags, lists }, deps);

  if (!bot || !values.thread) throw new Error("next requires --bot <id> and --thread <the finished thread's id>");
  if (!values.title?.trim() || (!values.prompt && !values["prompt-file"])) throw new Error("next requires --title and --prompt or --prompt-file (the next thread's)");
  const { threadId, worker } = await (deps.resolveThread ?? openThreadWorker)(values.thread, { bot });
  const rec = (deps.getThread ?? getThread)(threadId);
  if (!rec || rec.bot.toLowerCase() !== String(bot).toLowerCase()) throw new Error(`Thread "${threadId}" is not one of this bot's threads`);
  const takeoverGuard = { force: Boolean(flags[DESPITE_TAKEOVER_FLAG]), command: "next" };
  // A retry of a `--key` whose launch went through replays it (launch does, before preparing any worktree), taken over
  // since or not: nothing new goes out. Only a key a launch finished under: another command's key is checked as usual,
  // and a launch whose intent differs is refused by launch (command-key-reused) before anything is made.
  const keyEntry = values.key !== undefined ? (deps.readKey ?? readKey)(bot, parseCommandKey(values.key)) : null;
  const replaying = keyEntry?.command === "launch" && Boolean(keyEntry.result);
  const guard = () => assertBotMaySendInto(threadId, takeoverGuard);
  if (!replaying) guard();

  // Read now, before anything is settled: a prompt that can't be read fails the command with nothing changed.
  const v = { ...values, prompt: readPromptForCommand(values, "next") };
  delete v["prompt-file"];
  delete v.thread;
  const f = { ...flags };
  // next's own: launch takes no such flag (its unknown-flag check would refuse it).
  delete f[DESPITE_TAKEOVER_FLAG];
  // A bad --review is launch's to refuse, but a new --branch or --pr settles first: refused now, nothing settled.
  parseReviewFlag(v.review);
  const autoModel = isAutoModel(v.model);
  let autoDifficulty = null;
  // Check `--model auto` flags before settling anything (a bad --difficulty or --long --short leaves the thread as it was).
  if (autoModel) {
    autoDifficulty = validateAutoLaunchOptions({
      difficulty: v.difficulty,
      role: v.role,
      minSession: v["min-session"],
      long: Boolean(f.long),
      short: Boolean(f.short),
      settings: deps.settings,
    }).difficulty;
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
    if (preparesWorktree(v, rec)) {
      // Refused by launch, but only after the settle this path does first: refused here, with nothing settled.
      if (prOf(v) !== null && v.base !== undefined) {
        throw new Error(`use only one of --pr or --base: the pull request's head is the worktree's base (drop --base to start from #${prOf(v)}'s head)`);
      }
      newBranch = true;
      // Its folder gone: the repository it was a worktree of serves as well.
      const repo = gone ? repoCandidates(rec.worktreePath, [await projectRoot(worker, rec.projectId)], deps)[0] : rec.worktreePath;
      if (!repo) throw new Error(`Thread ${threadId}'s worktree ${rec.worktreePath} is gone and no repository it belongs to was found: pass --repo-path <repo>`);
      v["repo-path"] = repo;
      // The settle comes first on this path: what launch would refuse only after it (a bad --pr, one that isn't on the
      // remote, an --attach that can't be used) is refused now, with nothing settled.
      if (prOf(v) !== null && !replaying) (deps.checkPullRequest ?? checkPullRequestExists)(repo, prNumber(v.pr, "next --pr"));
      validateAttachmentInputs(lists?.attach);
      workspace = reusedFrom(v, rec);
    } else {
      if (!rec.branch) throw new Error(`Thread ${threadId} has no recorded branch: pass --branch <name> (or a workspace flag)`);
      if (v.base !== undefined) throw new Error("--base needs a new --branch: the finished thread's branch is used as it is");
      // Nothing is made again under a user who took the thread over meanwhile, nor for a launch that replays.
      if (gone && !replaying) {
        guard();
        worktreeRecreated = await (deps.ensureThreadWorktree ?? ensureThreadWorktree)(worker, rec, { ...deps, skipLfs: Boolean(f["skip-lfs"]) });
        // With or without LFS content, as asked: its record says which, so the launch reports it rightly.
        if (worktreeRecreated) (deps.setWorktreeSkipLfs ?? setWorktreeSkipLfs)(bot, worktreeRecreated.path, Boolean(f["skip-lfs"]));
      }
      v["worktree-path"] = rec.worktreePath;
      v.branch = rec.branch;
      workspace = { worktreePath: rec.worktreePath, branch: rec.branch };
    }
  }
  const keepTakenOver = (e) => {
    if (e?.code === "session-taken-over") return null;
    throw e;
  };
  const settle = () => {
    // At the time of the settle: the user may have taken the thread over since the command started.
    guard();
    return (deps.organizeThread ?? organizeThread)({ bot, thread: threadId, action: "settle" }, deps);
  };

  // When a new --branch settles the finished thread first, resolve `--model auto` before settling so a
  // usage/config failure leaves the finished thread untouched, and pass that selection into launch.
  // If all candidates are below floor (and not --force), skip settling first so launch can hold it cleanly.
  // Skip pre-pick on a retry of a known --key so launch can replay the stored result even if usage shifted.
  let prepicked = null;
  let willHold = false;
  const existingKey = v.key !== undefined ? (deps.readKey ?? readKey)(bot, parseCommandKey(v.key)) : null;
  const retryingKey = Boolean(existingKey);
  if (existingKey?.result?.held) willHold = true;
  if (autoModel && newBranch && !retryingKey) {
    const launchWorker = deps.launchWorker ?? (deps.pickAuto ? null : workerFor(bot));
    try {
      prepicked = await (deps.pickAuto
        ? deps.pickAuto({ difficulty: autoDifficulty, minSession: v["min-session"], long: Boolean(f.long), short: Boolean(f.short), instance: v.instance, force: Boolean(f.force) })
        : resolveAutoPick(launchWorker, {
            difficulty: autoDifficulty,
            minSession: v["min-session"],
            long: Boolean(f.long),
            short: Boolean(f.short),
            instance: v.instance,
            force: Boolean(f.force),
            now: deps.now,
            settings: deps.settings,
          }));
    } catch (e) {
      if (!f.force && e?.code === "no-eligible-candidate" && e.details?.belowFloor?.length) {
        willHold = true;
      } else {
        throw e;
      }
    }
    if (prepicked) {
      // Validate the picked model/effort before settling the old thread so a stale override never settles and fails.
      const validate = deps.validateModel ?? (launchWorker?.models?.validate ? (args) => launchWorker.models.validate(args) : null);
      if (validate) {
        await validate({
          instanceId: v.instance ?? prepicked.instance,
          model: prepicked.model,
          effort: v.effort ?? prepicked.effort,
        });
      }
    }
  } else if (!autoModel && newBranch && !retryingKey && !f.force && v.model) {
    // Explicit model on a new --branch: check if it will be held for low usage before settling the old thread.
    if (deps.checkExplicitFloor) {
      const check = await deps.checkExplicitFloor({ instanceId: v.instance, model: v.model });
      if (check && !check.ok) willHold = true;
    } else {
      const launchWorker = deps.launchWorker ?? workerFor(bot);
      if (launchWorker?.supports?.("usage")) {
        const settings = deps.settings ?? readSettings();
        const notifyConfig = deps.readNotifyConfig ? deps.readNotifyConfig() : readNotifyConfig();
        const own = launchNoPause(v, f)
          ? { ...NO_PAUSE }
          : {
              ...(v["pause-at"] !== undefined ? { pauseAt: parsePauseAt(v["pause-at"]) } : {}),
              ...(v["pause-at-weekly"] !== undefined ? { pauseAtWeekly: parsePauseAt(v["pause-at-weekly"], "--pause-at-weekly") } : {}),
            };
        const effectivePause = resolvePauseThresholds({ bot, ...own }, notifyConfig, settings);
        const explicitMinSession = v["min-session"] !== undefined ? parseMinSession(v["min-session"]) : null;
        if (pauseOn(effectivePause) || explicitMinSession !== null) {
          let summary = null;
          try {
            summary = await launchWorker.usage.read();
          } catch {
            summary = null;
          }
          if (summary) {
            const check = checkExplicitLaunchFloor({
              accounts: summary.accounts ?? [],
              instanceId: v.instance ?? launchWorker.backend,
              model: v.model,
              floor: effectivePause,
              minSession: explicitMinSession,
              nowMs: deps.now ? deps.now() : Date.now(),
              config: resolvePickConfig(settings),
            });
            if (!check.ok) willHold = true;
          }
        }
      }
    }
  }

  let settled = null;
  // On a replayed key, a thread taken over since stays as it is (warned below), and the launch still replays.
  if (newBranch && !willHold) settled = replaying ? await settle().catch(keepTakenOver) : await settle();
  let launched;
  try {
    // The launch may reuse the finished thread's worktree: not while the user has it (nothing is settled yet, or the
    // settle just above checked it).
    if (!settled && !replaying) guard();
    const launchDeps = prepicked ? { prepicked } : undefined;
    launched = await (deps.launch ?? launch.run)({ positional: ["launch"], values: v, flags: f, lists }, "launch", launchDeps);
  } catch (e) {
    if (settled) e.message = `${e.message} (thread ${threadId} was settled before the launch)`;
    throw e;
  }
  const warnings = [...(launched.warnings ?? []), ...notes];
  // Never settle the finished thread while its successor is still held/queued.
  if (!settled && !launched?.held) {
    try {
      settled = await settle();
    } catch (e) {
      // Taken over during the launch: left as it is for the user (handback, then settle it).
      warnings.push(
        e?.code === "session-taken-over"
          ? `launched, but the user has taken thread ${threadId} over, so it was not settled: settle it after handback`
          : `launched, but thread ${threadId} could not be settled: ${redactedError(e)}`,
      );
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

/** Dry-run for `next`: validates the finished thread and all launch checks without settling, recreating, or launching. */
async function nextDryRun({ values, flags, lists }, deps) {
  const bot = values.bot;
  const problems = [];
  const notes = [];

  if (!bot || !values.thread) {
    problems.push(makeProblem("required", "next requires --bot <id> and --thread <the finished thread's id>", "Pass both --bot <agent id> and --thread <finished thread id>."));
  }

  let threadId = null;
  let worker = null;
  let rec = null;
  if (bot && values.thread) {
    try {
      const resolved = await (deps.resolveThread ?? openThreadWorker)(values.thread, { bot, dryRun: true });
      threadId = resolved.threadId;
      worker = resolved.worker;
      rec = (deps.getThread ?? getThread)(threadId);
      if (!rec || rec.bot.toLowerCase() !== String(bot).toLowerCase()) {
        problems.push(makeProblem("thread", `Thread "${threadId}" is not one of this bot's threads`, `Pass a thread id launched by bot ${bot} (check "threads --bot ${bot}").`));
        rec = null;
      } else {
        try {
          assertBotMaySendInto(threadId, { force: Boolean(flags[DESPITE_TAKEOVER_FLAG]), command: "next" });
        } catch (e) {
          if (e?.code !== "session-taken-over") throw e;
          const orForce = findSession(threadId) ? "" : `, or pass --${DESPITE_TAKEOVER_FLAG} (T3 only)`;
          problems.push(makeProblem("takeover", e.message, `Wait until the user gives thread ${threadId} back and run handback${orForce}.`, { code: e.code }));
        }
      }
    } catch (e) {
      problems.push(makeProblem("thread", redactedError(e), "Pass a valid finished thread id (full id or unique prefix).", { code: e.code }));
    }
  }

  const v = { ...values };
  delete v.thread;
  const f = { ...flags, "dry-run": true };
  delete f[DESPITE_TAKEOVER_FLAG];
  let newBranch = false;
  let workspace = null;
  let skipBaseConflict = false;
  let precheckedWorktree = null;
  let recreateFailed = false;

  if (rec) {
    const selected = deps.selectedBackend ?? selectBackend().name;
    if (recordBackend(rec) === selected) {
      v.project ??= rec.projectId ?? undefined;
      // As the real next: with `--model auto` and no --instance, the pick chooses the instance.
      if (!isAutoModel(v.model)) v.instance ??= rec.instanceId ?? undefined;
      v.model ??= rec.model ?? undefined;
    } else {
      notes.push(`thread ${threadId} ran on the ${recordBackend(rec)} backend and the next one launches on ${selected}: its project, instance and model were not reused`);
    }
    for (const k of ["project", "instance", "model"]) if (v[k] === undefined) delete v[k];
    const ownWorkspace = f.local || f.worktree || v["repo-path"] || v["worktree-path"];
    const gone = rec.worktreePath && !(deps.existsSync ?? existsSync)(rec.worktreePath);
    if (!ownWorkspace && rec.worktreePath) {
      f.worktree = true;
      if (preparesWorktree(v, rec)) {
        newBranch = true;
        const root = gone ? await projectRoot(worker, rec.projectId).catch(() => null) : null;
        const repo = gone ? repoCandidates(rec.worktreePath, [root], deps)[0] : rec.worktreePath;
        if (!repo) {
          problems.push(makeProblem("worktree", `Thread ${threadId}'s worktree ${rec.worktreePath} is gone and no repository it belongs to was found: pass --repo-path <repo>`, "Pass --repo-path <repository folder>."));
        } else {
          v["repo-path"] = repo;
          workspace = reusedFrom(v, rec);
        }
      } else {
        if (!rec.branch) {
          problems.push(makeProblem("branch", `Thread ${threadId} has no recorded branch: pass --branch <name> (or a workspace flag)`, "Pass --branch <name>, or pass --local or --worktree --repo-path <repo>."));
        }
        if (v.base !== undefined) {
          problems.push(makeProblem("flags", "--base needs a new --branch: the finished thread's branch is used as it is", "Drop --base to stay on the finished thread's branch, or pass a new --branch <name>."));
          skipBaseConflict = true;
        }
        if (rec.branch) {
          v["worktree-path"] = rec.worktreePath;
          v.branch = rec.branch;
          workspace = { worktreePath: rec.worktreePath, branch: rec.branch };
          if (gone && worker) {
            try {
              precheckedWorktree = await (deps.ensureThreadWorktree ?? ensureThreadWorktree)(worker, rec, { ...deps, dryRun: true });
            } catch (e) {
              recreateFailed = true;
              problems.push(makeProblem("worktree", redactedError(e), e.hint ?? "Pass --worktree --repo-path <repo> --branch <name>.", { code: e.code, worktreePath: e.worktreePath }));
            }
          }
        }
      }
    }
    // Check whether pre-launch settlement can proceed (e.g. a live blocking approval/question on T3).
    if (newBranch && worker?.supports?.("organize")) {
      try {
        await worker.organize.settle(threadId, { dryRun: true });
      } catch (e) {
        // Ignore transport errors when checking projection if T3 WS is unavailable; report blocking-request or auth errors.
        if (/can't be settled|waiting on|provider-session-gone|auth-required/i.test(`${e?.code ?? ""} ${e?.message ?? ""}`)) {
          problems.push(makeProblem("settle", redactedError(e), e?.code === "provider-session-gone" ? `Archive thread ${threadId} instead.` : `Answer or approve the pending request on thread ${threadId} before running next.`, { code: e.code }));
        }
      }
    }
  }

  // Avoid duplicating the --base + --worktree-path problem when `next` already explained why --base isn't allowed here.
  const launchValues = skipBaseConflict ? (({ base: _b, ...rest }) => rest)(v) : v;
  let launched;
  try {
    launched = await (deps.launch ?? launch.run)(
      { positional: ["launch"], values: launchValues, flags: f, lists },
      "launch",
      {
        ...(newBranch ? { releaseThreadId: threadId } : {}),
        ...(precheckedWorktree ? { precheckedWorktree } : {}),
        ...(recreateFailed ? { skipWorktreeRecreate: true } : {}),
      },
    );
  } catch (e) {
    problems.push(makeProblem("launch", redactedError(e), e.hint ?? "Fix the launch flags and try again.", { code: e.code }));
    launched = null;
  }

  const allProblems = [...problems, ...(Array.isArray(launched?.problems) ? launched.problems : [])];
  const warnings = [...(launched?.warnings ?? []), ...notes];
  const wouldSettle = rec ? { threadId, when: newBranch ? "before-launch" : "after-launch" } : null;

  if (allProblems.length || launched?.ok === false) {
    if (!allProblems.length && launched?.error) {
      allProblems.push(makeProblem("launch", launched.error, launched.hint ?? "Fix the launch flags and try again.", { code: launched.code }));
    }
    return dryRunFailure(allProblems, warnings, {
      ...(wouldSettle ? { wouldSettle } : {}),
      ...(workspace ? { reused: workspace } : {}),
    });
  }

  return {
    ...launched,
    ok: true,
    dryRun: true,
    ...(wouldSettle ? { wouldSettle } : {}),
    ...(workspace ? { reused: workspace } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
