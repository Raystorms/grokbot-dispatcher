import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { recordBackend } from "../backend/default.js";
import { openWorker } from "../backend/index.js";
import { freeDiskGb } from "../compute/job.js";
import { expandHome } from "../paths.js";
import { isInside, normalizePathNative, pathsEqual, realpathOr } from "../fs-paths.js";
import { redactSecrets } from "../redact.js";
import { botWorktreeTag } from "../state/bots.js";
import { listThreads } from "../state/thread-store.js";
import { addWorktreeClaim, consumeWorktreeClaim, readActiveWorktreeClaims, tryClaimWorktree } from "../state/worktree-claims.js";
import { WORKER_POOL, dropWorkerCheckout, isWorkerActive, listWorkerCheckouts, markWorkerCheckout, recordWorkerCheckout, silentThreadCheckouts } from "../state/worker-checkouts.js";
import { setWorktreeSkipLfs } from "../state/worktree-options.js";
import { currentBranch, executeWorktreePlan, gitOperationInProgress, isValidBranchName, parseWorktreeList, refExists, resolveCommit, runGit, worktreeRefusal } from "./git-runner.js";
import { listBotWorktrees, worktreeNamePrefix, worktreePathDirname } from "./paths.js";
import { mainCheckout } from "./upstream.js";
import { saveWorkerLeftovers } from "./worker-leftovers.js";
import { poolOf } from "./worker-pool.js";

/**
 * A checkout for a worker: a subagent, a delegated task or a swarm's worker that needs one apart from its parent's
 * (`worktree --worker`, and the harness hooks in lib/harness/). It comes from the pool of the bot its parent works for,
 * by the same reuse rules as a launch's (`worktree --explain` is asked what is free), with three differences:
 * - nothing is ever reverted or cleaned, and no branch deleted: only a clean checkout is taken, and its branch stays;
 * - one whose worker or threads are done is taken although its branch isn't merged (the branch keeps the commits);
 * - of the free ones, the warmest is taken: the one that already has its caches (a Unity Library, node_modules, …).
 * A new one is made, next to the repository as a launch's is, only when none is free. Each is claimed before it is touched,
 * so workers started together, and a launch, each get their own.
 */

/** Folders a checkout only has once something was built or installed in it. `*` stands for any top folder. */
const WARM = ["Library", "*/Library", "node_modules", "target", ".venv", "venv", "Pods", ".gradle"];
/** Less free space than this after making a new checkout is said so. */
const LOW_DISK_GB = 20;

/** How many of the folders in WARM the checkout at `dir` has. */
export function warmth(dir) {
  let tops = [];
  try {
    tops = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return 0;
  }
  return WARM.filter((w) => (w.startsWith("*/") ? tops.some((t) => !WARM.includes(t) && existsSync(path.join(dir, t, w.slice(2)))) : tops.includes(w))).length;
}

/** Why the checkout at `dir` can't be switched without losing something, or null. */
function unsafe(dir, deps) {
  if (runGit(["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"], dir, deps).trim()) return "it has uncommitted changes";
  const operation = gitOperationInProgress(dir, deps);
  if (operation) return `${operation} is unfinished in it`;
  if (currentBranch(dir, deps)) return null;
  return runGit(["for-each-ref", "--contains", "HEAD", "--count=1", "refs/heads", "refs/remotes", "refs/tags"], dir, deps).trim() ? null : "its commits are on no branch";
}

/** The `git switch` (`reuse`) or `git worktree add` (`add`) arguments that put the branch in a checkout. `startSha`: it is made here; `fromBase`: from the base asked for. */
function branchArgs({ branch, baseSha, main }, deps) {
  if (refExists(`refs/heads/${branch}`, main, deps)) return { reuse: [branch], add: (p) => [p, branch] };
  const remote = `refs/remotes/origin/${branch}`;
  if (refExists(remote, main, deps)) return { reuse: ["--track", "-c", branch, remote], add: (p) => ["--track", "-b", branch, p, remote], startSha: resolveCommit(remote, main, deps) };
  return { reuse: ["--no-track", "-c", branch, baseSha], add: (p) => ["--no-track", "-b", branch, p, baseSha], startSha: baseSha, fromBase: true };
}

