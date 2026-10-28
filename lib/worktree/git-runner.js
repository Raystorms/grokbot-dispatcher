import { spawnSync } from "node:child_process";
import path from "node:path";

/** GIT_LFS_SKIP_SMUDGE=1 makes checkouts write LFS pointer files instead of downloading content. */
export const SKIP_LFS_ENV = { GIT_LFS_SKIP_SMUDGE: "1" };

export function runGit(args, cwd, deps = {}, extraEnv = null) {
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  if (result.status !== 0) {
    const err = (result.stderr || result.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${err.slice(0, 400)}`);
  }
  return result.stdout ?? "";
}

/** True when `branch` is an ancestor of `ref` (accepts merge commits, not only fast-forward). */
export function isGitBranchAncestorOf(branch, ref, cwd, deps = {}) {
  const name = String(branch).replace(/^refs\/heads\//, "");
  if (!name) return false;
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn("git", ["merge-base", "--is-ancestor", name, ref], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return result.status === 0;
}

/** Non-throwing git call: { ok, stdout }. `input` is piped to stdin. */
function tryGit(args, cwd, deps = {}, input = undefined) {
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input }),
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

/** Local branch has an upstream configured whose remote branch no longer exists (`[gone]`). */
export function isUpstreamGone(branch, cwd, deps = {}) {
  const name = String(branch ?? "").replace(/^refs\/heads\//, "");
  if (!name) return false;
  const r = tryGit(["for-each-ref", "--format=%(upstream:track)", `refs/heads/${name}`], cwd, deps);
  return r.ok && r.stdout.includes("[gone]");
}

/**
 * Whether the branch's whole change (merge-base..branch as one patch) is already in `ref`, as a
 * squash merge leaves it. Compares `git patch-id --verbatim` of that diff with each commit in
 * merge-base..ref. --verbatim keeps whitespace (--stable would hide a whitespace-only commit made
 * after the merge); git without it fails the check, so the branch counts as not merged. Read-only.
 */
export function isSquashMergedInto(branch, ref, cwd, deps = {}) {
  const name = String(branch ?? "").replace(/^refs\/heads\//, "");
  if (!name) return false;
  const mb = tryGit(["merge-base", ref, name], cwd, deps);
  if (!mb.ok) return false;
  const base = mb.stdout.trim();
  const diff = tryGit(["diff", "--binary", base, name], cwd, deps);
  if (!diff.ok || diff.stdout.trim() === "") return false;
  const own = tryGit(["patch-id", "--verbatim"], cwd, deps, diff.stdout);
  const ownId = own.ok ? own.stdout.trim().split(/\s+/)[0] : "";
  if (!ownId) return false;
  const log = tryGit(["log", "-p", "--binary", "--no-merges", "--format=commit %H", `${base}..${ref}`], cwd, deps);
  if (!log.ok || log.stdout.trim() === "") return false;
  const ids = tryGit(["patch-id", "--verbatim"], cwd, deps, log.stdout);
  if (!ids.ok) return false;
  return ids.stdout.split("\n").some((line) => line.trim().split(/\s+/)[0] === ownId);
}

/**
 * A merged pull request whose head is exactly `headSha` (so nothing was committed after it merged).
 * Uses the GitHub CLI; returns null when gh is missing, not signed in, or finds nothing.
 */
export function findMergedPullRequestAtHead(branch, headSha, cwd, deps = {}) {
  const name = String(branch ?? "").replace(/^refs\/heads\//, "");
  if (!name || !headSha) return null;
  if (deps.findMergedPullRequest) return deps.findMergedPullRequest(name, headSha, cwd);
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn(
    "gh",
    ["pr", "list", "--head", name, "--state", "merged", "--json", "number,headRefOid,url", "--limit", "20"],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, windowsHide: true },
  );
  if (result.status !== 0) return null;
  try {
    const prs = JSON.parse(result.stdout || "[]");
    const pr = prs.find((p) => p.headRefOid === headSha);
    return pr ? { number: pr.number, url: pr.url } : null;
  } catch {
    return null;
  }
}

/**
 * Squash-merge check for a branch that is not an ancestor of the default branch.
 * Merged when its PR merged at the current HEAD, or its upstream branch was deleted and the
 * branch's change is already in the default branch.
 * @returns {{ via: "pull-request", pr: object } | { via: "upstream-deleted" } | null}
 */
export function detectSquashMerge(branch, defaultRef, cwd, deps = {}) {
  const name = String(branch ?? "").replace(/^refs\/heads\//, "");
  if (!name) return null;
  const head = tryGit(["rev-parse", `refs/heads/${name}`], cwd, deps);
  const headSha = head.ok ? head.stdout.trim() : "";
  const pr = findMergedPullRequestAtHead(name, headSha, cwd, deps);
  if (pr) return { via: "pull-request", pr };
  if (isUpstreamGone(name, cwd, deps) && isSquashMergedInto(name, defaultRef, cwd, deps)) {
    return { via: "upstream-deleted" };
  }
  return null;
}

export function parseWorktreeList(output) {
  const lines = output.split("\n").filter(Boolean);
  const entries = [];
  let current = {};
  for (const line of lines) {
    if (line.startsWith("worktree ")) {
      if (current.path) entries.push(current);
      current = { path: line.slice("worktree ".length).trim() };
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim();
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "detached") {
      current.detached = true;
    }
  }
  if (current.path) entries.push(current);
  return entries;
}

export function readOriginDefaultBranch(repoPath, deps = {}) {
  const ref = runGit(["symbolic-ref", "refs/remotes/origin/HEAD"], repoPath, deps).trim();
  const m = ref.match(/refs\/remotes\/origin\/(.+)$/);
  if (!m) throw new Error(`Could not parse origin/HEAD for ${repoPath}`);
  return m[1];
}

export function gatherWorktreeState(repoPath, botName, botWorktrees, deps = {}) {
  const defaultBranch = readOriginDefaultBranch(repoPath, deps);
  const defaultRef = `origin/${defaultBranch}`;
  const porcelain = {};
  const unpushedLog = {};
  const mergedBranches = {};
  const branchAncestorMerged = {};
  const squashMerged = {};
  for (const wt of botWorktrees) {
    porcelain[wt.path] = runGit(["--no-optional-locks", "status", "--porcelain"], wt.path, deps);
    unpushedLog[wt.path] = runGit(
      ["log", `${defaultRef}..HEAD`, "--oneline"],
      wt.path,
      deps,
    );
    const mergedOut = runGit(["branch", "--merged", defaultRef], wt.path, deps);
    mergedBranches[wt.path] = mergedOut
      .split("\n")
      .map((l) => l.replace(/^\*?\s*/, "").trim())
      .filter(Boolean);
    const br = wt.branch ?? "";
    branchAncestorMerged[wt.path] = isGitBranchAncestorOf(br, defaultRef, wt.path, deps);
    // Squash merges leave the branch's commits outside the default branch; check the PR / upstream.
    if (!branchAncestorMerged[wt.path] && br && unpushedLog[wt.path].trim() !== "") {
      squashMerged[wt.path] = detectSquashMerge(br, defaultRef, wt.path, deps);
    }
  }
  return { defaultBranch, porcelain, unpushedLog, mergedBranches, branchAncestorMerged, squashMerged };
}

export function listCheckedOutBranches(worktreeLines) {
  const names = new Set();
  for (const line of worktreeLines) {
    const br = line.branch;
    if (br?.startsWith("refs/heads/")) {
      names.add(br.slice("refs/heads/".length));
    }
  }
  return names;
}

/**
 * Whether an existing local branch can be checked out into a new worktree (not checked out elsewhere).
 */
export function gatherLocalBranchReuseInfo(repoPath, defaultBranch, branchName, deps = {}) {
  if (!branchName) return null;
  try {
    runGit(["rev-parse", "--verify", `refs/heads/${branchName}`], repoPath, deps);
  } catch {
    return null;
  }
  const defaultRef = `origin/${defaultBranch}`;
  let atDefault = false;
  try {
    const head = runGit(["rev-parse", branchName], repoPath, deps).trim();
    const base = runGit(["rev-parse", defaultRef], repoPath, deps).trim();
    atDefault = head === base;
  } catch {
    atDefault = false;
  }
  let merged = false;
  try {
    const mergedOut = runGit(["branch", "--merged", defaultRef], repoPath, deps);
    const names = mergedOut
      .split("\n")
      .map((l) => l.replace(/^\*?\s*/, "").trim())
      .filter(Boolean);
    merged = names.includes(branchName);
  } catch {
    merged = false;
  }
  return { atDefault, merged };
}

/** Whether `ref` (e.g. `refs/remotes/origin/<branch>`) exists in the repository at `cwd`. */
export function refExists(ref, cwd, deps = {}) {
  return tryGit(["rev-parse", "--verify", "--quiet", ref], cwd, deps).ok;
}

/**
 * Runs the planned git steps. When a `worktree add -b B` fails, B is deleted (`git branch -d`)
 * only if it did not exist before the step, so a branch this run did not create is never touched.
 */
export function executeWorktreePlan(plan, deps = {}) {
  const spawn = deps.spawnSync ?? spawnSync;
  const env = plan.skipLfs ? SKIP_LFS_ENV : null;
  for (const step of plan.steps) {
    if (step.cmd === "fetch") {
      runGit(["fetch", ...step.args], step.cwd, deps);
    } else if (step.cmd === "switch") {
      runGit(["switch", ...step.args], step.cwd, deps, env);
    } else if (step.cmd === "branch") {
      try {
        runGit(["branch", ...step.args], step.cwd, deps);
      } catch (e) {
        if (!step.optional) throw e;
      }
    } else if (step.cmd === "worktree") {
      const existedBefore = step.createdBranch ? refExists(`refs/heads/${step.createdBranch}`, step.cwd, deps) : false;
      const result = spawn("git", ["worktree", ...step.args], {
        cwd: step.cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
      if (result.status !== 0) {
        const err = (result.stderr || result.stdout || "").trim();
        const created =
          step.createdBranch && !existedBefore && refExists(`refs/heads/${step.createdBranch}`, step.cwd, deps)
            ? step.createdBranch
            : null;
        if (created) {
          try {
            runGit(["branch", "-d", created], step.cwd, deps);
          } catch (cleanupErr) {
            throw new Error(
              `git worktree add failed in ${step.cwd}: ${err.slice(0, 280)}. Could not remove branch ${created} with git branch -d: ${cleanupErr.message}`,
            );
          }
        }
        const cleaned = created ? ` Removed branch ${created} (git branch -d).` : "";
        throw new Error(`git worktree add failed in ${step.cwd}: ${err.slice(0, 320)}.${cleaned}`);
      }
    } else {
      throw new Error(`Unknown worktree step ${step.cmd}`);
    }
  }
}

export function resolveRepoPath(repoPath) {
  return path.resolve(repoPath);
}
