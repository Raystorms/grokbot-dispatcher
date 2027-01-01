import { existsSync, mkdirSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { must, run } from "./proc.mjs";
import { FIXTURE, RULES, filesIn } from "./suite.mjs";

const git = (cwd, ...args) => must("git", args, { cwd });

/** Refuse a work folder whose parents would give the agents instructions of their own (both CLIs look upwards). */
export function checkWorkDir(dir) {
  mkdirSync(dir, { recursive: true });
  const real = realpathSync.native(dir);
  for (let up = real; ; up = path.dirname(up)) {
    const found = [".git", "AGENTS.md", "CLAUDE.md"].find((name) => existsSync(path.join(up, name)));
    if (found) throw new Error(`The work folder is under a folder with ${found}, which the agents would pick up: choose another with --work-dir`);
    if (path.dirname(up) === up) return real;
  }
}

/**
 * One side's repository, `<dir>/repo` with the bare `<dir>/origin.git` behind it, holding the fixture (and the rules for
 * the harness side). An older one is brought up to date with a commit, so its path, and T3's project for it, stay.
 */
export async function prepareRepo(dir, { rules }) {
  const repo = path.join(dir, "repo");
  const origin = path.join(dir, "origin.git");
  if (!existsSync(repo)) {
    mkdirSync(dir, { recursive: true });
    await git(dir, "init", "-q", "--bare", "-b", "main", origin);
    await git(dir, "init", "-q", "-b", "main", repo);
    await git(repo, "remote", "add", "origin", origin);
    const config = { "user.name": "Bench", "user.email": "bench@example.com", "commit.gpgsign": "false", "core.autocrlf": "false", "core.hooksPath": ".git/hooks" };
    for (const [key, value] of Object.entries(config)) await git(repo, "config", key, value);
  }
  await git(repo, "rm", "-rqf", "--ignore-unmatch", ".");
  for (const [file, text] of Object.entries({ ...filesIn(FIXTURE), ...(rules ? filesIn(RULES) : {}) })) {
    const target = path.join(repo, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  // A user's global excludes can hide dot folders even in a brand new repo.
  if (rules) await git(repo, "add", "-f", ".grokbot-dispatcher/rules.json");
  await git(repo, "add", "-A");
  if (await git(repo, "status", "--porcelain")) await git(repo, "commit", "-qm", "shopkit");
  await git(repo, "push", "-q", "origin", "main");
  await git(repo, "remote", "set-head", "origin", "main");
  return repo;
}

/** A fresh worktree of `repo` on its own branch, next to it. */
export async function addWorktree(repo, branch) {
  const dir = path.join(path.dirname(repo), `wt-${branch.replaceAll("/", "-")}`);
  await git(repo, "worktree", "add", "-q", "-b", branch, dir, "origin/main");
  return dir;
}

/**
 * Take a run's worktree away again. On Windows a process still ending in it holds its folder: git empties it, and the
 * empty folder is tried again for a few seconds. One that stays is left, and said.
 */
export async function removeWorktree(repo, dir) {
  await run("git", ["worktree", "remove", "--force", dir], { cwd: repo });
  for (let tries = 0; existsSync(dir) && tries < 5; tries++) {
    await sleep(1000);
    try {
      rmdirSync(dir); // only ever an empty folder
    } catch {
      /* still held, or not empty */
    }
  }
  if (existsSync(dir)) process.stderr.write(`Left a worktree behind in the work folder: ${path.basename(dir)}\n`);
}

/** Files a run changed or added, committed or not. */
export async function changedFiles(dir) {
  const [changed, added] = [await git(dir, "diff", "--name-only", "origin/main"), await git(dir, "ls-files", "-o", "--exclude-standard")];
  return [...new Set(`${changed}\n${added}`.split("\n").filter(Boolean))].sort();
}