/** Marks the repository's recorded workers whose T3 thread let go (settled, archived or deleted) as done. */
async function releaseSettledWorkers(worker, main, deps) {
  if (!worker.supports("threads")) return;
  const open = [...silentThreadCheckouts(deps), ...listWorkerCheckouts(deps).filter((r) => isWorkerActive(r, deps))];
  for (const c of open.filter((r) => r.threadId && worker.threads.owns(r.threadId) && pathsEqual(r.repo, main)).slice(-20)) {
    try {
      const thread = await worker.threads.get(c.threadId);
      if (!thread || thread.holdsWorktree === false) markWorkerCheckout((r) => r.path === c.path && r.takenAt === c.takenAt, { done: true }, deps);
    } catch {
      /* not shown to have let go: it still has it */
    }
  }
}

/** Whether a record is the asking worker's own. */
const isOwn = ({ ticket, sessionId, branch }) => (c) => (ticket ? c.ticket === ticket : Boolean(sessionId) && c.sessionId === sessionId && c.branch === branch);

/** Whether the caller itself is in the checkout at `p`: someone may have opened a session there by hand, which no record tells. */
const standsIn = ({ here }, p) => here.some((dir) => isInside(dir, p));

/**
 * Nobody else is in the checkout at `p`: no worker but the one asking, no thread that asked for it and isn't settled
 * (those that are were marked done before), no thread of the backend's (one that couldn't be asked counts as in it, unless
 * `known`: the launch rules found it free), and no logged session of another backend's.
 */
async function isFree(worker, p, ask, deps, known = false) {
  const own = isOwn(ask);
  const silent = silentThreadCheckouts(deps).some((c) => pathsEqual(c.path, p) && !own(c));
  if (silent || listWorkerCheckouts(deps).some((c) => pathsEqual(c.path, p) && !own(c) && isWorkerActive(c, deps))) return false;
  if (listThreads({ state: "active" }, deps).some((r) => r.worktreePath && recordBackend(r) !== worker.backend && pathsEqual(r.worktreePath, p))) return false;
  const { holders, checked, stopped } = await worker.worktrees.holders({ path: p });
  return !holders.length && (known || checked !== false || Boolean(stopped));
}

/**
 * The pool's checkouts a worker may take, warmest first, never the one the caller is in: those the launch rules call reusable with nothing reverted, and
 * those a worker left (free, though their branch isn't merged). Whether each is free is asked when its turn comes.
 */
function candidates(trees, ask, deps) {
  const { skipLfs } = ask;
  const left = listWorkerCheckouts(deps).filter((c) => !isWorkerActive(c, deps));
  const same = (t) => Number(Boolean(t.skipLfs) === skipLfs);
  return trees
    .filter((t) => (skipLfs || !t.skipLfs) && existsSync(t.path) && !standsIn(ask, t.path))
    .map((t) => ({ ...t, known: t.reusable && !t.idle && !t.discard?.dirty, warm: warmth(t.path) }))
    .filter((t) => t.known || (!t.reusable && left.some((c) => pathsEqual(c.path, t.path))))
    .sort((a, b) => same(b) - same(a) || b.warm - a.warm || a.index - b.index);
}

/** Runs `fn` with `p` claimed for the pool, so no launch or other worker gets it meanwhile; null when one already has. A failed `fn` drops the claim. */
async function claimed({ botId, branch }, p, fn, deps) {
  const now = deps.nowMs ?? Date.now();
  if (!tryClaimWorktree(botId, { path: p, branch }, now, deps)) return null;
  try {
    const got = await fn();
    if (!got) consumeWorktreeClaim(botId, p, now, deps);
    return got;
  } catch (e) {
    consumeWorktreeClaim(botId, p, now, deps);
    throw e;
  }
}

/** Claims the checkout a launch's branch is in already: a launch of that branch that failed left its claim, and is tried again. */
function claimAgain({ botId, branch, threadHolds }, p, deps) {
  const now = deps.nowMs ?? Date.now();
  if (!threadHolds || !readActiveWorktreeClaims(botId, now, deps).some((c) => pathsEqual(c.path, p) && c.branch === branch)) return false;
  addWorktreeClaim(botId, { path: p, branch }, now, deps);
  return true;
}

