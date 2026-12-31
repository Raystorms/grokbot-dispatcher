import { existsSync } from "node:fs";
import { expandHome } from "../../../paths.js";
import { setWorktreeSkipLfs, skipLfsByPath } from "../../../state/worktree-options.js";
import { listThreads } from "../../../state/thread-store.js";
import { assertWorktreeOnBranch } from "../../../worktree/git-runner.js";
import { pathsEqual } from "../../../fs-paths.js";
import { findProject } from "../../../projects-match.js";
import { lookupByPath } from "../../../worktree/plan.js";
import { checkWorktreeHasPullRequest } from "../../../worktree/pr-checks.js";
import { recreateMissingWorktree } from "../../../worktree/recreate.js";
import { projectRoot } from "../../../worktree/thread-worktree.js";
import { redactedError } from "../../../redact.js";
import { makeProblem, skipLfsUnusedWarning } from "../check.js";
import { checkoutOf } from "../checkout.js";
import { ambiguousWorkspace, backendConnectFix, classifyWorktreeCheck, defaultWorktreeFix, goneWorktreePrWarning } from "../dry-run.js";
import { problem } from "../result.js";
import { codedError } from "../../../coded-error.js";

/** Whether one of the bot's threads worked in `wtPath` (so a gone one may be made again from its project's folder). */
const threadWorkedIn = (bot, wtPath) => listThreads({ bot }).some((r) => r.worktreePath && pathsEqual(r.worktreePath, wtPath));

/** Whether `wtPath` was made again without its LFS content (its record says so). */
const recordedSkipLfs = (bot, wtPath) => Boolean(lookupByPath(skipLfsByPath(bot), wtPath));

/**
 * A --worktree-path that is gone, made again on its branch (lib/worktree/recreate.js): one git still has registered,
 * or one of the bot's threads worked in. Any other missing path (a typo) is never created. The project's folder is
 * only asked for a path a thread vouches for: otherwise the backend isn't asked anything yet.
 */
async function recreated({ bot, worker, project, values, flags }, wtPath) {
  if (existsSync(wtPath)) return null;
  const known = threadWorkedIn(bot, wtPath);
  let root = null;
  if (known) {
    await worker.connect();
    root = await projectRoot(worker, project);
  }
  const made = recreateMissingWorktree({ worktreePath: wtPath, branch: values.branch, candidates: root ? [root] : [], onlyRegistered: !known, skipLfs: Boolean(flags["skip-lfs"]) });
  // Made again with or without LFS content: its record says which (an old skip-LFS mark would be wrong now).
  if (made) setWorktreeSkipLfs(bot, made.path, Boolean(flags["skip-lfs"]));
  return made;
}

/** `--worktree-path` with `--branch`: made again if it is gone, else used as it is. */
async function givenWorktree(ctx) {
  const { bot, values, flags, parsed } = ctx;
  const { pr } = parsed;
  const wtPath = expandHome(values["worktree-path"]);
  const worktreeRecreated = await recreated(ctx, wtPath);
  // The backend records the branch with the thread, so the tree must really be on it; checked before it is asked anything.
  assertWorktreeOnBranch(wtPath, values.branch);
  // Used as it is: with --pr it must already have the pull request's head (worktree-not-on-pr otherwise).
  let prHead = null;
  try {
    prHead = pr !== null ? checkWorktreeHasPullRequest({ worktreePath: wtPath, pr }) : null;
  } catch (e) {
    // Made again just now, before the check: kept, and named.
    if (worktreeRecreated) e.message += ` (the worktree ${worktreeRecreated.path} was made again on ${worktreeRecreated.branch} before this check, and is kept)`;
    throw e;
  }
  const skipLfs = flags["skip-lfs"] ? Boolean(worktreeRecreated) || recordedSkipLfs(bot, wtPath) : false;
  return {
    worktreeInfo: { path: wtPath, branch: values.branch, ...(skipLfs ? { skipLfs } : {}) },
    worktreeRecreated,
    preparedWorktree: null,
    checkout: prHead ? { branch: values.branch, pr: { number: prHead.number, from: prHead.from, headSha: prHead.headSha } } : null,
    /** What using a --worktree-path as it is left out (a --skip-lfs it had no use for). */
    worktreeWarnings: flags["skip-lfs"] && !skipLfs ? [skipLfsUnusedWarning(wtPath)] : [],
  };
}

/** A worktree grokbot-dispatcher prepares from --repo-path (or the project's folder). */
async function preparedWorktree({ bot, worker, project, values, flags, parsed }) {
  const { pr } = parsed;
  await worker.connect();
  const repoPath = values["repo-path"] ?? (await projectRoot(worker, project));
  if (!repoPath) {
    throw codedError(`--worktree needs --repo-path: the project "${project}" has no folder the ${worker.backend} backend knows`, "worktree-missing", {
      hint: "Pass --repo-path <the repository's folder>.",
    });
  }
  const wt = await worker.worktrees.prepare({
    botId: bot,
    repoPath,
    branch: values.branch,
    base: values.base,
    ...(pr !== null ? { pr } : {}),
    skipLfs: Boolean(flags["skip-lfs"]),
  });
  const worktreeInfo = { path: wt.path, branch: wt.branch, skipLfs: Boolean(wt.skipLfs) };
  const checkout = checkoutOf(wt);
  if (wt.pr) checkout.pr = wt.pr;
  if (wt.upstream) checkout.upstream = wt.upstream;
  return {
    worktreeInfo,
    worktreeRecreated: wt.recreated ? { path: wt.path, branch: wt.branch, ...wt.recreated } : null,
    // Set once grokbot-dispatcher made or switched a worktree, so a failure before the thread exists names it.
    preparedWorktree: worktreeInfo,
    checkout,
    worktreeWarnings: [],
  };
}

