/**
 * The setup page's watcher controls (its Config tab; on Linux, which has no tray, they stand in for it): the
 * watcher's status with this install's checkout (its HEAD, and how far it is from origin/main as of the last fetch:
 * local refs only, so a poll never reaches the network), and **Start**, **Stop**, **Update** and **Check for
 * updates**. Each runs the code its CLI command runs: Start `watch` (ensureWatcherRunning), Stop `watch --stop`
 * (stopWatcher: by the watcher's pid record, never by image name), Update the tray's Update and `sync
 * --restart-watcher` (updateInstall, then restartWatcher: the same refusals over uncommitted changes, a diverged
 * main or a thread that holds the checkout), Check a `git fetch` of origin. The page is its own process, and the
 * watcher it starts is detached from it, so neither one's end takes the other along.
 */
import { pathsEqual } from "../worktree/paths.js";
import { redactSecrets } from "../redact.js";
import { BIN_PATH, ensureWatcherRunning, stopWatcher, watcherStatus } from "../watcher/supervisor.js";
import { UPDATE_BRANCH, updateInstall, writeUpdateHandoff } from "../watcher/self-update.js";
import { awaitWatcher, INSTALL_DIR, restartWatcher } from "../repo/sync.js";
import { branchOf, checkoutRoot, commitOf, fetchOrigin, git } from "../repo/git.js";

/** What `POST /api/watcher` takes. */
export const WATCHER_ACTIONS = Object.freeze(["start", "stop", "update", "check"]);

/** How long the install's git facts serve the page's polls (each action reads them again at once). */
export const INSTALL_TTL_MS = 30_000;