/** The checkout that already has the requested branch, when nobody else is in it. */
async function resume(worker, ask, { lines, trees }, deps) {
  const holder = lines.find((l) => l.branch === `refs/heads/${ask.branch}`);
  if (!holder) return null;
  const own = trees.find((t) => pathsEqual(t.path, holder.path));
  const callers = own && standsIn(ask, own.path) && !listWorkerCheckouts(deps).some((c) => pathsEqual(c.path, own.path) && isOwn(ask)(c));
  if (own && !callers && existsSync(own.path) && (await isFree(worker, own.path, ask, deps))) {
    const found = () => ({ action: "resume", path: normalizePathNative(own.path), warm: warmth(own.path) > 0 });
    const got = claimAgain(ask, own.path, deps) ? found() : await claimed(ask, own.path, found, deps);
    if (got) return got;
  }
  throw worktreeRefusal("worktree-branch-checked-out", `Branch "${ask.branch}" is checked out in ${normalizePathNative(holder.path)}, which ${callers ? "this runs in itself" : own ? "is in use" : "is not one of the pool's checkouts"}.`, "Ask for another --branch, or leave it out for a new one.", { worktreePath: normalizePathNative(holder.path) });
}

/** Switches the first of the pool's free checkouts that takes it to the worker's branch, or null. */
async function reuse(worker, ask, { trees }, deps) {
  for (const tree of candidates(trees, ask, deps)) {
    try {
      const got = await claimed(ask, tree.path, async () => {
        if (!(await isFree(worker, tree.path, ask, deps, tree.known)) || unsafe(tree.path, deps)) return null;
        executeWorktreePlan({ skipLfs: ask.skipLfs, steps: [{ cmd: "switch", cwd: tree.path, args: ["--no-overwrite-ignore", ...branchArgs(ask, deps).reuse] }] }, deps);
        return { action: "reuse", path: tree.path, warm: tree.warm > 0, ...(tree.branch ? { keptBranch: tree.branch } : {}) };
      }, deps);
      if (got) return got;
    } catch (e) {
      ask.skipped.push(`${tree.path}: ${redactSecrets(e.message).slice(0, 200)}`);
    }
  }
  return null;
}

/** The checkout of one of the bot's own idle threads, as a launch borrows it, or null. */
async function borrow(worker, ask, { trees }, deps) {
  const { botId, main, branch, baseSha, skipLfs, skipped } = ask;
  const idle = trees.filter((t) => t.reusable && t.idle);
  // The launch rules choose among them, so none is asked for when the caller's own is one.
  if (!idle.length || idle.some((t) => standsIn(ask, t.path))) return null;
  try {
    const base = branchArgs({ branch, baseSha, main }, deps).fromBase ? baseSha : undefined;
    const r = await worker.worktrees.prepare({ botId, repoPath: main, branch, base, skipLfs, keepLeftovers: true });
    return { action: r.action, path: r.path, warm: warmth(r.path) > 0, ...(r.reusedIdle ? { keptBranch: r.reusedIdle.branch } : {}) };
  } catch (e) {
    skipped.push(`idle threads' checkouts: ${redactSecrets(e.message).slice(0, 200)}`);
    return null;
  }
}

/** A new checkout next to the repository, at the pool's next free number. */
async function make(ask, { lines }, deps) {
  const { main, tag, branch, skipLfs } = ask;
  const used = new Set(listBotWorktrees(lines, main, tag).map((t) => t.index));
  const parent = worktreePathDirname(main);
  const args = branchArgs(ask, deps);
  for (let n = 1; ; n++) {
    const at = normalizePathNative(path.join(parent, `${worktreeNamePrefix(main, tag)}${n}`));
    if (used.has(n) || existsSync(at)) continue;
    const got = await claimed(ask, at, () => {
      executeWorktreePlan({ skipLfs, steps: [{ cmd: "worktree", cwd: main, args: ["add", ...args.add(at)], createdBranch: args.startSha ? branch : null, startSha: args.startSha }] }, deps);
      return { action: "create", path: at, warm: false, ...lowDisk(parent, deps) };
    }, deps);
    if (got) return got;
  }
}

function lowDisk(dir, deps) {
  const free = freeDiskGb(dir, deps);
  return free !== null && free < LOW_DISK_GB ? { warning: `only ${free.toFixed(1)} GB free on the disk of ${dir}` } : {};
}

