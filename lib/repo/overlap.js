import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import { normalizePathForCompare, normalizePathNative, realpathOr } from "../fs-paths.js";
import { listThreads } from "../state/thread-store.js";
import { isWorkerActive, listWorkerCheckouts } from "../state/worker-checkouts.js";
import { WITHOUT_LFS } from "../worktree/saved-work.js";
import { commitOf, git, gitYes } from "./git.js";

/**
 * Which active threads and workers of one repository edit the same lines, committed or not: found while both still work,
 * before one of them has to merge the other's. Read-only.
 *
 * Two checkouts are compared from the commit they share, so their line numbers mean the same lines. What is already as in
 * the default branch is nobody's edit (a thread that landed and isn't settled yet, or one that merged main).
 *
 * Git LFS: its filter is never run here. It would hash every changed asset on each look, and where `git-lfs` isn't on the
 * PATH (a login item's) git fails on the whole comparison. Without it git sees an LFS file's content where it has a
 * pointer in the commit, so an LFS file is compared by what its pointer says: the content's SHA-256 and size. It has no
 * lines to merge: two edits of one always overlap.
 */

/** Checkouts compared at a time in one repository; more would take long for a hint. */
const LANES_MAX = 24;
const FILES_SHOWN = 20;
/** No lock on the index, no fetch of a partial clone's missing files. */
const readOnlyEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" });
const QUIET = ["--literal-pathspecs", "-c", "core.fsmonitor=false", ...WITHOUT_LFS];
const ask = (args, dir, deps) => git([...QUIET, ...args], dir, deps, { env: readOnlyEnv(), keepBytes: Infinity });
const names = async (args, dir, deps) => (await ask(args, dir, deps)).split("\0").filter(Boolean);

/**
 * The checkouts something works in: each unsettled thread's worktree and each active worker's, once (a worker's over its
 * thread's): `{ path, bot, threadId?, title?, worker? }`.
 */
export function activeLanes(deps = {}) {
  const lanes = new Map();
  const add = (at, lane) => at && existsSync(at) && lanes.set(normalizePathForCompare(at), { path: normalizePathNative(at), ...lane });
  for (const r of listThreads({ state: "active" }, deps)) add(r.worktreePath, { bot: r.bot, threadId: r.threadId, title: r.title ?? null });
  for (const c of listWorkerCheckouts(deps)) if (isWorkerActive(c, deps)) add(c.path, { bot: c.bot ?? null, ...(c.threadId ? { threadId: c.threadId } : {}), worker: c.branch });
  return [...lanes.values()];
}

/** The commit a lane's own edits start from, and the files it edited: none that is as in the default branch by now. */
async function readLane(lane, deps) {
  const dir = lane.path;
  const head = await commitOf("HEAD", dir, deps);
  if (!head) return null;
  let main = null;
  for (const ref of ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"]) main ??= await commitOf(ref, dir, deps);
  const from = main ? (await git(["merge-base", main, head], dir, deps).catch(() => "")).trim() || head : head;
  const fresh = new Set(await names(["ls-files", "--others", "--exclude-standard", "-z"], dir, deps));
  const changedSince = async (commit) => new Set([...(await names(["diff", "--name-only", "--no-renames", "--no-ext-diff", "--ignore-submodules=all", "-z", commit], dir, deps)), ...fresh]);
  const edited = await changedSince(from);
  const unlanded = main && main !== from ? await changedSince(main) : edited;
  return { ...lane, head, files: new Set([...edited].filter((f) => unlanded.has(f))) };
}

/** `-U0` hunks: `range`, the base's lines they change (`[first, last]`; lines only added after line n are at n + ½), and their `text`. */
export function hunksOf(diff) {
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@.*\n((?:[-+\\].*(?:\n|$))*)/gm)].map(([, start, count, text]) => {
    const [at, n] = [Number(start), count === undefined ? 1 : Number(count)];
    return { range: n === 0 ? [at + 0.5, at + 0.5] : [at, at + n - 1], text };
  });
}

export const editedRanges = (diff) => hunksOf(diff).map((h) => h.range);

/** The first lines both change, as `[first, last]` whole lines, or null. */
export function sharedLines(a, b) {
  for (const [a1, a2] of a) {
    for (const [b1, b2] of b) if (a1 <= b2 && b1 <= a2) return [Math.floor(Math.max(a1, b1)), Math.floor(Math.min(a2, b2))];
  }
  return null;
}

const contentOf = (dir, file) => {
  const at = path.join(dir, file);
  try {
    return lstatSync(at).isSymbolicLink() ? Buffer.from(readlinkSync(at)) : readFileSync(at);
  } catch {
    return null;
  }
};

const pointerOid = (text) => (text.startsWith("version https://git-lfs") ? (/^oid sha256:([0-9a-f]{64})$/m.exec(text)?.[1] ?? null) : null);

/** What an LFS file's content is known by: its pointer's oid, read from the pointer itself or worked out from the content. */
async function lfsOid(dir, file) {
  const at = path.join(dir, file);
  try {
    if (lstatSync(at).size < 1024) {
      const oid = pointerOid(readFileSync(at, "utf8"));
      if (oid) return oid;
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(at)) hash.update(chunk);
    return hash.digest("hex");
  } catch {
    return null;
  }
}

