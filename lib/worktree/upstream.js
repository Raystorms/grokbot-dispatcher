import path from "node:path";
import { redactSecrets } from "../redact.js";
import { hasOriginRemote, resolveCommit, runGit, worktreeRefusal } from "./git-runner.js";

/**
 * Where new worktrees start, and where `--pr` heads come from, for a checkout whose `origin` is a fork (the project's
 * `upstream` setting, lib/state/settings.js): a remote name, or a GitHub `owner/name` fetched by its https link (no
 * remote is added). What is fetched goes into refs of grokbot-dispatcher's own (`refs/grokbot-dispatcher/…`) or, for a
 * remote, its usual `refs/remotes/<remote>/…`; no branch or remote of the repository is changed.
 */

export const PR_REF_PREFIX = "refs/grokbot-dispatcher/pr/";
const UPSTREAM_REF_PREFIX = "refs/grokbot-dispatcher/upstream/";

const isSlug = (u) => /^[\w.-]+\/[\w.-]+$/.test(u);

/** The main checkout of the repository `repo` is a checkout of (itself for the main one), or null. */
export function mainCheckout(repo, deps) {
  try {
    // Relative to `repo` or absolute, as git gives it (no --path-format: git < 2.31).
    const common = path.resolve(repo, runGit(["rev-parse", "--git-common-dir"], repo, deps).trim());
    return path.basename(common) === ".git" ? path.dirname(common) : null;
  } catch {
    return null;
  }
}

/** What `git fetch` takes for the upstream setting: the remote's name, or the GitHub repository's https link. */
export const fetchSource = (upstream) => (isSlug(upstream) ? `https://github.com/${upstream}.git` : upstream);

/** `ls-remote --symref` on the upstream: its default branch, the commit HEAD is at, and the ref and target naming it here. */
function upstreamDefault(repo, upstream, deps) {
  const src = fetchSource(upstream);
  const head = runGit(["ls-remote", "--symref", src, "HEAD"], repo, deps);
  const defaultBranch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(head)?.[1];
  if (!defaultBranch) throw new Error("it names no default branch");
  const sha = /^([0-9a-f]{40})\s+HEAD$/m.exec(head)?.[1] ?? null;
  const slug = isSlug(upstream);
  const ref = slug ? `${UPSTREAM_REF_PREFIX}${defaultBranch}` : `refs/remotes/${upstream}/${defaultBranch}`;
  return { src, defaultBranch, sha, ref, target: slug ? ref : `${upstream}/${defaultBranch}` };
}

/** The `upstream-unreachable` refusal; `verb` is what was being done to the upstream ("fetched", "reached"). */
function upstreamRefusal(upstream, repo, e, verb) {
  return worktreeRefusal(
    "upstream-unreachable",
    `The project's upstream "${upstream}" could not be ${verb} in ${repo}: ${redactSecrets(e.message).slice(0, 400)}`,
    `Check that "${upstream}" is a remote of the repository or a GitHub owner/name you can read, or change it with project upstream --path ${repo}.`,
  );
}

/** What to check when a pull request's head can't be read from its upstream (or origin). */
const prHint = (upstream) =>
  upstream
    ? `Check the number and that "${upstream}" is the repository the pull request is in.`
    : "Check the number. A pull request into the repository a fork came from needs the project's upstream set: project upstream --path <repo> --upstream <remote or owner/name>.";

/** The `pr-not-found` refusal for a pull request's head that could not be `verb`ed from `from`. */
const prRefusal = (pr, from, upstream, verb, e) =>
  worktreeRefusal("pr-not-found", `Pull request #${pr}'s head could not be ${verb} from ${from}: ${redactSecrets(e.message).slice(0, 400)}`, prHint(upstream));

/** Refuses a pull request's head when there is neither an upstream nor an origin remote to read it from. */
function assertPrSource(repo, pr, upstream, verb, deps) {
  if (upstream || hasOriginRemote(repo, deps)) return;
  throw worktreeRefusal(
    "pr-not-found",
    `Pull request #${pr}'s head could not be ${verb}: ${repo} has no origin remote and the project has no upstream.`,
    "A pull request needs a remote to be fetched from: add an origin remote, or set the project's upstream: project upstream --path <repo> --upstream <remote or owner/name>.",
  );
}

/**
 * Fetch the upstream's default branch: `{ upstream, target, targetSha, defaultBranch }`, `target` naming the ref it
 * is in (`<remote>/<branch>`, or `refs/grokbot-dispatcher/upstream/<branch>` for an `owner/name`). Refuses with code
 * `upstream-unreachable` when the upstream can't be read.
 */
export function fetchUpstreamStart(repo, upstream, deps = {}) {
  try {
    const { src, defaultBranch, ref, target } = upstreamDefault(repo, upstream, deps);
    runGit(["fetch", "--no-tags", src, `+refs/heads/${defaultBranch}:${ref}`], repo, deps);
    const targetSha = resolveCommit(ref, repo, deps);
    if (!targetSha) throw new Error(`${ref} names no commit after the fetch`);
    return { upstream, target, targetSha, defaultBranch };
  } catch (e) {
    throw upstreamRefusal(upstream, repo, e, "fetched");
  }
}

/**
 * Fetch pull request `pr`'s head (`pull/<n>/head`, which also holds a contributor fork's commits) from the upstream
 * when one is set, else from origin, into `refs/grokbot-dispatcher/pr/<n>`: `{ number, ref, sha, from }`. Refuses with
 * code `pr-not-found` when there is no such pull request there (or it can't be read).
 */
export function fetchPullRequestHead(repo, pr, upstream, deps = {}) {
  const from = upstream ?? "origin";
  const ref = `${PR_REF_PREFIX}${pr}`;
  assertPrSource(repo, pr, upstream, "fetched", deps);
  try {
    runGit(["fetch", "--no-tags", fetchSource(from), `+refs/pull/${pr}/head:${ref}`], repo, deps);
  } catch (e) {
    throw prRefusal(pr, from, upstream, "fetched", e);
  }
  return { number: pr, ref, sha: resolveCommit(ref, repo, deps), from };
}

/**
 * Read-only check of the upstream's default branch for `--dry-run`: uses `git ls-remote --symref` without fetching
 * or writing refs. Refuses with `upstream-unreachable` when the upstream cannot be read.
 */
export function checkUpstreamStart(repo, upstream, deps = {}) {
  try {
    const { defaultBranch, sha, ref, target } = upstreamDefault(repo, upstream, deps);
    return { upstream, target, targetSha: sha ?? resolveCommit(ref, repo, deps), defaultBranch };
  } catch (e) {
    throw upstreamRefusal(upstream, repo, e, "reached");
  }
}

/**
 * Read-only check of pull request `pr`'s head for `--dry-run`: uses `git ls-remote` without writing any ref.
 * Refuses with `pr-not-found` when there is no such pull request there (or it can't be read).
 */
export function checkPullRequestHead(repo, pr, upstream, deps = {}) {
  const from = upstream ?? "origin";
  const ref = `${PR_REF_PREFIX}${pr}`;
  assertPrSource(repo, pr, upstream, "checked", deps);
  let out;
  try {
    out = runGit(["ls-remote", fetchSource(from), `refs/pull/${pr}/head`], repo, deps).trim();
  } catch (e) {
    throw prRefusal(pr, from, upstream, "checked", e);
  }
  const sha = /^([0-9a-f]{40})\s+/i.exec(out)?.[1] ?? null;
  if (!sha) throw worktreeRefusal("pr-not-found", `Pull request #${pr} was not found on ${from}.`, prHint(upstream));
  return { number: pr, ref, sha, from };
}