/** What is asked for, with the pool it comes from. */
function readAsk({ repoPath, branch, base = "HEAD", bot, ticket, sessionId, skipLfs, threadHolds, cwd }, env, deps) {
  const from = normalizePathNative(path.resolve(expandHome(repoPath)));
  const main = normalizePathNative(mainCheckout(from, deps) ?? from);
  const botId = bot ?? poolOf({ env, cwd, main }, deps);
  if (branch !== undefined && !isValidBranchName(branch, deps)) throw worktreeRefusal("invalid-branch", `--branch "${branch}" is not a branch name git takes`, "Use letters, digits, - and /.");
  return { from, main, botId, tag: botWorktreeTag(botId, deps), ticket, sessionId, skipLfs, threadHolds, here: [from, cwd].map(realpathOr), into: currentBranch(from, deps), base, skipped: [], branch: branch?.replace(/^refs\/heads\//, "") || `worker/${ticket ?? randomBytes(4).toString("hex")}` };
}

/**
 * Gets a worker its checkout and records that it has it.
 * @param {object} opts
 * @param {string} opts.repoPath any checkout of the repository; its HEAD is the base unless `base` is given
 * @param {string} [opts.branch] the worker's branch: used as it is when it exists; a new one when left out
 * @param {string} [opts.bot] whose pool; else the one the caller works for (lib/worktree/worker-pool.js)
 * @param {string} [opts.agentId] the subagent of `sessionId` it is for; it is free once that one is done
 * @param {boolean} [opts.threadHolds] a T3 thread is about to start in it and holds it then, so no worker is recorded
 * @param {object} [deps] worker, env, nowMs and the stores' files (tests)
 */
export async function prepareWorkerCheckout({ repoPath, branch, base, bot, ticket = null, sessionId = null, agentId = null, skipLfs = false, threadHolds = false, cwd = process.cwd() }, deps = {}) {
  const env = deps.env ?? process.env;
  const ask = readAsk({ repoPath, branch, base, bot, ticket, sessionId, skipLfs, threadHolds, cwd }, env, deps);
  const { main, botId } = ask;
  const worker = deps.worker ?? openWorker({ bot: botId === WORKER_POOL ? undefined : botId });
  await worker.connect();
  await releaseSettledWorkers(worker, main, deps);
  const left = await saveWorkerLeftovers(worker, main, deps);
  const explained = await worker.worktrees.prepare({ botId, repoPath: main, explainOnly: true });
  // After the explain, which fetched: a base on origin is today's.
  ask.baseSha = resolveCommit(ask.base, ask.from, deps);
  if (!ask.baseSha) throw worktreeRefusal("bad-base", `--base "${ask.base}" names no commit in ${ask.from}`, "Name a branch, tag or commit this repository has.");
  const pool = { trees: explained.worktrees, lines: parseWorktreeList(runGit(["worktree", "list", "--porcelain"], main, deps)) };
  const isNew = Boolean(branchArgs(ask, deps).fromBase);

  const got = (await resume(worker, ask, pool, deps)) ?? (await reuse(worker, ask, pool, deps)) ?? (await borrow(worker, ask, pool, deps)) ?? (await make(ask, pool, deps));

  if (got.action !== "resume") setWorktreeSkipLfs(botId, got.path, skipLfs, deps);
  if (threadHolds) dropWorkerCheckout(got.path, deps);
  else {
    recordWorkerCheckout({ path: got.path, repo: main, branch: ask.branch, into: ask.into, bot: botId, ticket, sessionId, agentId, threadId: env.T3CODE_THREAD_ID ?? null }, deps);
    // The record holds it from here on; the claim would keep it half an hour after the worker is done.
    consumeWorktreeClaim(botId, got.path, deps.nowMs ?? Date.now(), deps);
  }
  const warnings = [got.warning, explained.warning, ...left.warnings].filter(Boolean);
  return {
    ok: true,
    action: got.action,
    reused: got.action !== "create",
    warm: got.warm,
    path: got.path,
    branch: ask.branch,
    ...(isNew ? { base: ask.base, baseSha: ask.baseSha } : { existingBranch: true }),
    headSha: runGit(["rev-parse", "HEAD"], got.path, deps).trim(),
    ...(got.keptBranch ? { keptBranch: got.keptBranch } : {}),
    ...(skipLfs ? { skipLfs: true } : {}),
    ...(left.savedWork.length ? { savedWork: left.savedWork } : {}),
    ...(ask.skipped.length ? { skipped: ask.skipped } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** `worktree --worker --release <path>`: the worker is done with it, so the next one may have it. Nothing in it changes. */
export function releaseWorkerCheckout(at, deps = {}) {
  const target = normalizePathNative(path.resolve(expandHome(at)));
  const record = markWorkerCheckout((c) => pathsEqual(c.path, target), { done: true }, deps);
  if (!record) throw worktreeRefusal("worktree-missing", `${target} was not given to a worker`, "`worktree --worker` prints the path it gives.");
  return { ok: true, released: record.path, branch: record.branch };
}
