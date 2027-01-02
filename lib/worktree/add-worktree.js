import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `git worktree add`, made from copy-on-write clones of the main checkout's files where the disk can (APFS on macOS), so
 * a new checkout takes almost no disk. Anywhere else, and whenever something about the repository makes that less than
 * certain, it is the plain `git worktree add`.
 *
 * The clones only save the writing: git then compares every file with the commit, writes what is missing or different
 * through its filters, and runs the post-checkout hook, as the plain command does.
 */

const CLONE_SCRIPT = fileURLToPath(new URL("./clone-files.jxa", import.meta.url));
const MAX_OUTPUT = 1024 * 1024 * 1024;
/** A Git LFS pointer is smaller than this, and starts with this line. */
const POINTER_MAX = 1024;
const POINTER_START = "version https://git-lfs";

/** `git` in `cwd`, as spawnSync gives it. */
const gitRunner = (env) => (args, cwd, input) =>
  spawnSync("git", args, { cwd, encoding: "utf8", input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: MAX_OUTPUT, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) });

/** macOS's `clonefile` over `files` (relative paths, their folders made): how many, from the first on, were cloned. */
function cloneFiles({ from, to, files }) {
  const dir = mkdtempSync(path.join(tmpdir(), "gd-clone-"));
  try {
    const list = path.join(dir, "list.json");
    writeFileSync(list, JSON.stringify({ from, to, files }));
    return Number(spawnSync("/usr/bin/osascript", ["-l", "JavaScript", CLONE_SCRIPT, list], { encoding: "utf8" }).stdout) || 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Whether `to`'s folder takes clones of `from`'s files: one file is tried in a folder of its own. */
function canClone(from, parent, clone) {
  const dotGit = path.join(from, ".git");
  let probe = null;
  try {
    const file = statSync(dotGit).isDirectory() ? ".git/HEAD" : ".git";
    probe = mkdtempSync(path.join(parent, ".gd-clone-"));
    if (file.includes("/")) mkdirSync(path.join(probe, ".git"));
    return clone({ from, to: probe, files: [file] }) === 1;
  } catch {
    return false;
  } finally {
    if (probe) rmSync(probe, { recursive: true, force: true });
  }
}

/** Lines of `ls-files -s -z` or `ls-tree -r -z` as path -> `mode sha`. */
const entries = (out, re) => new Map(out.split("\0").map((l) => re.exec(l)).filter(Boolean).map((m) => [m[3], `${m[1]} ${m[2]}`]));

function isPointer(file) {
  const { size } = statSync(file);
  if (size >= POINTER_MAX) return false;
  const fd = openSync(file, "r");
  try {
    const start = Buffer.alloc(POINTER_START.length);
    readSync(fd, start, 0, start.length, 0);
    return start.toString("latin1") === POINTER_START;
  } finally {
    closeSync(fd);
  }
}

/**
 * The files of the commit checked out at `to` that `from` has just so: the same content in git, not changed since, and
 * turned into a working file by the same rules. None when the rules (`.gitattributes`) differ. An LFS file that is still
 * a pointer in `from` is left to git, which gets its content.
 */
function sameFiles(git, from, to) {
  const here = git(["ls-files", "-s", "-z"], from);
  const there = git(["ls-tree", "-r", "-z", "--full-tree", "HEAD"], to);
  const changed = git(["--no-optional-locks", "diff-files", "--name-only", "-z"], from);
  if (here.status || there.status || changed.status) return [];
  const have = entries(here.stdout, /^(\d+) ([0-9a-f]+) 0\t(.+)$/s);
  const want = entries(there.stdout, /^(\d+) blob ([0-9a-f]+)\t(.+)$/s);
  const edited = new Set(changed.stdout.split("\0"));
  const same = (f) => have.get(f) === want.get(f) && !edited.has(f);
  const rules = (f) => path.posix.basename(f) === ".gitattributes";
  if ([...new Set([...have.keys(), ...want.keys()])].some((f) => rules(f) && !same(f))) return [];
  return [...want.keys()].filter((f) => {
    if (!want.get(f).startsWith("100") || !same(f)) return false;
    try {
      return !isPointer(path.join(from, f));
    } catch {
      return false;
    }
  });
}

/** What git runs after a checkout, its hooks included; the first that fails ends it. */
function populate(git, from, to, clone) {
  const files = sameFiles(git, from, to);
  for (const dir of new Set(files.map((f) => path.posix.dirname(f)))) mkdirSync(path.join(to, dir), { recursive: true });
  if (files.length) clone({ from, to, files });
  const head = git(["rev-parse", "HEAD"], to).stdout.trim();
  const index = git(["read-tree", "HEAD"], to);
  if (index.status) return index;
  // Notes the clones that are as committed (1: others are missing or differ), so only the rest is written.
  git(["update-index", "-q", "--refresh"], to);
  const rest = git(["checkout-index", "--all", "--force", "--index", "--quiet"], to);
  if (rest.status) return rest;
  // As `git worktree add`, whose own exit is the hook's too.
  return git(["hook", "run", "--ignore-missing", "post-checkout", "--", "0".repeat(head.length), head, "1"], to);
}

/**
 * Take back a worktree that could not be filled, as git does when its own `worktree add` fails: every file it lacks is
 * marked as left out on purpose, so git finds nothing changed in it and removes it unforced. If there is something, it stays.
 */
function takeBack(git, main, to) {
  const lacking = git(["ls-files", "-z", "--deleted", "--modified"], to).stdout ?? "";
  git(["update-index", "--skip-worktree", "-z", "--stdin"], to, lacking);
  return git(["worktree", "remove", to], main).status === 0;
}

/**
 * Whether clones are worth a try for this `worktree add`: on macOS, from a main checkout with its files. Not for one without LFS
 * content (`GIT_LFS_SKIP_SMUDGE`: it wants the small pointers), nor a sparse repository, whose rules say which files there are.
 */
function mayClone(git, main, { env, platform }) {
  if (platform !== "darwin" || env?.GIT_LFS_SKIP_SMUDGE || process.env.GIT_LFS_SKIP_SMUDGE || !existsSync(path.join(main, ".git"))) return false;
  if (git(["config", "--type=bool", "core.sparseCheckout"], main).stdout?.trim() === "true") return false;
  // `git hook run` is from 2.36: an older git couldn't run the hook.
  const [, major, minor] = /(\d+)\.(\d+)/.exec(git(["version"], main).stdout ?? "") ?? [];
  return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 36);
}

/** The folder a `worktree add`'s arguments make: the first that is no option, nor an option's value. */
const folderIn = (args) => args.slice(1).find((a, i, all) => !a.startsWith("-") && !/^-[bB]$/.test(all[i - 1] ?? ""));

/**
 * @param {string[]} args `git worktree`'s, from `add` on
 * @param {string} main the repository's main checkout (or any of its checkouts)
 * @param {{ env?: object | null, spawnSync?: Function, platform?: string, clone?: Function }} [opts] `env`: added to git's;
 *   `spawnSync`, `clone` (tests): in place of Node's, which means the plain command, and of macOS's clone
 * @returns {{ status: number | null, stdout: string, stderr: string }} as spawnSync gives the plain command's
 */
export function addWorktree(args, main, { env = null, spawnSync: own, platform = process.platform, clone = cloneFiles } = {}) {
  const plain = () =>
    (own ?? spawnSync)("git", ["worktree", ...args], { cwd: main, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...(env ? { env: { ...process.env, ...env } } : {}) });
  const git = gitRunner(env);
  if (own || !mayClone(git, main, { env, platform })) return plain();
  const to = path.resolve(main, folderIn(args));
  if (!canClone(main, path.dirname(to), clone)) return plain();
  const made = git(["worktree", "add", "--no-checkout", ...args.slice(1)], main);
  if (made.status !== 0) return made;
  let filled;
  try {
    filled = populate(git, main, to, clone);
  } catch (e) {
    filled = { status: 1, stdout: "", stderr: e.message };
  }
  if (filled.status === 0) return made;
  const kept = takeBack(git, main, to) ? "" : ` (the unfinished worktree is kept at ${to}: remove it with git worktree remove)`;
  return { ...filled, status: filled.status || 1, stderr: `${(filled.stderr || filled.stdout || "could not fill the worktree").trim()}${kept}` };
}
