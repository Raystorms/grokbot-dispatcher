import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withTimeout } from "../timeouts.js";
import { workingTree } from "../worktree/saved-work.js";
import { branchOf, commitOf, git, gitYes } from "./git.js";
import { runProcess } from "./run.js";
import { hunksOf, sharedLines } from "./overlap.js";

/**
 * Whether finished work conflicts with what has landed on its target branch meanwhile: merged in memory (`git merge-tree`,
 * git 2.38 or newer), before anyone tries to land it. No checkout is read or written by the merge: it runs in an empty
 * folder, so the repository's filters and merge drivers don't run in it either. Git LFS files are merged as the pointers the
 * commits hold: two edits of one are a conflict, and nothing is downloaded.
 *
 * Git also reports edits that touch without overlapping: two lines next to each other, two entries added at one place.
 * Both can be kept, so those don't count (`realConflict`).
 */

const TIMEOUT_MS = 25_000;
const FETCH_TIMEOUT_MS = 12_000;
const FILES_MAX = 50;
/** Nobody is there to answer a question about credentials. */
const quietEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" });

/** The branch work lands on: `into` (a branch, local or on a remote) unless that is its own, else the default branch. */
async function targetName(dir, into, own, deps) {
  const named = into?.replace(/^refs\/(?:heads|remotes)\//, "").replace(/^origin\//, "");
  const isBranch = async (name) => (await commitOf(`refs/remotes/origin/${name}`, dir, deps)) || (await commitOf(`refs/heads/${name}`, dir, deps)) || (await commitOf(`refs/remotes/${name}`, dir, deps));
  if (named && named !== own && (await isBranch(named))) return named;
  const head = (await git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], dir, deps).catch(() => "")).trim().replace("refs/remotes/origin/", "");
  for (const name of [head, "main", "master"]) if (name && (await isBranch(name))) return name === own ? null : name;
  return null;
}

/** What has landed on `name`: origin's (fetched with `fetch`), unless the local branch is further on. */
async function landedOn(name, dir, fetch, deps) {
  const onOrigin = `refs/remotes/origin/${name}`;
  let fetched = true;
  if (fetch && (await commitOf(onOrigin, dir, deps))) {
    // Only origin's branch as this clone knows it moves; offline, it is as of the last fetch.
    fetched = await git(["fetch", "--no-prune", "--no-tags", "--no-write-fetch-head", "origin", name], dir, deps, { env: quietEnv(), timeoutMs: FETCH_TIMEOUT_MS }).then(() => true, () => false);
  }
  const [remote, local] = [await commitOf(onOrigin, dir, deps), await commitOf(`refs/heads/${name}`, dir, deps)];
  const localAhead = local && (!remote || (local !== remote && (await gitYes(["merge-base", "--is-ancestor", remote, local], dir, deps))));
  if (localAhead) return { target: name, sha: local };
  return { target: remote ? `origin/${name}` : name, sha: remote ?? (await commitOf(`refs/remotes/${name}`, dir, deps)), ...(fetched ? {} : { fetched: false }) };
}

/** The files `git merge-tree -z` couldn't merge: path -> `{ 1: { mode, oid }, 2: …, 3: … }` (base, landed, work). */
function unmerged(out) {
  const files = new Map();
  for (const entry of out.split("\0").slice(1)) {
    const [, mode, oid, stage, file] = /^(\d+) ([0-9a-f]+) ([123])\t(.+)$/s.exec(entry) ?? [];
    if (file) files.set(file, { ...files.get(file), [stage]: { mode, oid } });
  }
  return files;
}

const isInsertion = ([from]) => !Number.isInteger(from);

/**
 * The conflict in one unmerged file: `{ lines }` (those of the commit both started from; null: the file as a whole), or
 * null when both sides' edits can be kept.
 */
