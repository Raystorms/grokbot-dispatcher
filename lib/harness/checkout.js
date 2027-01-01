import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { realpathOr } from "../fs-paths.js";

/**
 * What a hook needs to know of the checkout a path is in, read from its files without starting git (each git process
 * would cost a hook several milliseconds): its root, its branch, and the repository's main checkout.
 */

const roots = new Map();

/**
 * The checkout `dir` is in (`dir` need not exist yet): `{ root, gitDir, commonDir, main, linked }`, or null outside any.
 * `main` is the repository's main checkout (null for a bare one), `linked` whether this is another worktree of it.
 */
export function checkoutAt(dir) {
  if (!dir || !path.isAbsolute(dir)) return null;
  if (!roots.has(dir)) roots.set(dir, find(dir));
  return roots.get(dir);
}

function find(start) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, ".git");
    const st = stat(dotGit);
    if (st?.isDirectory()) return { root: dir, gitDir: dotGit, commonDir: dotGit, main: dir, linked: false };
    if (st?.isFile()) return linkedCheckout(dir, dotGit);
    if (path.dirname(dir) === dir) return null;
  }
}

/** A checkout whose `.git` is a file naming its git folder: a linked worktree, or a submodule (a repository of its own). */
function linkedCheckout(root, dotGit) {
  const named = /^gitdir:\s*(.+?)\s*$/m.exec(text(dotGit))?.[1];
  if (!named) return null;
  const gitDir = path.resolve(root, named);
  const common = text(path.join(gitDir, "commondir")).trim();
  if (!common) return { root, gitDir, commonDir: gitDir, main: root, linked: false };
  const commonDir = path.resolve(gitDir, common);
  return { root, gitDir, commonDir, main: path.basename(commonDir) === ".git" ? path.dirname(commonDir) : null, linked: true };
}

const stat = (p) => {
  try {
    return statSync(p);
  } catch {
    return null;
  }
};
const text = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
};

/** The branch checked out at `checkout`, or null on a detached HEAD. */
export function branchAt(checkout) {
  return /^ref: refs\/heads\/(.+?)\s*$/.exec(text(path.join(checkout.gitDir, "HEAD")))?.[1] ?? null;
}

/** Whether the repository has worktrees besides its main checkout (they all share one stash). */
export function hasLinkedWorktrees(checkout) {
  if (checkout.linked) return true;
  const dir = path.join(checkout.commonDir, "worktrees");
  return existsSync(dir) && readdirSync(dir).length > 0;
}

/** Whether two checkouts are worktrees of one repository. */
export const sameRepository = (a, b) => Boolean(a && b) && realpathOr(a.commonDir) === realpathOr(b.commonDir);

/** What people call the repository: its main checkout's folder name. */
export const repositoryName = (checkout) => path.basename(checkout.main ?? checkout.root);
