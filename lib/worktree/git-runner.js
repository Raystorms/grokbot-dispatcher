// Over 400 lines: every git call the worktree code makes runs here (runGit), with the reads its plans need (branches,
// merges, the default branch, the worktree list), the refusals they raise and the plan's execution; plan.js has the
// reuse and branch decisions.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { codedError } from "../coded-error.js";

/** GIT_LFS_SKIP_SMUDGE=1 makes checkouts write LFS pointer files instead of downloading content. */
export const SKIP_LFS_ENV = { GIT_LFS_SKIP_SMUDGE: "1" };
/** GIT_NO_LAZY_FETCH=1 prevents partial clones from fetching missing objects during read-only dry-run probes. */
export const NO_LAZY_FETCH_ENV = { GIT_NO_LAZY_FETCH: "1" };

function gitEnv(deps, extraEnv) {
  if (!deps?.dryRun && !extraEnv) return undefined;
  return { ...process.env, ...(deps?.dryRun ? NO_LAZY_FETCH_ENV : {}), ...(extraEnv ?? {}) };
}

export function runGit(args, cwd, deps = {}, extraEnv = null) {
  const spawn = deps.spawnSync ?? spawnSync;
  const env = gitEnv(deps, extraEnv);
  const result = spawn("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(env ? { env } : {}),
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
  const env = gitEnv(deps, null);
  const result = spawn("git", ["merge-base", "--is-ancestor", name, ref], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(env ? { env } : {}),
  });
  return result.status === 0;
}

/** Non-throwing git call: { ok, stdout, stderr }. `input` is piped to stdin; `timeout` (ms) stops it. */
function tryGit(args, cwd, deps = {}, { input, timeout } = {}) {
  const spawn = deps.spawnSync ?? spawnSync;
  const env = gitEnv(deps, null);
  const result = spawn("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    ...(timeout ? { timeout } : {}),
    ...(env ? { env } : {}),
    ...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] } : { input }),
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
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
  const own = tryGit(["patch-id", "--verbatim"], cwd, deps, { input: diff.stdout });
  const ownId = own.ok ? own.stdout.trim().split(/\s+/)[0] : "";
  if (!ownId) return false;
  const log = tryGit(["log", "-p", "--binary", "--no-merges", "--format=commit %H", `${base}..${ref}`], cwd, deps);
  if (!log.ok || log.stdout.trim() === "") return false;
  const ids = tryGit(["patch-id", "--verbatim"], cwd, deps, { input: log.stdout });
  if (!ids.ok) return false;
  return ids.stdout.split("\n").some((line) => line.trim().split(/\s+/)[0] === ownId);
}

/**
 * A merged pull request that contains `headSha`: its head is `headSha`, or `headSha` is an ancestor
 * of its head (more was pushed to the PR from somewhere else before it merged), so every commit on
 * the local branch went in. A commit made here after that is not in the PR, so it counts as unmerged.
 * Uses the GitHub CLI; returns null when gh is missing, not signed in, or finds nothing. A PR head
 * this clone lacks is fetched by its PR ref (`pull/<n>/head`, only FETCH_HEAD is written).
 */
export function findMergedPullRequestAtHead(branch, headSha, cwd, deps = {}, defaultBranch = null) {
  const name = String(branch ?? "").replace(/^refs\/heads\//, "");
  if (!name || !headSha) return null;
  if (deps.findMergedPullRequest) return deps.findMergedPullRequest(name, headSha, cwd);
  // Only a PR merged into the default branch: one merged into a stacked or release branch isn't in it.
  const prs = (deps.listMergedPullRequests ?? listMergedPullRequests)(name, cwd, deps).filter(
    (p) => !defaultBranch || !p.baseRefName || p.baseRefName === defaultBranch,
  );
  const exact = prs.find((p) => p.headRefOid === headSha);
  if (exact) return { number: exact.number, url: exact.url };
  // Heads already in the clone first; else only the newest missing one (as gh lists them) is fetched.
  const inClone = prs.filter((p) => resolveCommit(p.headRefOid, cwd, deps));
  const missing = deps.offline ? null : prs.find((p) => !inClone.includes(p));
  const pick =
    inClone.find((p) => isGitBranchAncestorOf(headSha, p.headRefOid, cwd, deps)) ??
    (missing && fetchedContains(missing, headSha, cwd, deps) ? missing : null);
  return pick ? { number: pick.number, url: pick.url } : null;
}

/** Merged pull requests from `branch`: `[{ number, headRefOid, baseRefName, url }]`, or [] when gh can't say. */
function listMergedPullRequests(name, cwd, deps = {}) {
  const spawn = deps.spawnSync ?? spawnSync;
  const result = spawn(
    "gh",
    ["pr", "list", "--head", name, "--state", "merged", "--json", "number,headRefOid,baseRefName,url", "--limit", "20"],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, windowsHide: true },
  );
  if (result.status !== 0) return [];
  try {
    const prs = JSON.parse(result.stdout || "[]");
    return Array.isArray(prs) ? prs : [];
  } catch {
    return [];
  }
}