const short = (sha) => (sha ? String(sha).slice(0, 7) : "?");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * This install's checkout as the page shows it, from local refs only (no fetch): `{ git, branch, head, originHead,
 * behind, ahead }`, `behind` being the commits origin/main has that HEAD doesn't (null when there is no origin/main
 * ref). `git: false` when the install isn't a git checkout. Never throws. `deps`: installDir, run.
 */
export async function installInfo(deps = {}) {
  let checkout;
  try {
    checkout = await checkoutRoot(deps.installDir ?? INSTALL_DIR, deps);
  } catch {
    return { git: false, branch: null, head: null, originHead: null, behind: null, ahead: null };
  }
  const [branch, head, originHead] = await Promise.all([
    branchOf(checkout, deps),
    commitOf("HEAD", checkout, deps),
    commitOf(`refs/remotes/origin/${UPDATE_BRANCH}`, checkout, deps),
  ]);
  let behind = null;
  let ahead = null;
  if (head && originHead) {
    const out = await git(["rev-list", "--left-right", "--count", `${head}...${originHead}`], checkout, deps).catch(() => "");
    const m = /^(\d+)\s+(\d+)/.exec(String(out).trim());
    if (m) {
      ahead = Number(m[1]);
      behind = Number(m[2]);
    }
  }
  return { git: true, branch, head, originHead, behind, ahead };
}

/** Whether the running watcher is this install's (a record from before binPath was kept counts as this one's). */
function ownWatcher(w, binPath) {
  return !w.binPath || pathsEqual(w.binPath, binPath);
}

/**
 * The controls of one page. `status()` adds to the page's status: `install` (installInfo, kept INSTALL_TTL_MS, with
 * `fetchedAt` once this page fetched), `ownWatcher` (the running watcher is this install's), `busy` (the action under
 * way, if any) and `last` (the last action's result). `run({ action })` runs one action at a time (another while one
 * runs is refused) and resolves `{ action, state, message, ... }`: what it did, or why it refused (`code`, and the
 * full reason in `detail`). `deps`: watcherStatus, updateInstall, restartWatcher, installDir, binPath, now, and the
 * supervisor's (pidFile, lastFile, spawn, tryTakeSpawnLock, kill) and git's (run, holders).
 */
export function createWatcherControl(deps = {}) {
  const now = deps.now ?? Date.now;
  const binPath = deps.binPath ?? BIN_PATH;
  const readWatcher = () => (deps.watcherStatus ?? watcherStatus)(deps);
  let cached = null;
  let busy = null;
  let last = null;
  let fetchedAt = null;

  async function install(fresh = false) {
    if (!fresh && cached && now() - cached.at < INSTALL_TTL_MS) return cached.info;
    const info = await installInfo(deps);
    cached = { at: now(), info };
    return info;
  }

  async function start() {
    const before = readWatcher();
    if (before.running) return { state: "running", message: `The watcher is already running (pid ${before.pid})`, pid: before.pid };
    const started = ensureWatcherRunning({ ...deps, force: true });
    if (!started.started) {
      if (started.reason === "running") return { state: "running", message: `The watcher is already running (pid ${started.pid})`, pid: started.pid };
      return { state: "failed", message: `The watcher was not started: ${started.reason}` };
    }
    if (!(await awaitWatcher(started.pid, deps))) return { state: "failed", message: `The watcher (pid ${started.pid}) started but isn't running: see watch.log`, pid: started.pid };
    return { state: "started", message: `Watcher started (pid ${started.pid})`, pid: started.pid };
  }

  function stop() {
    const r = stopWatcher(deps);
    if (!r.wasRunning) return { state: "not-running", message: "The watcher wasn't running" };
    if (!r.stopped) return { state: "failed", message: `The watcher (pid ${r.pid}) could not be stopped`, pid: r.pid };
    return { state: "stopped", message: `Watcher stopped (pid ${r.pid}). Bots get no wakes until it runs again.`, pid: r.pid };
  }

  async function update() {
    const w = readWatcher();
    const own = w.running && ownWatcher(w, binPath);
    // The running watcher's code older than the checkout's (a pull made by hand): a restart is due even with nothing to fetch.
    const r = await (deps.updateInstall ?? updateInstall)({ stale: own && w.outdated === true }, deps);
    const heads = { from: r.from ?? null, to: r.to ?? null };
    // Up to date, or refused (the tray's short reason in `message`, the full one in `detail`), or failed.
    if (r.state !== "restart") return { state: r.state, message: r.message, ...(r.code ? { code: r.code } : {}), ...(r.error ? { detail: r.error } : {}), ...heads };
    const moved = Boolean(r.from && r.to && r.from !== r.to);
    const what = moved ? `Updated ${short(r.from)} → ${short(r.to)}` : `At ${short(r.to)}`;
    // Read again: the fetch takes a while, and a thread command may have started (or something stopped) the watcher meanwhile.
    const current = readWatcher();
    if (!current.running) return { state: "updated", message: `${what}. The watcher is stopped: Start runs the new code.`, ...heads };
    if (!ownWatcher(current, binPath)) return { state: "updated", message: `${what}. The running watcher (pid ${current.pid}) is another checkout's, so it was left running.`, ...heads };
    // The new watcher reads this once and shows "Updated to …" as after the tray's Update.
    try {
      writeUpdateHandoff({ from: r.from ?? null, to: r.to, pid: current.pid, at: new Date(now()).toISOString() }, deps);
    } catch {
      /* only the tray's note */
    }
    const restarted = await (deps.restartWatcher ?? restartWatcher)({ oldHead: r.from }, deps);
    if (!restarted.running) {
      return { state: "failed", message: `${what}, but the watcher didn't come back${restarted.reason ? ` (${restarted.reason})` : ""}: see watch.log, then Start`, ...heads, restarted };
    }
    return { state: moved ? "updated" : "restarted", message: `${what}; watcher restarted (pid ${restarted.oldPid ?? "?"} → ${restarted.newPid})`, ...heads, restarted };
  }

  async function check() {
    let checkout;
    try {
      checkout = await checkoutRoot(deps.installDir ?? INSTALL_DIR, deps);
    } catch {
      return { state: "refused", code: "update-not-git", message: "This install isn't a git checkout" };
    }
    await fetchOrigin(checkout, [], deps);
    fetchedAt = new Date(now()).toISOString();
    const info = await install(true);
    if (info.behind == null) return { state: "checked", message: `origin has no ${UPDATE_BRANCH}`, install: { ...info, fetchedAt } };
    const message = info.behind
      ? `origin/${UPDATE_BRANCH} is ${plural(info.behind, "commit")} ahead of ${short(info.head)}: Update fetches ${info.behind === 1 ? "it" : "them"}`
      : `Up to date with origin/${UPDATE_BRANCH} at ${short(info.head)}`;
    return { state: "checked", message, install: { ...info, fetchedAt } };
  }

  const ACTIONS = { start, stop, update, check };

  return {
    async status() {
      const w = readWatcher();
      return { install: { ...(await install()), fetchedAt }, ownWatcher: !w.running || ownWatcher(w, binPath), busy, last };
    },

    async run({ action } = {}) {
      if (!WATCHER_ACTIONS.includes(action)) throw new Error(`The action is one of ${WATCHER_ACTIONS.join(", ")}`);
      if (busy) {
        const err = new Error(`A watcher ${busy} is under way; try again when it is done`);
        err.code = "watcher-busy";
        throw err;
      }
      busy = action;
      let result;
      try {
        result = await ACTIONS[action]();
      } catch (e) {
        result = { state: "failed", message: redactSecrets(e?.message ?? String(e)) };
      } finally {
        busy = null;
        cached = null;
      }
      last = { action, at: new Date(now()).toISOString(), state: result.state, message: result.message };
      return { action, ...result };
    },
  };
}
