import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "../paths.js";
import { findBackend, knownBackends, openWorker } from "../backend/index.js";
import { readPidFile, stopWatcher, ensureWatcherRunning, watcherLiveness } from "../watcher/supervisor.js";
import { isPidAlive } from "../process-util.js";
import { pathsEqual } from "../fs-paths.js";
import { branchOf, changedFiles, checkoutRoot, commitOf, fetchOrigin, git, gitYes, listCheckouts } from "./git.js";
import { sleep } from "../timeouts.js";

/**
 * `sync --repo-path <p> [--branch <b>] [--restart-watcher]`: bring a checkout (a repository's main checkout or one
 * of its worktrees) up to origin, fast-forward only. It fetches origin (no prune), then moves the checkout's branch
 * (or `--branch`, switched to when the checkout is clean, made as a local branch tracking origin's when there is
 * none) to `origin/<branch>`. It refuses, changing nothing, when a thread holds the checkout (any backend's thread,
 * any bot's, that isn't settled: `worktrees.holders`), when the switch or fast-forward would touch uncommitted changes
 * to tracked files, or when the branch has diverged from origin's. It never resets, cleans, stashes or deletes
 * anything; untracked files are left as they are (git itself refuses a fast-forward that would overwrite one).
 * `--restart-watcher` then stops and starts this install's watcher, so it runs the code it now has.
 */

/** This install's own repository (where the running grokbot-dispatcher's code is). */
export const INSTALL_DIR = fileURLToPath(new URL("../../", import.meta.url));

function refusal(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.details = extra;
  return err;
}

/**
 * The threads of every backend that hold the checkout at `checkoutPath`.
 * @returns {Promise<{ holders: { backend: string, threadId: string, reason: string }[], warnings: string[] }>}
 */
export async function checkoutHolders(checkoutPath) {
  const holders = [];
  const warnings = [];
  for (const name of knownBackends()) {
    const worker = openWorker({ backend: findBackend(name) });
    if (!worker.supports("worktrees")) continue;
    try {
      const r = await worker.worktrees.holders({ path: checkoutPath });
      for (const h of r.holders ?? []) holders.push({ backend: name, ...h });
      if (r.warning) warnings.push(r.warning);
    } catch (e) {
      // A backend that can't say is one whose threads may hold it.
      holders.push({ backend: name, threadId: null, reason: `the ${name} backend could not be asked: ${e?.message ?? e}` });
    }
  }
  return { holders, warnings };
}

/** HEAD of this install's repository, or null when it isn't a git checkout. */
export async function installHead(deps = {}) {
  return commitOf("HEAD", deps.installDir ?? INSTALL_DIR, deps).catch(() => null);
}

/**
 * Whether the watcher just started as `pid` runs: its pid record names it and the process is alive. A new watcher
 * writes its record once it runs, so this waits up to about 5 s for it, so a start that died shows. `deps`: pidFile, kill.
 */
export async function awaitWatcher(pid, deps = {}) {
  for (let i = 0; i < 20 && pid; i++) {
    if (readPidFile(deps)?.pid === pid && isPidAlive(pid, deps)) return true;
    await sleep(250);
  }
  return false;
}

/**
 * Stop this install's watcher and start it again (a dry run stays one), reporting the pids and the install's HEAD
 * before (`oldHead`, read by the caller before it synced) and now. `dryRun: true` (`watch --restart --dry-run`)
 * always starts a dry run, also when none was running; otherwise the stopped watcher's mode is kept. `deps`: the
 * supervisor's (pidFile, lastFile, spawn, tryTakeSpawnLock, kill) and installDir.
 */
export async function restartWatcher({ oldHead, dryRun }, deps = {}) {
  const info = readPidFile(deps);
  const live = watcherLiveness(info, Date.now(), deps);
  const oldPid = live.running ? info.pid : null;
  if (live.running) stopWatcher(deps);
  const started = ensureWatcherRunning({ ...deps, force: true, dryRun: dryRun === true || info?.dryRun === true });
  const newPid = started.pid ?? null;
  const running = await awaitWatcher(newPid, deps);
  return {
    oldPid,
    newPid,
    running,
    ...(started.started ? {} : { reason: started.reason }),
    oldHead: oldHead ?? null,
    newHead: await installHead(deps),
  };
}

/**
 * Sync one checkout. `deps`: run (git), holders (checkoutHolders), restart (restartWatcher), installDir (tests).
 * `known` is for a caller that has just read them (the auto-update): the checkout's root (`repoPath` is then that
 * root) and the branch checked out in it (null when detached), which saves asking git again.
 * @param {{ repoPath: string, branch?: string, restartWatcher?: boolean, known?: { checkout: string, current: string | null } }} opts
 */
