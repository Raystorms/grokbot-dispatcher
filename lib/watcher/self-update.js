/**
 * The tray's Update: the watcher fast-forwards this install's own repository to origin/main (lib/repo/sync.js, so
 * never over uncommitted changes, a diverged branch or a thread that holds the checkout; it never resets, cleans or
 * forces anything) and, when the code moved, has a detached `watch --restart` (run from the new code) stop it and
 * start a fresh watcher, which starts its own tray. The outcome is the pid record's `update` field, which the tray
 * helpers show; across the restart it travels in `watch.update.json`, read once by the new watcher.
 */
import { spawn } from "node:child_process";
import { unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { redactedError, redactSecrets } from "../redact.js";
import { oneLine } from "../text.js";
import { watcherUpdatePath } from "../paths.js";
import { readJsonSafe, writeJsonAtomic } from "../json-store.js";
import path from "node:path";
import { normalizePathNative } from "../fs-paths.js";
import { branchOf, git } from "../repo/git.js";
import { INSTALL_DIR, installHead, runSync } from "../repo/sync.js";
import { BIN_PATH } from "./supervisor.js";

/** The branch Update follows. */
export const UPDATE_BRANCH = "main";
/** How long the new watcher still shows a restart's "Updated to …" (a handoff older than this is dropped). */
export const HANDOFF_MAX_AGE_MS = 10 * 60_000;
/** A watcher still running this long after it started its restarter wasn't restarted: Update is offered again. */
export const RESTART_TIMEOUT_MS = 60_000;
const MESSAGE_MAX = 80;

/** A commit sha as its first 7 characters ("?" when unknown). */
export const short = (sha) => (sha ? String(sha).slice(0, 7) : "?");
const clip = (text) => oneLine(redactSecrets(String(text ?? "")), MESSAGE_MAX);

/** What the tray says for each refusal (the full reason goes to watch.log). */
const REFUSED = {
  "update-not-git": () => "Not updated: this install isn't a git checkout",
  "update-detached": () => `Not updated: no branch checked out (not ${UPDATE_BRANCH})`,
  "update-not-main": (d) => `Not updated: on ${d.branch}, not ${UPDATE_BRANCH}`,
  "update-linked-worktree": () => "Not updated: this install is a linked worktree",
  "sync-dirty": () => "Not updated: uncommitted changes",
  "sync-diverged": () => `Not updated: ${UPDATE_BRANCH} has diverged from origin/${UPDATE_BRANCH}`,
  "sync-held": () => "Not updated: a thread holds this checkout",
  "sync-branch-missing": () => `Not updated: origin has no ${UPDATE_BRANCH}`,
};

function refusal(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.details = details;
  return err;
}

/**
 * One Update of this install. `stale`: the code on disk is newer than the running watcher's (a pull made by hand),
 * so a checkout already up to date still needs a restart. Never throws.
 * `deps`: installDir, and runSync's (run, holders).
 * @returns {Promise<{ state: "up-to-date" | "restart" | "refused" | "failed", message: string, code?: string, error?: string, from?: string, to?: string }>}
 */
export async function updateInstall({ stale = false, auto = false } = {}, deps = {}) {
  const dir = deps.installDir ?? INSTALL_DIR;
  try {
    let checkout;
    let linked;
    try {
      ({ checkout, linked } = await checkoutLayout(dir, deps));
    } catch (e) {
      throw refusal("update-not-git", `${dir} is not a git checkout: ${e?.message ?? e}`);
    }
    const branch = await branchOf(checkout, deps);
    if (!branch) throw refusal("update-detached", `${checkout} has no branch checked out`);
    if (branch !== UPDATE_BRANCH) throw refusal("update-not-main", `${checkout} is on ${branch}; Update only follows ${UPDATE_BRANCH}`, { branch });
    // The auto-update never moves a worktree: only an install that is its repository's main checkout.
    if (auto && linked) {
      throw refusal("update-linked-worktree", `${checkout} is a linked worktree of its repository; the auto-update only follows a main checkout`);
    }
    const r = await runSync({ repoPath: checkout, branch: UPDATE_BRANCH, known: { checkout, current: branch } }, deps);
    // runSync refuses changes only when it moves the branch; a restart for stale code would load them just the same.
    if (r.action !== "fast-forwarded" && stale && r.dirty) {
      throw refusal("sync-dirty", `${checkout} has uncommitted changes to tracked files (${r.dirty}): a restart would run them, so it is left alone`);
    }
    if (r.action === "fast-forwarded" || stale) {
      return { state: "restart", message: `Restarting on ${short(r.to)}…`, from: r.from, to: r.to };
    }
    const ahead = r.action === "ahead" ? ` (ahead of origin/${UPDATE_BRANCH})` : "";
    return { state: "up-to-date", message: `Up to date at ${short(r.to)}${ahead}`, from: r.from, to: r.to };
  } catch (e) {
    const error = redactedError(e);
    const say = REFUSED[e?.code];
    if (say) return { state: "refused", code: e.code, message: clip(say(e.details ?? {})), error };
    return { state: "failed", message: clip(`Update failed: ${error}`), error };
  }
}

/**
 * The checkout that holds `dir` (its real top-level path) and whether it is a linked worktree (`git worktree add`)
 * rather than its repository's main checkout, from one git call.
 */
async function checkoutLayout(dir, deps) {
  const [top, gitDir, commonDir] = (await git(["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], dir, deps)).trim().split(/\r?\n/);
  return { checkout: normalizePathNative(top.trim()), linked: path.resolve(dir, gitDir) !== path.resolve(dir, commonDir) };
}

/**
 * Starts `watch --restart` from this install's bin (the code the update brought), detached so it outlives this
 * watcher, which it stops. Resolves with its pid once it runs; rejects when it can't start (spawn reports that
 * asynchronously, e.g. ENOENT).
 */
export function spawnRestarter(deps = {}) {
  const child = (deps.spawn ?? spawn)(deps.execPath ?? process.execPath, [deps.binPath ?? BIN_PATH, "watch", "--restart"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    // Not the watcher's folder: the restarter must not pin anything.
    cwd: homedir(),
  });
  child.unref?.();
  return new Promise((resolve, reject) => {
    child.once("spawn", () => resolve(child.pid));
    child.once("error", reject);
  });
}

/** Records what the restart is for, for the next watcher (takeUpdateHandoff). */
export function writeUpdateHandoff(handoff, deps = {}) {
  writeJsonAtomic(deps.handoffFile ?? watcherUpdatePath(), handoff);
}

function dropHandoff(deps) {
  try {
    unlinkSync(deps.handoffFile ?? watcherUpdatePath());
  } catch {
    /* none */
  }
}

/**
 * A new watcher's side of the restart: the handoff the previous one left, read once and removed. Returns the pid
 * record's `update` (`updated`, or `restarted` when only the running code was behind) when the install's HEAD is the
 * commit the restart was for and it is recent; null otherwise.
 */
export async function takeUpdateHandoff(deps = {}) {
  const h = readJsonSafe(deps.handoffFile ?? watcherUpdatePath(), () => null);
  if (!h) return null;
  dropHandoff(deps);
  const now = deps.now?.() ?? Date.now();
  const age = now - Date.parse(h.at ?? "");
  if (!(age >= 0 && age < HANDOFF_MAX_AGE_MS)) return null;
  const head = await (deps.head ?? installHead)(deps);
  if (!head || head !== h.to) return null;
  const moved = h.from && h.from !== h.to;
  return {
    state: moved ? "updated" : "restarted",
    message: moved ? `${h.auto ? "Auto-updated" : "Updated"} to ${short(head)}` : `Restarted on ${short(head)}`,
    from: h.from ?? null,
    to: head,
    ...(h.auto ? { auto: true } : {}),
    at: new Date(now).toISOString(),
  };
}

/**
 * The watcher's Update action. `run()` does one update at a time (a click while one runs is ignored): it sets
 * `status.update` to `running`, then to the outcome, and on `restart` leaves the handoff and starts the restarter
 * (`restarting`; this watcher is about to be stopped, so it takes no other Update). A restarter that can't start, or
 * that hasn't stopped this watcher within RESTART_TIMEOUT_MS, ends it as `failed`, and Update is offered again.
 * `writeStatus` writes the pid record. `deps`: isStale, spawnRestart, writeHandoff, now, later (setTimeout)
 * and updateInstall's.
 */
export function createSelfUpdater({ status, writeStatus = () => {}, log = () => {} }, deps = {}) {
  let busy = false;
  // A restart that failed after the checkout moved is still owed: the next Update restarts even when the code stamp
  // didn't move (a fast-forward that changed only assets, such as the tray icons).
  let restartOwed = false;
  const now = () => new Date(deps.now?.() ?? Date.now()).toISOString();
  const set = (update) => {
    status.update = { ...update, at: now() };
    writeStatus();
  };
  /** The last auto-update's outcome, logged only when it changes (a check every few minutes says the same). */
  let lastAuto = null;
  const run = async ({ auto = false, isIdle = null } = {}) => {
    if (busy) {
      if (!auto) log("update-busy");
      return status.update;
    }
    busy = true;
    if (!auto) {
      set({ state: "running", message: "Updating…" });
      log("update-start");
    }
    // The auto-update restarts only for what it fast-forwarded (or a restart still owed): never for a hand pull.
    const r = await (deps.updateInstall ?? updateInstall)({ stale: restartOwed || (!auto && Boolean(deps.isStale?.())), auto }, deps);
    const { message, error, ...fields } = r;
    if (!auto) log("update-done", { ...fields, ...(error ? { error } : {}) });
    else {
      const said = JSON.stringify([r.state, r.code ?? null, r.to ?? null]);
      if (r.state === "restart" || said !== lastAuto) log("auto-update-done", { ...fields, ...(error ? { error } : {}) });
      lastAuto = said;
    }
    if (auto && r.state !== "restart") {
      // Nothing moved: the tray keeps showing what it showed (a failure is in watch.log).
      busy = false;
      return status.update;
    }
    if (auto && isIdle && !isIdle()) {
      // Work started while it fetched: the restart waits for the next idle check (owed, so that one restarts).
      restartOwed = true;
      log("auto-update-restart-deferred", { to: r.to });
      busy = false;
      return status.update;
    }
    if (r.state !== "restart") {
      set({ state: r.state, message, ...(r.code ? { code: r.code } : {}), ...(r.to ? { head: r.to } : {}) });
      busy = false;
      return status.update;
    }
    const restartFailed = (why) => {
      restartOwed = true;
      dropHandoff(deps);
      const err = redactSecrets(why);
      log("update-restart-failed", { error: err });
      set({ state: "failed", message: clip(`Updated to ${short(r.to)}, but the restart failed: ${err}`), head: r.to });
      busy = false;
    };
    try {
      (deps.writeHandoff ?? writeUpdateHandoff)({ from: r.from ?? null, to: r.to, pid: process.pid, at: now(), ...(auto ? { auto: true } : {}) }, deps);
      const restarter = await (deps.spawnRestart ?? spawnRestarter)(deps);
      log("update-restart", { restarterPid: restarter ?? null, to: r.to });
      set({ state: "restarting", message, head: r.to });
    } catch (e) {
      restartFailed(e?.message ?? String(e));
      return status.update;
    }
    // The restarter stops this process; still here after the timeout, it didn't (e.g. it crashed on start).
    const timer = (deps.later ?? setTimeout)(
      () => restartFailed("this watcher is still running (see watch.log)"),
      RESTART_TIMEOUT_MS,
    );
    timer?.unref?.();
    return status.update;
  };
  return { run };
}

/**
 * The auto-update: every `everyMs` (settings.json `autoUpdateMinutes`, lib/state/settings.js autoUpdateSettings) the
 * watcher runs the tray's Update by itself (`run({ auto: true })`), only while it is idle (`isIdle`: no wake on its
 * way or waiting to go, no thread of a bot mid-turn, no queued merge being worked), so a merge on one computer reaches
 * the other computer's install without a bot's call. It is that same Update: fast-forward only, this install's own
 * checkout on main only, never over uncommitted changes, a diverged branch or a thread that holds the checkout, and it
 * never touches a worktree. Off when `enabled()` says so (re-read each time) and in a dry run. Never throws.
 * `deps`: every (setInterval), later.
 */
export function createAutoUpdater({ update, isIdle, enabled = () => true, everyMs, log = () => {} }, deps = {}) {
  let waiting = false;
  async function tick() {
    try {
      if (!enabled()) return "off";
      if (!isIdle()) {
        if (!waiting) log("auto-update-wait-busy");
        waiting = true;
        return "busy";
      }
      waiting = false;
      await update();
      return "ran";
    } catch (e) {
      log("auto-update-failed", { error: redactedError(e) });
      return "failed";
    }
  }
  return {
    tick,
    start() {
      const timer = (deps.every ?? setInterval)(tick, everyMs);
      timer?.unref?.();
      return timer;
    },
  };
}