async function realConflict(stages, ask) {
  // Deleted, added or made something else on one side: there are no lines to look at.
  if (![1, 2, 3].every((s) => stages[s]?.mode.startsWith("100"))) return { lines: null };
  const diff = (side) => ask(["diff", "-U0", "--inter-hunk-context=0", "--no-ext-diff", "--no-textconv", "--no-color", stages[1].oid, stages[side].oid]);
  const [landed, work] = [await diff(2), await diff(3)];
  if ([landed, work].some((d) => /^Binary files /m.test(d) || /^[-+]oid sha256:[0-9a-f]{64}$/m.test(d))) return { lines: null };
  for (const a of hunksOf(landed)) {
    for (const b of hunksOf(work)) {
      const lines = sharedLines([a.range], [b.range]);
      if (!lines || a.text === b.text || (isInsertion(a.range) && isInsertion(b.range))) continue;
      return { lines };
    }
  }
  return null;
}

async function check(dir, { into, fetch }, scratch, deps) {
  const head = await commitOf("HEAD", dir, deps);
  const name = head && (await targetName(dir, into, await branchOf(dir, deps), deps));
  if (!name) return null;
  const { sha, ...landed } = await landedOn(name, dir, fetch, deps);
  const dirty = (await git(["--no-optional-locks", "status", "--porcelain"], dir, deps)).trim() !== "";
  if (!sha || (!dirty && (await gitYes(["merge-base", "--is-ancestor", head, sha], dir, deps)))) return null;
  // What isn't committed yet is part of the work too: a tree of it, which makes no commit (git 2.45 or newer).
  const sides = dirty ? [`--merge-base=${(await git(["merge-base", sha, head], dir, deps)).trim()}`, sha, await workingTree(dir, deps)] : [sha, head];
  const gitDir = path.resolve(dir, (await git(["rev-parse", "--git-common-dir"], dir, deps)).trim());
  const env = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: scratch, GIT_INDEX_FILE: path.join(scratch, "index") };
  const ask = (args) => git(args, scratch, deps, { env, keepBytes: Infinity });
  // Exit 1: it has conflicts.
  const merged = await ask(["merge-tree", "--write-tree", "-z", "--no-messages", ...sides]).catch((e) => (e.result?.code === 1 ? e.result.stdout : Promise.reject(e)));
  const conflicts = [];
  for (const [file, stages] of unmerged(merged)) {
    const hit = await realConflict(stages, ask);
    if (hit && conflicts.push({ file, ...hit }) === FILES_MAX) break;
  }
  return { ...landed, conflicts };
}

/**
 * Check the work in the checkout at `dir` (its branch, and what isn't committed yet) against its target branch.
 * @param {string} dir
 * @param {{ into?: string | null, fetch?: boolean, timeoutMs?: number }} [opts] `into`: the branch it lands on (the
 *   default branch when left out); `fetch`: get origin's newest first
 * @returns {Promise<{ target: string, conflicts: { file: string, lines: [number, number] | null }[], fetched?: false } | null>}
 *   null when there is nothing to land: no work of its own, or the checkout is on the target itself. `fetched: false`:
 *   origin couldn't be reached, so it is as of the last fetch. Throws when the check can't be made.
 */
export async function checkLanding(dir, { into = null, fetch = false, timeoutMs = TIMEOUT_MS } = {}, deps = {}) {
  if (!existsSync(dir)) return null;
  const scratch = mkdtempSync(path.join(tmpdir(), "gd-land-"));
  // No git it starts outlives the check.
  const until = Date.now() + timeoutMs;
  const run = (cmd, args, opts) => (deps.run ?? runProcess)(cmd, args, { ...opts, timeoutMs: Math.max(1, Math.min(opts?.timeoutMs ?? Infinity, until - Date.now())) });
  const done = check(dir, { into, fetch }, scratch, { ...deps, run }).finally(() => rmSync(scratch, { recursive: true, force: true }));
  done.catch(() => {});
  return withTimeout(done, timeoutMs, "the landing check timed out");
}
