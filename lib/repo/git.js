import { redactSecrets } from "../redact.js";
import { normalizePathNative } from "../fs-paths.js";
import { parseWorktreeList } from "../worktree/git-runner.js";
import { runProcess } from "./run.js";

/** git and gh calls for gate, sync and merge: async, each with a timeout, failures as errors naming the command. */

const GIT_TIMEOUT_MS = 60_000;
/** A fetch talks to the remote: longer. */
const FETCH_TIMEOUT_MS = 180_000;
const GH_TIMEOUT_MS = 60_000;

function failed(what, r) {
  const why = r.timedOut ? "timed out" : r.error ?? (r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 400);
  const err = new Error(`${what} failed: ${redactSecrets(why)}`);
  err.result = r;
  return err;
}

/** `git args` in `cwd`; resolves to stdout, throws when git fails. `deps.run` replaces runProcess (tests). */
export async function git(args, cwd, deps = {}, { timeoutMs = GIT_TIMEOUT_MS, ...more } = {}) {
  const r = await (deps.run ?? runProcess)("git", args, { cwd, timeoutMs, ...more });
  if (r.code !== 0) throw failed(`git ${args.join(" ")}`, r);
  return r.stdout;
}

/** The names a `git … -z` prints, all of them however many (git's other output is kept to its end). */
export const gitNames = async (args, cwd, deps = {}) => (await git(args, cwd, deps, { keepBytes: Infinity })).split("\0").filter(Boolean);

/** `git args`, true when it exits 0 and false when 1 (a yes/no question such as `merge-base --is-ancestor`); throws otherwise. */
export async function gitYes(args, cwd, deps = {}) {
  const r = await (deps.run ?? runProcess)("git", args, { cwd, timeoutMs: GIT_TIMEOUT_MS });
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw failed(`git ${args.join(" ")}`, r);
}

/** The checkout (main checkout or linked worktree) that holds `dir`, as its real top-level path. */
export async function checkoutRoot(dir, deps = {}) {
  return normalizePathNative((await git(["rev-parse", "--show-toplevel"], dir, deps)).trim());
}

/** The commit `ref` names, or null when there is none. */
export async function commitOf(ref, cwd, deps = {}) {
  const r = await (deps.run ?? runProcess)("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, timeoutMs: GIT_TIMEOUT_MS });
  const sha = r.code === 0 ? r.stdout.trim() : "";
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha.toLowerCase() : null;
}

/** The branch checked out in `cwd`, or null when HEAD is detached. */
export async function branchOf(cwd, deps = {}) {
  const r = await (deps.run ?? runProcess)("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, timeoutMs: GIT_TIMEOUT_MS });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Tracked files changed or staged (`untracked`: untracked files too), as `git status --porcelain` lines. */
export async function changedFiles(cwd, deps = {}, { untracked = true } = {}) {
  const out = await git(["status", "--porcelain", `--untracked-files=${untracked ? "normal" : "no"}`], cwd, deps);
  return out.split(/\r?\n/).filter(Boolean);
}

/**
 * The repository's checkouts (`git worktree list --porcelain`): `{ path, branch, head }` (branch null when detached,
 * head the commit checked out, null when git lists none), the main checkout first.
 */
export async function listCheckouts(cwd, deps = {}) {
  return parseWorktreeList(await git(["worktree", "list", "--porcelain"], cwd, deps)).map((w) => ({
    path: normalizePathNative(w.path),
    branch: w.branch ? w.branch.replace(/^refs\/heads\//, "") : null,
    head: /^[0-9a-f]{40,64}$/i.test(w.head ?? "") ? w.head.toLowerCase() : null,
  }));
}

/** Each local branch's upstream (`origin/feature`), by branch name; branches with none are left out. */
export async function branchUpstreams(cwd, deps = {}) {
  const out = await git(["for-each-ref", "--format=%(refname:short)%09%(upstream:short)", "refs/heads"], cwd, deps);
  const map = new Map();
  for (const line of out.split(/\r?\n/)) {
    const [branch, upstream] = line.split("\t");
    if (branch && upstream) map.set(branch, upstream);
  }
  return map;
}

/** `git fetch origin <refs...>`, never pruning (`--no-prune` overrides a `fetch.prune` or `remote.origin.prune` setting): nothing is deleted. */
export async function fetchOrigin(cwd, refs = [], deps = {}) {
  await git(["fetch", "--no-prune", "--no-tags", "origin", ...refs], cwd, deps, { timeoutMs: FETCH_TIMEOUT_MS });
}

/**
 * `gh args` in `cwd`; resolves to stdout, throws when gh fails, unless `accept(result)` says that failure is an answer
 * (then resolves to null; gh's "no checks reported" is one).
 */
export async function gh(args, cwd, deps = {}, { accept } = {}) {
  const r = await (deps.run ?? runProcess)("gh", args, { cwd, timeoutMs: GH_TIMEOUT_MS });
  if (r.code !== 0) {
    if (accept?.(r)) return null;
    throw failed(`gh ${args.slice(0, 3).join(" ")}`, r);
  }
  return r.stdout;
}

/** The PR fields gate and merge read (`gh pr view <n> --json`). */
const PR_FIELDS = ["number", "url", "state", "isDraft", "headRefName", "headRefOid", "baseRefName", "mergeable", "mergeStateStatus", "mergeCommit", "mergedAt"];

/** `-R <owner/name>` for a gh command about `repo`, or nothing (gh then uses the repository `cwd` is in). */
export const repoArgs = (repo) => (repo ? ["-R", repo] : []);

/** The pull request as `gh pr view` reports it, from `repo` (owner/name) when given, else the repository `cwd` is in. */
export async function viewPullRequest(pr, cwd, deps = {}, { repo } = {}) {
  const out = await gh(["pr", "view", String(pr), ...repoArgs(repo), "--json", PR_FIELDS.join(",")], cwd, deps);
  const data = JSON.parse(out);
  if (!data || typeof data !== "object" || typeof data.headRefOid !== "string") throw new Error(`gh pr view ${pr} gave no head commit`);
  return data;
}