export async function runSync({ repoPath, branch: wanted, restartWatcher: restart = false, known = null }, deps = {}) {
  if (!repoPath) throw new Error("sync requires --repo-path <path>");
  const oldHead = restart ? await installHead(deps) : null;
  const checkout = known?.checkout ?? await checkoutRoot(path.resolve(expandHome(repoPath)), deps);
  const held = await (deps.holders ?? checkoutHolders)(checkout);
  if (held.holders.length) {
    const list = held.holders.map((h) => h.reason).join("; ");
    throw refusal("sync-held", `${checkout} is held by a thread that isn't settled, so it is left alone: ${list}`, { checkout, holders: held.holders });
  }
  await fetchOrigin(checkout, [], deps);
  const current = known ? known.current : await branchOf(checkout, deps);
  const branch = wanted ? String(wanted).replace(/^refs\/heads\//, "") : current;
  if (!branch) throw refusal("sync-detached", `${checkout} has no branch checked out (detached HEAD): pass --branch <name>`, { checkout });
  const remote = await commitOf(`refs/remotes/origin/${branch}`, checkout, deps);
  if (!remote) throw refusal("sync-branch-missing", `origin has no branch ${branch}`, { checkout, branch });
  const dirty = await changedFiles(checkout, deps, { untracked: false });
  const switching = branch !== current;
  // Not switching: the branch is the one checked out, so its tip and HEAD are the same commit.
  const local = await commitOf(switching ? `refs/heads/${branch}` : "HEAD", checkout, deps);
  const from = switching ? await commitOf("HEAD", checkout, deps) : local;

  // Where the branch stands against origin's, before anything moves.
  let action;
  if (!local || local === remote) action = local ? "up-to-date" : "created";
  else if (await gitYes(["merge-base", "--is-ancestor", local, remote], checkout, deps)) action = "fast-forwarded";
  else if (await gitYes(["merge-base", "--is-ancestor", remote, local], checkout, deps)) action = "ahead";
  else throw refusal("sync-diverged", `${branch} and origin/${branch} have diverged: merge or rebase it yourself (sync only fast-forwards)`, { checkout, branch });

  const changes = switching || action === "fast-forwarded";
  if (changes && dirty.length) {
    throw refusal("sync-dirty", `${checkout} has uncommitted changes (${dirty.slice(0, 5).join(", ")}): commit or stash them first`, { checkout, dirty: dirty.length });
  }
  if (switching) {
    const elsewhere = (await listCheckouts(checkout, deps)).find((c) => c.branch === branch && !pathsEqual(c.path, checkout));
    if (elsewhere) throw refusal("worktree-branch-checked-out", `${branch} is checked out in ${elsewhere.path}: sync that checkout instead`, { checkout, worktreePath: elsewhere.path });
    if (local) await git(["switch", branch], checkout, deps);
    else await git(["switch", "--create", branch, "--track", `origin/${branch}`], checkout, deps);
  }
  if (action === "fast-forwarded") await git(["merge", "--ff-only", `refs/remotes/origin/${branch}`], checkout, deps);
  // HEAD moved only by a switch or a fast-forward.
  const to = changes ? await commitOf("HEAD", checkout, deps) : from;

  const result = {
    checkout,
    branch,
    ...(switching ? { switchedFrom: current } : {}),
    action,
    from,
    to,
    ...(action === "ahead" ? { note: `${branch} has commits origin/${branch} doesn't: nothing to fast-forward` } : {}),
    ...(dirty.length ? { dirty: dirty.length } : {}),
    ...(held.warnings.length ? { warnings: held.warnings } : {}),
  };
  if (restart) result.watcher = await (deps.restart ?? restartWatcher)({ oldHead }, deps);
  return result;
}

/**
 * After a merge landed: sync each checkout (runSync), one by one; one that refuses is reported (`ok: false`
 * with its `error` and `code`), never retried. `deps.sync` replaces runSync (tests). `clean` redacts an error.
 */
export async function runSyncs(paths, deps = {}, clean = (m) => m, onStep = null) {
  const synced = [];
  for (const p of paths) {
    onStep?.();
    try {
      synced.push({ ok: true, ...(await (deps.sync ?? runSync)({ repoPath: p }, deps)) });
    } catch (e) {
      synced.push({ ok: false, repoPath: p, error: clean(e?.message ?? String(e)), ...(e?.code ? { code: e.code } : {}) });
    }
    onStep?.();
  }
  return synced;
}
