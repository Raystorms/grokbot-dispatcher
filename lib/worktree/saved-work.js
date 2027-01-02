import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { normalizePathNative } from "../fs-paths.js";
import { git, gitYes, commitOf, branchOf } from "../repo/git.js";

/**
 * Unfinished work kept before a thread or worker is cancelled, paused or replaced: everything in its checkout that no
 * commit holds (edits, new files, deletions; never ignored files), as a git tree under
 * `refs/grokbot-dispatcher/saved/<id>/`:
 * - `work`: an annotated tag object of that tree, whose message says where it comes from (JSON);
 * - `base`: the commit the checkout was on.
 * The tree is built in a copy of the index, so the checkout, its index and its branch stay exactly as they are, and no
 * commit is made: whoever takes the work back (`takeCommand`) commits it, with the repository's hooks, as their own.
 * The refs are local: a push sends branches and tags, never these.
 */

const ROOT = "refs/grokbot-dispatcher/saved";
/** A large checkout's first look at all its files takes a while. */
const SAVE_TIMEOUT_MS = 120_000;
/** Read-only settings: no warning or refusal about line endings, no daemon, and a whole index whatever the repository's. */
const PLAIN = ["-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "core.safecrlf=false", "-c", "advice.addEmbeddedRepo=false"];
/** Git LFS left out: where it isn't installed (a login item's PATH), a changed LFS file is kept as it is instead of not at all. */
export const WITHOUT_LFS = ["-c", "filter.lfs.clean=", "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"];

const line = (out) => out.trim();

/** The checkout's files as a tree, built in a copy of its index. `incomplete`: why some file isn't in it. */
async function treeOf(dir, scratch, deps, timeoutMs) {
  const index = path.join(scratch, "index");
  const own = path.resolve(dir, line(await git(["rev-parse", "--git-path", "index"], dir, deps)));
  const env = { ...process.env, GIT_INDEX_FILE: index };
  let failure;
  for (const lfs of [[], WITHOUT_LFS]) {
    // From the real index: what it knows of each file's date spares reading every file, and sparse and force-added files stay as they are.
    if (existsSync(own)) copyFileSync(own, index);
    // With the same filters: git runs them here too, for a file changed in the second the index was written.
    const writeTree = async () => line(await git([...PLAIN, ...lfs, "write-tree"], dir, deps, { env, timeoutMs }));
    try {
      await git([...PLAIN, ...lfs, "add", "--all", "--ignore-errors"], dir, deps, { env, timeoutMs });
      return { tree: await writeTree() };
    } catch (e) {
      if (e.result?.timedOut) throw e;
      failure ??= e;
      // Exit 1: one file couldn't be read (another program has it open) and every other one is in.
      if (e.result?.code === 1) return { tree: await writeTree(), incomplete: failure.message };
    }
  }
  throw failure;
}

/** All a checkout holds now as a tree: its commit's files with everything uncommitted. Nothing in the checkout changes. */
export async function workingTree(dir, deps = {}, timeoutMs = SAVE_TIMEOUT_MS) {
  const scratch = mkdtempSync(path.join(tmpdir(), "gd-save-"));
  try {
    return (await treeOf(line(await git(["rev-parse", "--show-toplevel"], dir, deps)), scratch, deps, timeoutMs)).tree;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Edits inside a submodule: the tree only names its commit. */
async function dirtySubmodules(dir, deps) {
  if (!existsSync(path.join(dir, ".gitmodules"))) return [];
  const out = await git(["--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=no", "--ignore-submodules=none"], dir, deps).catch(() => "");
  return out.split("\0").map((l) => /^1 \S+ S.(?:M.|.U) (?:\S+ ){5}(.+)$/s.exec(l)?.[1]).filter(Boolean);
}

/**
 * Save the unfinished work of the checkout at `dir`. Null when there is nothing to save: every file is as committed, and
 * the commits are on a branch. The same work saved before is not saved twice.
 * @param {string} dir
 * @param {{ reason: string, threadId?: string | null, timeoutMs?: number }} about `reason`: why, in a word or two (`stop`, `paused`)
 * @returns {Promise<object | null>} as listSavedWork gives one, with `incomplete` (a file that couldn't be read) and
 *   `notSaved` (submodules with edits of their own) when they apply
 */
export async function saveWork(dir, { reason, threadId = null, timeoutMs = SAVE_TIMEOUT_MS }, deps = {}) {
  const base = await commitOf("HEAD", dir, deps);
  // No commit yet: nothing to come back to.
  if (!base) return null;
  const top = normalizePathNative(line(await git(["rev-parse", "--show-toplevel"], dir, deps)));
  const scratch = mkdtempSync(path.join(tmpdir(), "gd-save-"));
  try {
    const { tree, incomplete } = await treeOf(top, scratch, deps, timeoutMs);
    const notSaved = await dirtySubmodules(top, deps);
    const gaps = { ...(incomplete ? { incomplete } : {}), ...(notSaved.length ? { notSaved } : {}) };
    const branch = await branchOf(top, deps);
    const clean = tree === line(await git(["rev-parse", `${base}^{tree}`], top, deps));
    if (clean && (branch || line(await git(["for-each-ref", "--contains", base, "--count=1", "refs/heads", "refs/remotes", "refs/tags"], top, deps)))) {
      return Object.keys(gaps).length ? { ref: null, branch, ...gaps } : null;
    }
    const before = (await listSavedWork(top, {}, deps)).find((s) => s.tree === tree && s.base === base && s.branch === branch && s.threadId === threadId);
    if (before) return { ...before, ...gaps };

    const atMs = (deps.now ?? Date.now)();
    const savedAt = new Date(atMs).toISOString();
    const about = { branch, threadId, checkout: top, reason, savedAt };
    const file = path.join(scratch, "tag");
    writeFileSync(file, `object ${tree}\ntype tree\ntag saved\ntagger grokbot-dispatcher <grokbot-dispatcher@localhost> ${Math.floor(atMs / 1000)} +0000\n\n${JSON.stringify(about)}\n`);
    const tag = line(await git(["hash-object", "-t", "tag", "-w", "--no-filters", file], top, deps));
    const ref = `${ROOT}/${savedAt.replace(/[-:]|\.\d+Z$/g, "")}-${tag.slice(0, 8)}`;
    // The base first: work with no base would not be listed.
    await git(["update-ref", `${ref}/base`, base], top, deps);
    await git(["update-ref", `${ref}/work`, tag], top, deps);
    return { ref, tree, base, ...about, ...gaps };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const parsed = (json) => {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
};

/**
 * The saved work in the repository of `dir`, newest first: `{ ref, tree, base, branch, threadId, checkout, reason,
 * savedAt }`. With `branch` or `threadId`: that task's (either one matches).
 */
export async function listSavedWork(dir, { branch, threadId } = {}, deps = {}) {
  const out = await git(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(*objectname)%00%(contents:subject)", ROOT], dir, deps, { keepBytes: Infinity });
  const found = new Map();
  for (const [name, sha, tree, subject] of out.split(/\r?\n/).filter(Boolean).map((l) => l.split("\0"))) {
    const [, ref, part] = /^(.+)\/(work|base)$/.exec(name) ?? [];
    if (part === "base") found.set(ref, { ...found.get(ref), base: sha });
    else if (part === "work" && parsed(subject)) found.set(ref, { ...found.get(ref), ref, tree, ...parsed(subject) });
  }
  const any = !branch && !threadId;
  return [...found.values()]
    .filter((s) => s.ref && s.base && (any || (branch && s.branch === branch) || (threadId && s.threadId === threadId)))
    .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
}

/**
 * The command that brings saved work into a checkout whose HEAD shares `from` with it (its base, when left out): a
 * three-way merge into its files and index that commits nothing. The same words in sh, PowerShell and cmd.exe.
 */
export const takeCommand = (saved, from = `${saved.ref}/base`) => `git merge-recursive ${from} -- HEAD ${saved.ref}/work`;

/** Whether the branch went on after the save: it has commits that neither the saved base, a default branch nor `onto` has. */
async function wentOn(saved, onto, dir, deps) {
  if (!saved.branch || !(await commitOf(`refs/heads/${saved.branch}`, dir, deps))) return false;
  const local = [];
  for (const b of ["main", "master"]) if (b !== saved.branch && (await commitOf(`refs/heads/${b}`, dir, deps))) local.push(`refs/heads/${b}`);
  // Its own branch on origin is no other one: what is there is the branch gone on.
  const ontoSha = onto && onto !== `origin/${saved.branch}` && (await commitOf(onto, dir, deps));
  if (ontoSha) local.push(ontoSha);
  return Boolean(line(await git(["rev-list", "-n1", `refs/heads/${saved.branch}`, "--not", saved.base, "--remotes=*/HEAD", "--glob=refs/grokbot-dispatcher/upstream/*", ...local], dir, deps)));
}

/** Files named in one git call, within what Windows takes as a command line. */
const FILES_MAX = 200;

/**
 * The newest saved work of the task (`branch`, or a thread it goes on from) that the checkout at `dir` doesn't have:
 * `{ …saved, files, take }`, or null. None when the checkout has uncommitted edits (nothing was taken from it), when the
 * task's branch went on since (not just forward to `onto`, the base it was asked for), or when its files are as saved already.
 */
export async function openSavedWork(dir, { branch, threadId, onto }, deps = {}) {
  const [saved] = await listSavedWork(dir, { branch, threadId }, deps);
  if (!saved || line(await git(["--no-optional-locks", "status", "--porcelain"], dir, deps)) || (await wentOn(saved, onto, dir, deps))) return null;
  const from = line(await git(["merge-base", "HEAD", saved.base], dir, deps).catch(() => "")) || saved.base;
  const files = (await git(["diff", "--name-only", "--no-renames", "-z", from, saved.tree], dir, deps, { keepBytes: Infinity })).split("\0").filter(Boolean);
  if (!files.length) return null;
  if (files.length <= FILES_MAX && (await gitYes(["--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "HEAD", saved.tree, "--", ...files], dir, deps))) return null;
  return { ...saved, files: files.length, take: takeCommand(saved, from) };
}

/** Saved work as commands and wakes show it. */
export const savedWorkOut = ({ ref, branch, savedAt, reason, files, incomplete, notSaved, take, ...s }) => ({
  ref,
  branch,
  ...(s.threadId ? { threadId: s.threadId } : {}),
  ...(savedAt ? { savedAt, reason } : {}),
  ...(files ? { files } : {}),
  ...(incomplete ? { incomplete } : {}),
  ...(notSaved ? { notSaved } : {}),
  ...(ref ? { take: take ?? takeCommand({ ref }) } : {}),
});