/** Whether `file` is kept in LFS at `dir` (its attributes say so). */
const inLfs = async (dir, file, deps) => (await ask(["check-attr", "-z", "filter", "--", file], dir, deps)).split("\0")[2] === "lfs";

/** The lines both lanes change in `file` since `base`: `{ file, lines }` (`lines` null: a file with none to merge, or new in both), or null. */
async function compareFile(a, b, base, file, deps) {
  const [there, lfs] = [await gitYes(["cat-file", "-e", `${base}:${file}`], a.path, deps).catch(() => false), await inLfs(a.path, file, deps)];
  if (lfs) {
    const was = there ? pointerOid(await ask(["cat-file", "blob", `${base}:${file}`], a.path, deps)) : null;
    const [one, two] = [await lfsOid(a.path, file), await lfsOid(b.path, file)];
    // A file only its date changed on, or the same new content in both, is no edit to merge.
    return one === two || (was && (one === was || two === was)) ? null : { file, lines: null };
  }
  const [one, two] = [contentOf(a.path, file), contentOf(b.path, file)];
  if (one && two ? one.equals(two) : one === two) return null;
  if (!there) return { file, lines: null };
  const diff = (lane) => ask(["diff", "-U0", "--inter-hunk-context=0", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", base, "--", file], lane.path, deps);
  const [left, right] = [await diff(a), await diff(b)];
  // Back to what it was in one of them.
  if (!left || !right) return null;
  if ([left, right].some((d) => /^Binary files /m.test(d)) || !one || !two) return { file, lines: null };
  const lines = sharedLines(editedRanges(left), editedRanges(right));
  return lines && { file, lines };
}

async function comparePair(a, b, deps) {
  const both = [...a.files].filter((f) => b.files.has(f)).sort();
  if (!both.length) return null;
  const base = (await git(["merge-base", a.head, b.head], a.path, deps).catch(() => "")).trim();
  if (!base) return null;
  const files = [];
  for (const file of both) {
    const hit = await compareFile(a, b, base, file, deps);
    if (hit) files.push(hit);
    if (files.length === FILES_SHOWN) break;
  }
  return files.length ? files : null;
}

const shown = ({ path: at, bot, threadId, title, worker }, branch) => ({ path: at, branch, ...(threadId ? { threadId } : {}), ...(title ? { title } : {}), ...(worker ? { worker: true } : {}), ...(bot ? { bot } : {}) });

/**
 * The overlaps among `lanes` (activeLanes), in the repository of `repoPath` only when given: `{ overlaps, problems }`.
 * Each overlap is `{ repo, between: [lane, lane], files: [{ file, lines }] }`; `problems` names what could not be looked at.
 */
export async function findOverlaps(lanes, { repoPath } = {}, deps = {}) {
  const problems = [];
  const repos = new Map();
  const repoOf = async (dir) => realpathOr(path.resolve(dir, (await git(["rev-parse", "--git-common-dir"], dir, deps)).trim()));
  const only = repoPath === undefined ? null : await repoOf(repoPath);
  const failed = (lane, e) => problems.push(`${lane.path}: ${e.message.slice(0, 200)}`);
  for (const lane of lanes) {
    try {
      const repo = await repoOf(lane.path);
      if (!only || repo === only) repos.set(repo, [...(repos.get(repo) ?? []), lane]);
    } catch (e) {
      failed(lane, e);
    }
  }
  const overlaps = [];
  for (const [repo, all] of repos) {
    if (all.length < 2) continue;
    if (all.length > LANES_MAX) problems.push(`${repo}: only ${LANES_MAX} of its ${all.length} active checkouts were compared`);
    const read = [];
    for (const lane of all.slice(-LANES_MAX)) {
      try {
        const r = await readLane(lane, deps);
        if (r?.files.size) read.push(r);
      } catch (e) {
        failed(lane, e);
      }
    }
    for (const [i, a] of read.entries()) {
      for (const b of read.slice(i + 1)) {
        try {
          const files = await comparePair(a, b, deps);
          if (!files) continue;
          const branch = async (l) => (await git(["rev-parse", "--abbrev-ref", "HEAD"], l.path, deps)).trim();
          overlaps.push({ repo: path.basename(repo) === ".git" ? path.dirname(repo) : repo, between: [shown(a, await branch(a)), shown(b, await branch(b))], files });
        } catch (e) {
          failed(a, e);
        }
      }
    }
  }
  return { overlaps, problems };
}

/** How long what a worker that is done left in conflict is shown: whoever takes its work has it by then. */
const LANDED_SHOWN_MS = 24 * 60 * 60_000;

/**
 * Workers that ended with work that still conflicts with what had landed (told once to resolve it: lib/harness/hook.js),
 * as findOverlaps gives an overlap, the branch it lands on (`landed: true`) in the place of the second lane.
 */
export function landedConflicts(deps = {}) {
  const now = deps.nowMs ?? Date.now();
  return listWorkerCheckouts(deps)
    .filter((c) => c.doneAt && c.landing?.conflicts.length && now - Date.parse(c.doneAt) < LANDED_SHOWN_MS && existsSync(c.path))
    .map((c) => ({ repo: c.repo, between: [shown({ path: c.path, bot: c.bot, worker: true }, c.branch), { branch: c.landing.target, landed: true }], files: c.landing.conflicts }));
}
