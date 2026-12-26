import { firstToggle } from "../../model-toggles.js";
import { existsSync } from "node:fs";
import { validateAttachmentInputs } from "../../attachment-download.js";
import { openThreadWorker, selectBackend } from "../../backend/index.js";
import { redactedError } from "../../redact.js";
import { organizeThread } from "../../sessions/thread-actions.js";
import { parseCommandKey, readKey } from "../../state/command-keys.js";
import { findSession } from "../../state/session-registry.js";
import { assertBotMaySendInto, DESPITE_TAKEOVER_FLAG } from "../../state/thread-access.js";
import { getThread } from "../../state/thread-store.js";
import { setWorktreeSkipLfs } from "../../state/worktree-options.js";
import { isAutoModel, validateAutoLaunchOptions } from "../../usage/pick-config.js";
import { parseReviewFlag } from "../../usage/review.js";
import { checkPullRequestExists } from "../../worktree/pr-checks.js";
import { repoCandidates } from "../../worktree/recreate.js";
import { ensureThreadWorktree, projectRoot } from "../../worktree/thread-worktree.js";
import { prNumber, readPromptForCommand } from "../flag-values.js";
import { makeProblem } from "../launch/check.js";
import { launchContext } from "../launch/pipeline.js";
import { problem } from "../launch/result.js";
import { holdBeforeSettle } from "./hold-check.js";
import { prOf, REFUSALS, reusedFrom, reuseFinished, sameWorktree, workspaceKind } from "./workspace.js";

/**
 * `next`'s own stage, run before the launch stages (lib/cli/launch/stages/, which lib/cli/commands/next.js runs after
 * it): the finished thread found, the next thread's launch flags made from the command's and the finished thread's
 * (its project, instance, model and worktree: lib/cli/next/workspace.js), and with a new branch the finished thread
 * settled first, so its worktree is free to reuse. Its patch is a launch's context for those flags
 * (lib/cli/launch/pipeline.js launchContext). What the command needs once the launch is done is set on the context as
 * `next` first (handOff), so that making the launch's context counts as part of the launch, as when next called it.
 */

const REQUIRED = "next requires --bot <id> and --thread <the finished thread's id>";
const NOT_MINE = (threadId) => `Thread "${threadId}" is not one of this bot's threads`;
const isMine = (rec, bot) => Boolean(rec) && rec.bot.toLowerCase() === String(bot).toLowerCase();

/**
 * The launch's context for its flags, once what next needs after the launch is on `ctx.next`: a failure making it (the
 * launch's worker) is the launch's, reported (`next --dry-run`) or noted as after a settle like the launch's own.
 */
function handOff(ctx, next, { values, flags, lists }, launchDeps) {
  ctx.next = next;
  return launchContext({ values, flags, lists }, ctx.downloads, launchDeps);
}

/** The command's flags as the launch's: `--thread` and next's own `--despite-takeover` taken off (launch would refuse them). */
function launchFlags(values, flags, extraValues, extraFlags) {
  const v = { ...values, ...extraValues };
  delete v.thread;
  const f = { ...flags, ...extraFlags };
  delete f[DESPITE_TAKEOVER_FLAG];
  return { v, f };
}

/**
 * The finished thread's workspace for a real next. With a new branch, what launch would refuse only after the settle
 * this path does first (a --pr with --base, a --pr that isn't on the remote, an --attach that can't be used) is refused
 * now. A gone worktree is made again first on its own branch, unless the user has taken the thread over or launch
 * needs to check the request against an existing key.
 */