/** How long fetching one PR head may take. */
const PR_FETCH_TIMEOUT_MS = 30_000;

/** Fetches a PR head the clone lacks (only FETCH_HEAD is written), then whether it contains `headSha`. */
function fetchedContains(pr, headSha, cwd, deps) {
  if (!Number.isInteger(pr.number) || !/^[0-9a-f]{40}$/i.test(String(pr.headRefOid ?? ""))) return false;
  tryGit(["fetch", "--no-tags", "--quiet", "origin", `pull/${pr.number}/head`], cwd, deps, { timeout: PR_FETCH_TIMEOUT_MS });
  return isGitBranchAncestorOf(headSha, pr.headRefOid, cwd, deps);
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
  const pr = findMergedPullRequestAtHead(name, headSha, cwd, deps, String(defaultRef).replace(/^(origin\/|refs\/heads\/)/, ""));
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
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim();
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "detached") {
      current.detached = true;
    } else if (line.startsWith("prunable")) {
      // Its folder is gone (git still has it registered).
      current.prunable = true;
    }
  }
  if (current.path) entries.push(current);
  return entries;
}

/**
 * Whether the repository has a remote called `origin`. True when git can't say (so a failing `git remote` keeps the
 * behaviour for a repository with a remote: the fetch then fails with git's own message).
 */
export function hasOriginRemote(repoPath, deps = {}) {
  const r = tryGit(["remote"], repoPath, deps);
  return !r.ok || r.stdout.split(/\r?\n/).some((l) => l.trim() === "origin");
}

/** The note a result carries when a branch was made or switched in a repository that has no `origin`. */
export const NO_ORIGIN_NOTE = "This repository has no origin remote, so nothing was fetched and the branch was made from local commits.";

/**
 * The default branch of a repository with no `origin`: the local `main`, else `master`, else the branch checked out
 * at `repoPath`, else (a detached HEAD) "HEAD" itself, which names no branch (git refuses one called HEAD).
 */
export function readLocalDefaultBranch(repoPath, deps = {}) {
  for (const name of ["main", "master"]) {
    if (refExists(`refs/heads/${name}`, repoPath, deps)) return name;
  }
  return currentBranch(repoPath, deps) ?? "HEAD";
}

export function readOriginDefaultBranch(repoPath, deps = {}) {
  const ref = runGit(["symbolic-ref", "refs/remotes/origin/HEAD"], repoPath, deps).trim();
  const m = ref.match(/refs\/remotes\/origin\/(.+)$/);
  if (!m) throw new Error(`Could not parse origin/HEAD for ${repoPath}`);
  return m[1];
}

/** The default branch and the ref its state is compared with: `origin/<default>`, or the local branch with no `origin`. */
export function readDefaultBranch(repoPath, deps = {}, { remote = true } = {}) {
  if (remote) {
    const defaultBranch = readOriginDefaultBranch(repoPath, deps);
    return { defaultBranch, defaultRef: `origin/${defaultBranch}` };
  }
  const defaultBranch = readLocalDefaultBranch(repoPath, deps);
  // Fully qualified: a tag of the same name must not stand in for the branch.
  // A detached HEAD is compared as its commit: "HEAD" would mean each worktree's own.
  return { defaultBranch, defaultRef: defaultBranch === "HEAD" ? (resolveCommit("HEAD", repoPath, deps) ?? "HEAD") : `refs/heads/${defaultBranch}` };
}