/**
 * `--worktree`: the worktree the thread runs in. Its patch: `worktreeInfo` (its path, branch and skipLfs),
 * `worktreeRecreated` (a --worktree-path whose folder was gone, made again), `preparedWorktree` (one grokbot-dispatcher
 * prepared), `checkout` (what was done to the branch) and `worktreeWarnings`.
 */
async function run(ctx) {
  if (!ctx.flags.worktree) return { worktreeInfo: null, worktreeRecreated: null, preparedWorktree: null, checkout: null, worktreeWarnings: [] };
  try {
    return ctx.values["worktree-path"] && ctx.values.branch ? await givenWorktree(ctx) : await preparedWorktree(ctx);
  } catch (e) {
    ctx.keyFailed(e);
    return problem(e);
  }
}

/**
 * `--dry-run`: the backend connected and `--project` found among its projects (the worktree's repository may be the
 * project's folder; the `thread` stage's dry run needs both). Its patch: `connected`, `resolvedProject`.
 */
async function dryRunBackend({ worker, bot, project, found }) {
  let connected = false;
  let resolvedProject = null;
  try {
    await worker.connect();
    connected = true;
  } catch (e) {
    found.problems.push(makeProblem("backend", redactedError(e), backendConnectFix(worker.backend, e), { code: e.code }));
  }
  if (!connected || !project || !worker.supports("projects")) return { connected, resolvedProject };
  try {
    const projects = await worker.projects.list();
    resolvedProject = findProject(projects, project);
    if (!resolvedProject) {
      const sample = projects.slice(0, 8).map((p) => p.title || p.id).filter(Boolean);
      const fix = sample.length
        ? `Pass an existing --project (available: ${sample.join(", ")}; run "grokbot-dispatcher projects" for the full list, or register one with "project add").`
        : `Register the folder with "grokbot-dispatcher project add --bot ${bot ?? "<id>"} --path <folder>".`;
      found.problems.push(makeProblem("project", `Project not found for "${project}" (use id, title, or workspaceRoot)`, fix));
    }
  } catch (e) {
    found.problems.push(makeProblem("backend", redactedError(e), backendConnectFix(worker.backend, e), { code: e.code }));
  }
  return { connected, resolvedProject };
}

/** A gone `--worktree-path` in a dry run: what making it again would be (`wouldRecreate`), as `next` checked it or from here. */
function dryRunGoneWorktree({ bot, values, flags, parsed, deps, found }, wtPath, resolvedProject) {
  const skipLfs = Boolean(flags["skip-lfs"]);
  const recreating = ({ from, repoPath }) => {
    if (parsed.pr !== null) found.warnings.push(goneWorktreePrWarning(wtPath, parsed.pr));
    return {
      worktreeInfo: { path: wtPath, branch: values.branch, ...(skipLfs ? { skipLfs } : {}) },
      worktreePlan: { action: "recreate", reused: true, path: wtPath, branch: values.branch, wouldRecreate: { from, repoPath }, ...(skipLfs ? { skipLfs } : {}) },
    };
  };
  // next makes it again first, with --skip-lfs without LFS content.
  if (deps.precheckedWorktree) return recreating(deps.precheckedWorktree);
  // Already checked and reported by `next --dry-run` against the source thread's project.
  if (deps.skipWorktreeRecreate) return null;
  const known = bot ? threadWorkedIn(bot, wtPath) : false;
  const root = resolvedProject?.workspaceRoot ?? null;
  const made = recreateMissingWorktree({ worktreePath: wtPath, branch: values.branch, candidates: root ? [root] : [], onlyRegistered: !known, dryRun: true });
  if (made) return recreating(made);
  assertWorktreeOnBranch(wtPath, values.branch);
  return null;
}