async function workspaceFor({ bot, v, f, lists, rec, threadId, worker, keyEntry, guard, deps }) {
  const gone = rec.worktreePath && !(deps.existsSync ?? existsSync)(rec.worktreePath);
  const kind = workspaceKind(v, f, rec);
  if (kind) f.worktree = true;
  if (kind === "prepared") {
    if (prOf(v) !== null && v.base !== undefined) {
      throw new Error(`use only one of --pr or --base: the pull request's head is the worktree's base (drop --base to start from #${prOf(v)}'s head)`);
    }
    // Its folder gone: the repository it was a worktree of serves as well.
    const repo = gone ? repoCandidates(rec.worktreePath, [await projectRoot(worker, rec.projectId)], deps)[0] : rec.worktreePath;
    if (!repo) throw new Error(REFUSALS.noRepository(threadId, rec.worktreePath).error);
    v["repo-path"] = repo;
    if (prOf(v) !== null && !keyEntry) (deps.checkPullRequest ?? checkPullRequestExists)(repo, prNumber(v.pr, "next --pr"));
    validateAttachmentInputs(lists?.attach);
    return { newBranch: true, workspace: reusedFrom(v, rec), worktreeRecreated: null };
  }
  if (kind !== "same") return { newBranch: false, workspace: null, worktreeRecreated: null };
  if (!rec.branch) throw new Error(REFUSALS.noBranch(threadId).error);
  if (v.base !== undefined) throw new Error(REFUSALS.baseWithoutBranch().error);
  let worktreeRecreated = null;
  if (gone && !keyEntry) {
    guard();
    worktreeRecreated = await (deps.ensureThreadWorktree ?? ensureThreadWorktree)(worker, rec, { ...deps, skipLfs: Boolean(f["skip-lfs"]) });
    // With or without LFS content, as asked: its record says which, so the launch reports it rightly.
    if (worktreeRecreated) (deps.setWorktreeSkipLfs ?? setWorktreeSkipLfs)(bot, worktreeRecreated.path, Boolean(f["skip-lfs"]));
  }
  return { newBranch: false, workspace: sameWorktree(v, rec), worktreeRecreated };
}

/**
 * A real next: the finished thread found and checked, the launch flags made, `--model auto` and the usage floor looked
 * at before any settle (lib/cli/next/hold-check.js), and with a new branch the thread settled first. A finished thread
 * the user has taken over is refused (code session-taken-over) when the command starts and right before each step
 * that would touch it, unless `--despite-takeover`; a retry of a `--key` whose launch went through is not refused (it
 * replays, nothing new goes out).
 */
async function resolveFinished(ctx) {
  const { values, flags, lists, deps } = ctx;
  const bot = values.bot;
  if (!bot || !values.thread) throw new Error(REQUIRED);
  if (!values.title?.trim() || (!values.prompt && !values["prompt-file"])) throw new Error("next requires --title and --prompt or --prompt-file (the next thread's)");
  const { threadId, worker } = await (deps.resolveThread ?? openThreadWorker)(values.thread, { bot });
  const rec = (deps.getThread ?? getThread)(threadId);
  if (!isMine(rec, bot)) throw new Error(NOT_MINE(threadId));
  const takeoverGuard = { force: Boolean(flags[DESPITE_TAKEOVER_FLAG]), command: "next" };
  // Only a key a launch finished under replays: another command's key is checked as usual, and a launch whose intent
  // differs is refused by launch (command-key-reused) before anything is made.
  const keyEntry = values.key !== undefined ? (deps.readKey ?? readKey)(bot, parseCommandKey(values.key), { forClaim: true }) : null;
  const replaying = keyEntry?.command === "launch" && Boolean(keyEntry.result);
  const guard = () => assertBotMaySendInto(threadId, takeoverGuard);
  if (!replaying) guard();
  // Read now, before anything is settled: a prompt that can't be read fails the command with nothing changed.
  const { v, f } = launchFlags(values, flags, { prompt: readPromptForCommand(values, "next") });
  delete v["prompt-file"];
  // A bad --review is launch's to refuse, but a new --branch or --pr settles first: refused now, nothing settled.
  parseReviewFlag(v.review);
  const autoModel = isAutoModel(v.model);
  // `--model auto` flags checked before settling anything (a bad --difficulty or --long --short leaves the thread as it was).
  const autoDifficulty = autoModel
    ? validateAutoLaunchOptions({ difficulty: v.difficulty, role: v.role, minSession: v["min-session"], long: Boolean(f.long), short: Boolean(f.short), settings: deps.settings }).difficulty
    : null;
  // Launch runs on the selected backend: the finished thread's project, instance and model only mean something there.
  const notes = reuseFinished(v, rec, { threadId, selected: deps.selectedBackend ?? selectBackend().name });
  const holdArgs = { bot, v, f, autoModel, autoDifficulty, deps };
  const togglePreflight = firstToggle(f) && !keyEntry ? await holdBeforeSettle({ ...holdArgs, newBranch: workspaceKind(v, f, rec) === "prepared" }) : null;
  const { newBranch, workspace, worktreeRecreated } = await workspaceFor({ bot, v, f, lists, rec, threadId, worker, keyEntry, guard, deps });
  const { prepicked, willHold } = keyEntry ? {} : (togglePreflight ?? await holdBeforeSettle({ ...holdArgs, newBranch }));
  const settle = () => {
    // At the time of the settle: the user may have taken the thread over since the command started.
    guard();
    return (deps.organizeThread ?? organizeThread)({ bot, thread: threadId, action: "settle" }, deps);
  };
  // If a key already exists, launch checks the digest before finishNext can settle after a confirmed replay.
  const settled = newBranch && !keyEntry && !willHold ? await settle() : null;
  // The launch may reuse the finished thread's worktree: not while the user has it (nothing is settled yet, or the
  // settle just above checked it).
  if (!settled && !replaying) guard();
  // A pick made before the settle goes into launch (its usage-floor stage), not made again.
  const launchDeps = prepicked ? { prepicked } : undefined;
  return handOff(ctx, { threadId, settled, settle, notes, workspace, worktreeRecreated, launchDeps }, { values: v, flags: f, lists }, launchDeps);
}