/** `remote: false`: the repository has no `origin`; `defaultRef` is then its local default branch. */
export function gatherWorktreeState(repoPath, botWorktrees, deps = {}, { remote = true, defaultBranchOverride = null, defaultRefOverride = null } = {}) {
  const { defaultBranch, defaultRef } = defaultBranchOverride && defaultRefOverride
    ? { defaultBranch: defaultBranchOverride, defaultRef: defaultRefOverride }
    : readDefaultBranch(repoPath, deps, { remote });
  const porcelain = {};
  const unpushedLog = {};
  const mergedBranches = {};
  const branchAncestorMerged = {};
  const squashMerged = {};
  const inProgress = {};
  // Local branches are the repository's, not a worktree's: one `git branch --merged` answers every candidate.
  const merged = botWorktrees.length ? listMergedBranches(defaultRef, botWorktrees[0].path, deps) : [];
  for (const wt of botWorktrees) {
    porcelain[wt.path] = runGit(["--no-optional-locks", "status", "--porcelain"], wt.path, deps);
    inProgress[wt.path] = gitOperationInProgress(wt.path, deps);
    unpushedLog[wt.path] = runGit(["log", `${defaultRef}..HEAD`, "--oneline"], wt.path, deps);
    mergedBranches[wt.path] = [...merged];
    const br = wt.branch ?? "";
    // In that list means an ancestor of the default ref, which is what the check asks; any other branch still gets it.
    branchAncestorMerged[wt.path] = merged.includes(br.replace(/^refs\/heads\//, "")) || isGitBranchAncestorOf(br, defaultRef, wt.path, deps);
    // Squash merges leave the branch's commits outside the default branch; check the PR / upstream.
    if (!branchAncestorMerged[wt.path] && br && unpushedLog[wt.path].trim() !== "") {
      squashMerged[wt.path] = detectSquashMerge(br, defaultRef, wt.path, deps);
    }
  }
  return { defaultBranch, defaultRef, porcelain, unpushedLog, mergedBranches, branchAncestorMerged, squashMerged, inProgress };
}

/** Git state files of an unfinished operation, by what they mean. */
const OPERATION_MARKERS = [
  ["rebase-merge", "a rebase"],
  ["rebase-apply", "a rebase"],
  ["MERGE_HEAD", "a merge"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"],
  ["REVERT_HEAD", "a revert"],
  ["BISECT_LOG", "a bisect"],
];

/** The git operation left unfinished in the worktree at `cwd` (e.g. "a rebase"), or null. */
export function gitOperationInProgress(cwd, deps = {}) {
  const exists = deps.existsSync ?? existsSync;
  // One rev-parse for every marker; its paths are relative to `cwd` (no --path-format: git < 2.31).
  const r = tryGit(["rev-parse", ...OPERATION_MARKERS.flatMap(([m]) => ["--git-path", m])], cwd, deps);
  const paths = r.ok ? r.stdout.split("\n").map((l) => l.trim()) : [];
  // Can't be read: say so rather than call it free of one.
  if (paths.length < OPERATION_MARKERS.length) return "a git operation (its state could not be read)";
  const hit = OPERATION_MARKERS.find((_, k) => exists(path.resolve(cwd, paths[k])));
  return hit ? hit[1] : null;
}


/**
 * Local branches merged into `ref`, one short name per line (`--format`, so the `*` and `+` markers
 * git puts before the current branch and branches checked out in other worktrees never get in).
 */
export function listMergedBranches(ref, cwd, deps = {}) {
  return runGit(["branch", "--merged", ref, "--format=%(refname:short)"], cwd, deps)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** Whether `ref` (e.g. `refs/remotes/origin/<branch>`) exists in the repository at `cwd`. */
export function refExists(ref, cwd, deps = {}) {
  return tryGit(["rev-parse", "--verify", "--quiet", ref], cwd, deps).ok;
}

/** The commit `ref` names, or null when it names none. */
export function resolveCommit(ref, cwd, deps = {}) {
  const r = tryGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd, deps);
  return r.ok ? r.stdout.trim() || null : null;
}

function isAncestor(a, b, cwd, deps) {
  const spawn = deps.spawnSync ?? spawnSync;
  const env = gitEnv(deps, null);
  const result = spawn("git", ["merge-base", "--is-ancestor", a, b], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git merge-base --is-ancestor ${a} ${b} failed in ${cwd}: ${(result.stderr || "").trim().slice(0, 300)}`);
}

/**
 * How commit `a` stands to commit `b`: `equal`; `behind` (`a` is an ancestor of `b`, so it can be
 * fast-forwarded to it); `ahead` (`b` is already in `a`); or `diverged` (each has commits the other lacks).
 */
export function relation(a, b, cwd, deps = {}) {
  if (a === b) return "equal";
  if (isAncestor(a, b, cwd, deps)) return "behind";
  if (isAncestor(b, a, cwd, deps)) return "ahead";
  return "diverged";
}

/**
 * The branch checked out at `cwd` (short name), or null on a detached HEAD or outside a git worktree. Read as the full
 * ref and shortened here: `--short` answers `heads/<name>` when a tag has the same name.
 */
export function currentBranch(cwd, deps = {}) {
  const r = tryGit(["symbolic-ref", "--quiet", "HEAD"], cwd, deps);
  return r.ok ? r.stdout.trim().replace(/^refs\/heads\//, "") || null : null;
}

/** Whether `branch` is a valid git branch name (`git check-ref-format --branch`, read-only, no repo required). */
export function isValidBranchName(branch, deps = {}) {
  const name = String(branch ?? "").replace(/^refs\/heads\//, "");
  if (!name || name.startsWith("-")) return false;
  return tryGit(["check-ref-format", "--branch", name], process.cwd(), deps).ok;
}

/**
 * Read-only probe of `origin` refs for `--dry-run`: runs `git ls-remote --symref origin` for `HEAD` and the
 * requested branch names without fetching or updating any local refs.
 * Returns `{ ok, defaultBranch, refs, probed }` where `refs` maps `refs/heads/<name>` -> 40-char SHA and
 * `probed` is the Set of `refs/heads/<name>` that were queried (so an absent key means it does not exist on origin).
 */
export function probeOriginRefs(repo, branchNames = [], deps = {}) {
  const wanted = [...new Set(branchNames.filter(Boolean).map((n) => `refs/heads/${String(n).replace(/^refs\/heads\//, "")}`))];
  const r = tryGit(["ls-remote", "--symref", "origin", "HEAD", ...wanted], repo, deps);
  if (!r.ok) return { ok: false, error: (r.stderr || r.stdout || "git ls-remote origin failed").trim(), defaultBranch: null, refs: new Map(), probed: new Set() };
  let defaultBranch = null;
  let headSha = null;
  const refs = new Map();
  for (const line of r.stdout.split(/\r?\n/)) {
    const sym = /^ref: refs\/heads\/(\S+)\s+HEAD$/.exec(line.trim());
    if (sym) {
      defaultBranch = sym[1];
      continue;
    }
    const m = /^([0-9a-f]{40})\s+(\S+)$/i.exec(line.trim());
    if (!m) continue;
    if (m[2] === "HEAD") headSha = m[1];
    else refs.set(m[2], m[1]);
  }
  if (defaultBranch && headSha && !refs.has(`refs/heads/${defaultBranch}`)) {
    refs.set(`refs/heads/${defaultBranch}`, headSha);
  }
  return { ok: true, defaultBranch, refs, probed: new Set(wanted) };
}

/** Extract `<name>` when a base ref names an origin remote-tracking branch (`origin/<name>` or `refs/remotes/origin/<name>`). */
export function originBranchFromRef(ref) {
  const s = String(ref ?? "");
  const m = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(s);
  return m ? m[1] : null;
}

/** An error the CLI prints with its `code`, `hint` and (when it is about one worktree) `worktreePath`. */
export function worktreeRefusal(code, message, hint, extra = {}) { return codedError(message, code, { hint, ...extra }); }

/**
 * Where a requested branch should end up, after `git fetch origin`. The target is the explicit
 * `base` (any commit-ish; `bad-base` when it names none), else `origin/<branch>` when it exists,
 * else `start` (the project's upstream default branch, when one is set), else `origin/<default>`. `relation` compares the branch as it is now (the local branch, else
 * `origin/<branch>`) with the target; null when the branch exists nowhere. `checkedOutAt` is the
 * worktree that has the branch checked out. With `remote: false` (the repository has no `origin`) nothing of origin is
 * looked at: the target is the explicit `base`, else the branch itself when it exists locally, else the local default branch
 * (`defaultRef`, a full ref), or (`defaultBranch` null, as `launch --local --branch` has it) `HEAD`. Its `clean` is read only when the branch is behind (the
 * one case where it decides anything) and `mayInspect(path)` allows it (a worktree an agent may be
 * working in is not touched); null otherwise.
 * @returns {{ branch: string|null, target: string, targetSha: string, explicitBase: boolean, localSha: string|null,
 *   remoteRef: string|null, remoteSha: string|null, relation: "equal"|"behind"|"ahead"|"diverged"|null,
 *   checkedOutAt: { path: string, clean: boolean|null } | null }}
 */
export function gatherBranchTarget(
  repo,
  { branch, base, defaultBranch, defaultRef = null, start = null, remote = true, worktreeLines = [], mayInspect = () => false, probedOrigin = null, dryRun = false, targetLabel = null },
  deps = {},
) {
  const name = branch || null;
  const localSha = name ? resolveCommit(`refs/heads/${name}`, repo, deps) : null;
  const probedBranchRef = name ? `refs/heads/${name}` : null;
  const remoteSha =
    name && remote
      ? probedOrigin?.ok && probedOrigin.probed.has(probedBranchRef)
        ? (probedOrigin.refs.get(probedBranchRef) ?? null)
        : resolveCommit(`refs/remotes/origin/${name}`, repo, deps)
      : null;
  const remoteRef = remoteSha ? `origin/${name}` : null;
  const explicitBase = base != null && String(base) !== "";
  let target;
  let targetSha;
  if (explicitBase) {
    target = String(base);
    const originBaseBranch = remote ? originBranchFromRef(target) : null;
    if (originBaseBranch && probedOrigin?.ok && probedOrigin.probed.has(`refs/heads/${originBaseBranch}`)) {
      targetSha = probedOrigin.refs.get(`refs/heads/${originBaseBranch}`) ?? null;
    } else if (dryRun && /^[0-9a-f]{40}$/i.test(target) && targetLabel) {
      // Advertised commit SHA (e.g. a PR head checked via ls-remote) that may not be fetched locally yet.
      targetSha = resolveCommit(target, repo, deps) ?? target;
    } else {
      targetSha = target.startsWith("-") ? null : resolveCommit(target, repo, deps);
    }
    if (!targetSha) {
      throw worktreeRefusal(
        "bad-base",
        `--base ${target} does not name a commit in ${repo}${remote ? " (after git fetch origin)" : " (it has no origin remote, so nothing was fetched)"}.`,
        remote
          ? "Pass a branch, tag or commit that exists there, for example origin/<branch> for a branch on origin, or leave out --base."
          : "Pass a local branch, tag or commit, or leave out --base.",
      );
    }
  } else if (remoteSha) {
    target = remoteRef;
    targetSha = remoteSha;
  } else if (start) {
    // The project's upstream default branch (lib/worktree/upstream.js), fetched just before.
    target = start.target;
    targetSha = start.targetSha;
  } else if (!remote) {
    if (name && localSha) {
      target = name;
      targetSha = localSha;
    } else {
      target = defaultBranch ?? "HEAD";
      targetSha = resolveCommit(defaultRef ?? "HEAD", repo, deps);
      if (!targetSha) {
        throw worktreeRefusal(
          "bad-base",
          `${repo} has no origin remote and ${defaultBranch && defaultBranch !== "HEAD" ? `its branch ${defaultBranch}` : "HEAD"} has no commit to start the branch from.`,
          "Make a first commit there, or pass --base <commit>.",
        );
      }
    }
  } else {
    target = `origin/${defaultBranch}`;
    const probedDefault = probedOrigin?.ok ? probedOrigin.refs.get(`refs/heads/${defaultBranch}`) : null;
    targetSha = probedDefault ?? resolveCommit(`refs/remotes/origin/${defaultBranch}`, repo, deps);
    if (!targetSha) throw new Error(`origin/${defaultBranch} does not name a commit in ${repo}`);
  }
  const shownTarget = targetLabel ?? target;
  const from = localSha ?? remoteSha;
  let rel = null;
  if (from) {
    if (from === targetSha) {
      rel = "equal";
    } else if (dryRun && (!resolveCommit(from, repo, deps) || !resolveCommit(targetSha, repo, deps))) {
      throw worktreeRefusal(
        "dry-run-ancestry-unverified",
        `Cannot verify ancestry of existing branch "${name}" against unfetched ${shownTarget} (${targetSha.slice(0, 12)}) during --dry-run.`,
        `Run "git fetch origin" in ${repo} (or fetch the PR/upstream ref) so --dry-run can verify branch ancestry without mutating refs.`,
      );
    } else {
      rel = relation(from, targetSha, repo, deps);
    }
  }
  const holder = name ? worktreeLines.find((l) => l.branch === `refs/heads/${name}`) : null;
  let checkedOutAt = null;
  if (holder) {
    let clean = null;
    if (rel === "behind" && mayInspect(holder.path)) {
      const status = tryGit(["--no-optional-locks", "status", "--porcelain"], holder.path, deps);
      clean = status.ok ? status.stdout.trim() === "" : false;
    }
    checkedOutAt = { path: holder.path, clean };
  }
  return { branch: name, target: shownTarget, targetSha, explicitBase, localSha, remoteRef, remoteSha, relation: rel, checkedOutAt };
}

/**
 * `launch --worktree --worktree-path P --branch B`: P must have B checked out, so the thread's
 * record matches the tree it works in (`worktree-branch-mismatch` otherwise).
 */
export function assertWorktreeOnBranch(wtPath, branch, deps = {}) {
  const want = String(branch).replace(/^refs\/heads\//, "");
  const have = currentBranch(wtPath, deps);
  if (have === want) return;
  throw worktreeRefusal(
    "worktree-branch-mismatch",
    have
      ? `${wtPath} has branch "${have}" checked out, not "${want}".`
      : `${wtPath} has no branch checked out (detached HEAD, or not a git worktree), not "${want}".`,
    have
      ? `Launch with --branch ${have} to work on what is there, or switch ${wtPath} to ${want} first.`
      : `Check out ${want} in ${wtPath} first, or launch with --worktree --repo-path <repo> --branch ${want}.`,
    { worktreePath: wtPath },
  );
}

/**
 * Right before a planned fast-forward in `cwd`: it must still have `branch` checked out and be clean,
 * as it was when the plan was made (another process may have changed it since).
 */
export function assertReadyToFastForward(cwd, branch, deps = {}, env = null) {
  const on = currentBranch(cwd, deps);
  if (on !== branch) {
    throw worktreeRefusal(
      "worktree-branch-mismatch",
      `${cwd} is no longer on branch "${branch}" (now ${on ? `"${on}"` : "a detached HEAD"}), so it was not fast-forwarded.`,
      `Something else switched it meanwhile; check ${cwd} and ask again. Nothing was changed.`,
      { worktreePath: cwd },
    );
  }
  if (runGit(["--no-optional-locks", "status", "--porcelain"], cwd, deps, env).trim() !== "") {
    throw worktreeRefusal(
      "worktree-dirty",
      `${cwd} has uncommitted changes, so branch "${branch}" there was not fast-forwarded.`,
      `Commit or stash the changes in ${cwd} and ask again. Nothing was changed.`,
      { worktreePath: cwd },
    );
  }
}

/**
 * Runs the planned git steps. When a `worktree add -b B` fails, B is deleted (`git branch -d`)
 * only if it did not exist before the step and now points at the step's `startSha`, so a branch
 * this run did not create is never touched. A `merge` (fast-forward) step first checks its worktree
 * is still on `branch` and clean.
 */
export function executeWorktreePlan(plan, deps = {}) {
  const spawn = deps.spawnSync ?? spawnSync;
  const env = plan.skipLfs ? SKIP_LFS_ENV : null;
  for (const step of plan.steps) {
    if (step.cmd === "fetch") {
      runGit(["fetch", ...step.args], step.cwd, deps);
    } else if (step.cmd === "discard") {
      // Only for a worktree every thread on it let go of: tracked changes back to HEAD, untracked
      // files removed (ignored ones, such as build output, stay).
      runGit(["reset", "--hard", "--quiet", "HEAD"], step.cwd, deps, env);
      runGit(["clean", "-fd", "--quiet"], step.cwd, deps);
    } else if (step.cmd === "save-detached") {
      // A detached HEAD's commits that no branch, tag or remote has get a branch before the switch.
      const kept = tryGit(["for-each-ref", "--contains", "HEAD", "--count=1", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"], step.cwd, deps);
      if (!kept.ok || kept.stdout.trim() === "") {
        const sha = runGit(["rev-parse", "--short=8", "HEAD"], step.cwd, deps).trim();
        runGit(["branch", `${step.prefix}${sha}`, "HEAD"], step.cwd, deps);
      }
    } else if (step.cmd === "switch") {
      runGit(["switch", ...step.args], step.cwd, deps, env);
    } else if (step.cmd === "merge") {
      assertReadyToFastForward(step.cwd, step.branch, deps, env);
      runGit(["merge", ...step.args], step.cwd, deps, env);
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
        // Only a branch this add made: absent before, and now exactly at the commit it was made from
        // (not one another process created meanwhile).
        const created =
          step.createdBranch &&
          !existedBefore &&
          step.startSha &&
          resolveCommit(`refs/heads/${step.createdBranch}`, step.cwd, deps) === step.startSha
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