/** A `--worktree-path` with `--branch` in a dry run: used as it is (its branch and any `--pr` head checked), or made again. */
function dryRunGivenWorktree(ctx, resolvedProject) {
  const { bot, values, flags, parsed, deps, found } = ctx;
  const wtPath = expandHome(values["worktree-path"]);
  if (!existsSync(wtPath)) return dryRunGoneWorktree(ctx, wtPath, resolvedProject);
  const skipLfs = Boolean(flags["skip-lfs"]);
  assertWorktreeOnBranch(wtPath, values.branch);
  // As a real launch: with --pr the worktree must have the pull request's head (read, not fetched).
  let pr = null;
  if (parsed.prValid && parsed.pr !== null) {
    const head = (deps.checkWorktreeHasPullRequest ?? checkWorktreeHasPullRequest)({ worktreePath: wtPath, pr: parsed.pr, dryRun: true });
    pr = { number: head.number, from: head.from, headSha: head.headSha };
    if (!head.verified) found.warnings.push(`Pull request #${head.number}'s head (${head.headSha.slice(0, 12)}) isn't fetched here yet, so whether ${wtPath} has it is checked by the real launch.`);
  }
  const recorded = skipLfs && bot ? recordedSkipLfs(bot, wtPath) : false;
  if (skipLfs && !recorded) found.warnings.push(skipLfsUnusedWarning(wtPath));
  return {
    worktreeInfo: { path: wtPath, branch: values.branch, ...(recorded ? { skipLfs: true } : {}) },
    worktreePlan: { action: "use-existing", reused: true, path: wtPath, branch: values.branch, ...(pr ? { pr } : {}), ...(recorded ? { skipLfs: true } : {}) },
  };
}

/** What preparing a worktree would do (`worktrees.prepare` with `dryRun`), as the dry run reports it. */
function preparedPlan(wt) {
  return {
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
    ...(wt.reusedIdle ? { reusedIdle: wt.reusedIdle } : {}),
    ...(wt.reusedDiscarded ? { reusedDiscarded: wt.reusedDiscarded } : {}),
    ...(wt.wouldRecreate ? { wouldRecreate: wt.wouldRecreate } : {}),
    ...(wt.pr ? { pr: wt.pr } : {}),
    ...(wt.upstream ? { upstream: wt.upstream } : {}),
    ...(wt.branchedLocally ? { branchedLocally: true, note: wt.note } : {}),
    ...(wt.note && !wt.branchedLocally ? { note: wt.note } : {}),
  };
}

/**
 * A worktree prepared from `--repo-path` (or the project's folder) in a dry run. `deps.releaseThreadId`: the thread
 * `next` would settle first, whose worktree is then free.
 */
async function dryRunPreparedWorktree({ bot, worker, project, values, flags, parsed, deps, found }, { connected, resolvedProject }) {
  const repoPath = values["repo-path"] ?? resolvedProject?.workspaceRoot ?? null;
  const prConflict = !parsed.prValid || (parsed.pr !== null && values.base !== undefined);
  if (!repoPath || prConflict || !bot) {
    if (!repoPath && resolvedProject) {
      found.problems.push(makeProblem("worktree", `--worktree needs --repo-path: the project "${project}" has no folder the ${worker.backend} backend knows`, "Pass --repo-path <the repository's folder>.", { code: "worktree-missing" }));
    }
    return null;
  }
  if (!existsSync(expandHome(repoPath))) {
    found.problems.push(makeProblem("worktree", `Repository path not found: ${repoPath}`, "Pass an existing git repository folder with --repo-path <path>."));
    return null;
  }
  if (!worker.supports("worktrees")) {
    found.problems.push(makeProblem("worktree", `The "${worker.backend}" backend does not support worktrees`, "Launch with --local or switch to a backend that supports worktrees.", { code: "unsupported-capability" }));
    return null;
  }
  if (!connected && worker.supports("projects")) return null;
  const wt = await worker.worktrees.prepare({
    botId: bot,
    repoPath,
    branch: values.branch,
    base: values.base,
    ...(parsed.pr !== null ? { pr: parsed.pr } : {}),
    skipLfs: Boolean(flags["skip-lfs"]),
    ...(deps.releaseThreadId ? { releaseThreadId: deps.releaseThreadId } : {}),
    dryRun: true,
  });
  if (wt.warning) found.warnings.push(wt.warning);
  return { worktreeInfo: { path: wt.path, branch: wt.branch, skipLfs: Boolean(wt.skipLfs) }, worktreePlan: preparedPlan(wt) };
}

/**
 * `--dry-run`: the backend connected and the project found (dryRunBackend), then with `--worktree` the worktree a real
 * launch would run in checked, read-only, a refusal added to what the dry run found. Its patch: `connected`,
 * `resolvedProject`, and `worktreeInfo` and `worktreePlan` (what the dry run reports under `worktree`) when the
 * worktree checks out.
 */
async function dryRun(ctx) {
  const { flags, values, parsed, found } = ctx;
  const backend = await dryRunBackend(ctx);
  const none = { ...backend, worktreeInfo: null, worktreePlan: null };
  if (!flags.worktree || ambiguousWorkspace(ctx) || parsed.branchValid === false) return none;
  // --worktree-path without --branch: the flag checks report it.
  if (values["worktree-path"] && !values.branch) return none;
  try {
    const planned = values["worktree-path"] ? dryRunGivenWorktree(ctx, backend.resolvedProject) : await dryRunPreparedWorktree(ctx, backend);
    return { ...none, ...(planned ?? {}) };
  } catch (e) {
    found.problems.push(makeProblem(classifyWorktreeCheck(e), redactedError(e), defaultWorktreeFix(e), { code: e.code, worktreePath: e.worktreePath }));
    return none;
  }
}

export const stage = { name: "worktree", run, dryRun };