async function run(ctx) {
  try {
    return await resolveFinished(ctx);
  } catch (e) {
    return problem(e);
  }
}

/** The finished thread in a dry run: found, the bot's, and not taken over, or the problems why not. */
async function dryRunFinished({ values, flags, deps }, problems) {
  const bot = values.bot;
  let threadId = null;
  let worker = null;
  let rec = null;
  try {
    const resolved = await (deps.resolveThread ?? openThreadWorker)(values.thread, { bot, dryRun: true });
    threadId = resolved.threadId;
    worker = resolved.worker;
    rec = (deps.getThread ?? getThread)(threadId);
    if (!isMine(rec, bot)) {
      problems.push(makeProblem("thread", NOT_MINE(threadId), `Pass a thread id launched by bot ${bot} (check "threads --bot ${bot}").`));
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
  return { threadId, worker, rec };
}

/**
 * The finished thread's workspace in a dry run: what workspaceFor would use, nothing made again (a gone worktree's
 * remaking is only checked: `precheckedWorktree`, or `recreateFailed` with its problem), its refusals as problems.
 * `skipBaseConflict`: the --base problem is next's, so launch is not asked about it again.
 */
async function dryRunWorkspace({ v, f, rec, threadId, worker, deps }, problems) {
  const gone = rec.worktreePath && !(deps.existsSync ?? existsSync)(rec.worktreePath);
  const kind = workspaceKind(v, f, rec);
  if (kind) f.worktree = true;
  if (kind === "prepared") {
    const root = gone ? await projectRoot(worker, rec.projectId).catch(() => null) : null;
    const repo = gone ? repoCandidates(rec.worktreePath, [root], deps)[0] : rec.worktreePath;
    if (!repo) {
      const { error, fix } = REFUSALS.noRepository(threadId, rec.worktreePath);
      problems.push(makeProblem("worktree", error, fix));
      return { newBranch: true, workspace: null };
    }
    v["repo-path"] = repo;
    return { newBranch: true, workspace: reusedFrom(v, rec) };
  }
  if (kind !== "same") return { newBranch: false, workspace: null };
  const refuse = (check, { error, fix }) => problems.push(makeProblem(check, error, fix));
  if (!rec.branch) refuse("branch", REFUSALS.noBranch(threadId));
  const skipBaseConflict = v.base !== undefined;
  if (skipBaseConflict) refuse("flags", REFUSALS.baseWithoutBranch());
  if (!rec.branch) return { newBranch: false, workspace: null, skipBaseConflict };
  const workspace = sameWorktree(v, rec);
  if (!gone || !worker) return { newBranch: false, workspace, skipBaseConflict };
  try {
    const precheckedWorktree = await (deps.ensureThreadWorktree ?? ensureThreadWorktree)(worker, rec, { ...deps, dryRun: true });
    return { newBranch: false, workspace, skipBaseConflict, precheckedWorktree };
  } catch (e) {
    problems.push(makeProblem("worktree", redactedError(e), e.hint ?? "Pass --worktree --repo-path <repo> --branch <name>.", { code: e.code, worktreePath: e.worktreePath }));
    return { newBranch: false, workspace, skipBaseConflict, recreateFailed: true };
  }
}

/** Whether the settle a new branch does first could go ahead (on T3, a live blocking approval or question stops it). */
async function dryRunSettle(worker, threadId, problems) {
  if (!worker?.supports?.("organize")) return;
  try {
    await worker.organize.settle(threadId, { dryRun: true });
  } catch (e) {
    // A transport error (T3's socket unavailable) is not reported; a blocking request or an auth error is.
    if (/can't be settled|waiting on|provider-session-gone|auth-required/i.test(`${e?.code ?? ""} ${e?.message ?? ""}`)) {
      const fix = e?.code === "provider-session-gone" ? `Archive thread ${threadId} instead.` : `Answer or approve the pending request on thread ${threadId} before running next.`;
      problems.push(makeProblem("settle", redactedError(e), fix, { code: e.code }));
    }
  }
}

/**
 * `next --dry-run`: the finished thread and the launch flags made from it checked without settling, remaking or
 * launching, every problem collected (`next.problems`); the launch stages' dry runs then check the launch, told what
 * next would have done first (`releaseThreadId`: the thread a new branch settles first; `precheckedWorktree`: a gone
 * worktree next would make again; `skipWorktreeRecreate`: one it can't, already reported).
 */
async function dryRun(ctx) {
  const { values, flags, lists, deps } = ctx;
  const problems = [];
  const notes = [];
  const bot = values.bot;
  if (!bot || !values.thread) problems.push(makeProblem("required", REQUIRED, "Pass both --bot <agent id> and --thread <finished thread id>."));
  const { threadId, worker, rec } = bot && values.thread ? await dryRunFinished({ values, flags, deps }, problems) : { threadId: null, worker: null, rec: null };
  const { v, f } = launchFlags(values, flags, {}, { "dry-run": true });
  let plan = { newBranch: false, workspace: null };
  if (rec) {
    notes.push(...reuseFinished(v, rec, { threadId, selected: deps.selectedBackend ?? selectBackend().name }));
    plan = await dryRunWorkspace({ v, f, rec, threadId, worker, deps }, problems);
    if (plan.newBranch) await dryRunSettle(worker, threadId, problems);
  }
  // The --base problem next already explained (--base isn't allowed here), not reported by launch again.
  const launchValues = plan.skipBaseConflict ? (({ base: _b, ...rest }) => rest)(v) : v;
  const launchDeps = {
    ...(plan.newBranch ? { releaseThreadId: threadId } : {}),
    ...(plan.precheckedWorktree ? { precheckedWorktree: plan.precheckedWorktree } : {}),
    ...(plan.recreateFailed ? { skipWorktreeRecreate: true } : {}),
  };
  const wouldSettle = rec ? { threadId, when: plan.newBranch ? "before-launch" : "after-launch" } : null;
  return handOff(ctx, { threadId, problems, notes, wouldSettle, workspace: plan.workspace, launchDeps }, { values: launchValues, flags: f, lists }, launchDeps);
}

export const stage = { name: "resolve", run, dryRun };
