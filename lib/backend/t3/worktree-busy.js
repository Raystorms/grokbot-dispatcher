import { statSync } from "node:fs";
import path from "node:path";
import { getShellSnapshot, getThreadSnapshot } from "./client.js";
import { threadsNearBot } from "../../state/thread-claim.js";
import { listThreads } from "../../state/thread-store.js";
import { listWorkerCheckouts, silentThreadCheckouts } from "../../state/worker-checkouts.js";
import { findActiveRun } from "./thread-control.js";
import { isThreadSettled } from "./thread-manage.js";
import { projectionFromDetail } from "./thread-wait.js";
import { runGit } from "../../worktree/git-runner.js";
import { isPathBusy } from "../../worktree/paths.js";
import { normalizePathForCompare, normalizePathNative, pathsEqual } from "../../fs-paths.js";
import { recordBackend } from "../default.js";
import { createBusyWorktrees } from "../../sessions/busy-worktrees.js";
import { idleCandidates, moveIdleThreads } from "./worktree-idle.js";
import { t3ServerState } from "./health.js";

const NON_BUSY_SHELL_STATUSES = new Set(["idle", "settled", "archived", "deleted"]);
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting", "queued"]);

/**
 * Whether a thread has an active turn (guards switching branches in a shared project checkout).
 * Worktree reuse uses the stricter worktreeHoldVerdict.
 * @param {object} params
 * @param {object} [params.shellThread] entry from GET /shell threads list
 * @param {object} [params.detail] GET /threads/:id body
 */
export function isThreadBlockingWorktreeReuse({ shellThread, detail }) {
  const shellStatus = String(shellThread?.status ?? "").toLowerCase();
  if (shellStatus && NON_BUSY_SHELL_STATUSES.has(shellStatus)) {
    return { busy: false, reason: `thread shell status is ${shellThread.status}` };
  }
  if (shellStatus === "deleted") {
    return { busy: false, reason: "thread deleted in shell" };
  }

  const projection = projectionFromDetail(detail);
  const active = findActiveRun(projection);
  if (active && ACTIVE_RUN_STATUSES.has(active.status)) {
    return { busy: true, reason: `thread has active run (${active.status})` };
  }

  const pending = (projection?.runtimeRequests ?? []).filter((r) => r.status === "pending");
  if (pending.length > 0) {
    const kind = pending[0].kind ?? "request";
    return { busy: true, reason: `thread awaiting ${kind}` };
  }

  if (hasQueuedOutboundWork(projection)) {
    return { busy: true, reason: "thread has queued work" };
  }

  if (shellStatus) {
    return { busy: false, reason: `thread shell status is ${shellThread.status}` };
  }

  return { busy: false, reason: "thread idle" };
}

function hasQueuedOutboundWork(projection) {
  const runs = projection?.runs ?? [];
  if (runs.some((r) => r.status === "queued")) return true;
  const messages = projection?.messages ?? [];
  return messages.some((m) => {
    const s = String(m?.status ?? m?.dispatchStatus ?? "").toLowerCase();
    return s === "queued" || s === "pending_dispatch";
  });
}

/** The shell hides held queues and some internal runs. An unreadable projection is no proof of idleness. */
async function idleBlocker(group, deps) {
  for (const id of group.threads.keys()) {
    try {
      const detail = await (deps.getThreadSnapshot ?? getThreadSnapshot)(deps.token, id, deps);
      const projection = projectionFromDetail(detail);
      if (!Array.isArray(projection?.runs)) return "thread runs could not be verified";
      const verdict = isThreadBlockingWorktreeReuse({ detail });
      if (verdict.busy) return verdict.reason;
    } catch (error) {
      if (error?.code === "t3-auth") throw error;
      return "thread runs could not be verified";
    }
  }
  return null;
}

/**
 * Whether a thread keeps its worktree. A thread that is not settled keeps it even when idle, so a
 * follow-up still sees the same code; only settled, archived or deleted threads release it. A
 * subagent thread (`lineage.relationshipToParent: "subagent"`) is never settled on its own: with
 * nothing running or waiting, it lets go when its root thread (looked up in `byId`, the shell's
 * threads by id) is settled or archived. A root missing from `byId` was most likely deleted, but may
 * only be outside this snapshot: the subagent lets go with `uncertain: true`, so its worktree can be
 * reused when clean and merged but its leftovers are never discarded. Without `byId` a subagent is
 * judged like any thread.
 * @param {object} shellThread entry from GET /shell (threads or archivedThreads)
 * @param {Map<string, object>} [byId]
 */
export function worktreeHoldVerdict(shellThread, byId) {
  const { idle, ...own } = ownHoldVerdict(shellThread);
  if (!idle || !byId) return own;
  const lineage = shellThread.lineage;
  const rootId = lineage?.relationshipToParent === "subagent" ? (lineage.rootThreadId ?? lineage.parentThreadId) : null;
  if (!rootId || rootId === shellThread.id) return own;
  const root = byId.get(rootId);
  if (!root) return { holds: false, uncertain: true, reason: `subagent of a thread T3 no longer lists (${rootId})` };
  const { idle: _idle, ...rootVerdict } = ownHoldVerdict(root);
  return rootVerdict.holds ? own : { holds: false, reason: `subagent of a released thread (${rootId}: ${rootVerdict.reason})` };
}

/** A run was asked of the thread after it was settled: its settled mark may be stale. */
function ranAfterSettled(t) {
  const settled = Date.parse(t.settledAt ?? "");
  const ran = Date.parse(t.latestRunRequestedAt ?? "");
  return Number.isFinite(settled) && Number.isFinite(ran) && ran > settled;
}

/** `idle`: it holds only because nobody settled it (nothing running or waiting). */
function ownHoldVerdict(shellThread) {
  if (!shellThread || shellThread.deletedAt != null) return { holds: false, reason: "thread deleted" };
  const status = String(shellThread.status ?? "").toLowerCase();
  if (shellThread.activeRunId != null || ACTIVE_RUN_STATUSES.has(status)) {
    return { holds: true, reason: `thread ${shellThread.id} has an active run (${shellThread.status})` };
  }
  if (shellThread.pendingRuntimeRequest?.id) {
    return { holds: true, reason: `thread ${shellThread.id} is waiting on ${shellThread.pendingRuntimeRequest.kind === "user_input" ? "a question" : "an approval"}` };
  }
  if (shellThread.archivedAt != null) return { holds: false, reason: "thread archived" };
  if (isThreadSettled(shellThread)) return { holds: false, reason: "thread settled" };
  return { holds: true, idle: true, reason: `thread ${shellThread.id} is not settled (${shellThread.status ?? "idle"})` };
}

/**
 * Resolve worktree paths that must not be reused (claims + threads that are not settled,
 * archived or deleted). Every T3 thread pointing at the path counts, not only this bot's.
 * `heldPaths` are the ones a thread holds, apart from this bot's own claims (a claimed worktree is
 * still this bot's to resume); when T3 can't be asked, every path this bot logged a thread on.
 * A thread's reason wins over the claim's in `pathReasons`. `threadsChecked` is true only when T3's
 * thread list was read, so `heldPaths` is complete. `releasedPaths` are the ones some T3 thread
 * pointed at and every such thread has let go of (settled, archived or deleted), none held or
 * claimed, not a T3 project's own folder, no subagent there whose root T3 no longer lists, and no
 * session of any bot on another backend: their work is done, so they can be reused even with
 * changes or unmerged commits (empty unless `threadsChecked`). `idleByPath` lists this bot’s finished threads
 * eligible for a safe branch switch only. These stay in heldPaths for same-branch requests.
 * @returns {Promise<{ busyPaths: Set<string>, heldPaths: Set<string>, releasedPaths: Set<string>, threadsChecked: boolean, pathReasons: Map<string, string>, t3Reachable: boolean, warning?: string }>}
 */
export async function resolveBusyWorktreePaths(botId, deps = {}) {
  const releasedPaths = new Set();
  let t3Reachable = true;
  let warning;

  const nowMs = deps.nowMs ?? Date.now();
  // The bot's active claims, and `hold` (the first reason given for a path stays), as the CLI backends have them.
  const { hold, result } = createBusyWorktrees(botId, { ...deps, nowMs });
  const { busyPaths, heldPaths, pathReasons } = result();

  const logged = threadsNearBot(botId, deps).filter((t) => t.worktreePath && t.threadId);
  // A thread this bot runs on another backend (a Claude Code session) is not in T3's shell, so T3 can't tell whether
  // it is settled: it holds its worktree until its record is Settled (settled, or found archived or deleted in its
  // backend). A Settled record holds nothing, here or when T3 can't be asked (markLoggedBusy).
  for (const rec of logged) {
    if (recordBackend(rec) !== "t3" && !isReleasedRecord(rec)) hold(rec.worktreePath, `logged ${recordBackend(rec)} thread ${rec.threadId} (its backend isn't asked here)`);
  }
  const records = logged.filter((rec) => recordBackend(rec) === "t3");
  // A second checkout a thread asked for (`worktree --worker`) and wasn't heard from in for a day: its until it is settled.
  const second = silentThreadCheckouts({ ...deps, nowMs });
  const markLoggedBusy = (reason) => {
    for (const rec of records) if (!isReleasedRecord(rec)) hold(rec.worktreePath, reason);
    for (const c of second) hold(c.path, reason);
  };

  const token = deps.token;
  if (!token) {
    if (records.length > 0 || second.length > 0) {
      t3Reachable = false;
      warning = "T3 token not available; treating all logged worktree threads as busy (conservative).";
      markLoggedBusy("logged thread (no T3 token to verify it is settled)");
    }
    return { busyPaths, heldPaths, releasedPaths, threadsChecked: false, pathReasons, t3Reachable, warning };
  }

  let shell = deps.shell;
  if (!shell) {
    try {
      const getShell = deps.getShellSnapshot ?? getShellSnapshot;
      shell = await getShell(token, deps);
    } catch (e) {
      if (e?.code === "t3-auth") throw e;
      t3Reachable = false;
      warning = `Could not reach T3 shell API (${e?.message ?? e}); treating logged worktree threads as busy.`;
      markLoggedBusy("logged thread (T3 unreachable)");
      return { busyPaths, heldPaths, releasedPaths, threadsChecked: false, pathReasons, t3Reachable, warning };
    }
  }

  const releaseId = deps.releaseThreadId ?? null;
  const allThreads = [...(shell.threads ?? []), ...(shell.archivedThreads ?? [])].map((t) =>
    releaseId && t.id === releaseId && ownHoldVerdict(t).idle ? { ...t, settledAt: new Date(nowMs).toISOString() } : t,
  );
  const byId = new Map(allThreads.map((t) => [t.id, t]));
  /** [path, shellThread] pairs: threads that point at a worktree, plus this bot's logged ones. */
  const pairs = [];
  for (const t of allThreads) if (t.worktreePath) pairs.push([t.worktreePath, t]);
  for (const rec of records) {
    const t = byId.get(rec.threadId);
    if (t) pairs.push([rec.worktreePath, t]); // missing from the shell = deleted
  }

  const allRecords = listThreads({}, deps);
  const idle = idleCandidates(botId, allRecords, byId, deps);
  const pointedAt = new Set();
  // Not held, but not shown to be done with either: reusable only when clean and merged, never
  // discarded. A T3 project's own folder is one (threads may run there with no worktree of their
  // own, which the pairs above don't see), and so is a worktree any bot's session on another backend
  // (Claude Code, Codex) was launched in, as T3 can't see those.
  const notReleased = new Set(liveProjects(shell).map((p) => normalizePathNative(p.workspaceRoot)));
  for (const [wtPath, thread] of pairs) {
    const p = normalizePathNative(wtPath);
    const verdict = worktreeHoldVerdict(thread, byId);
    if (verdict.holds && !idle.add(thread, p)) hold(p, verdict.reason);
    if (verdict.uncertain || ranAfterSettled(thread)) notReleased.add(p);
    pointedAt.add(p);
  }
  for (const rec of allRecords) {
    if (rec.worktreePath && recordBackend(rec) !== "t3") notReleased.add(normalizePathNative(rec.worktreePath));
  }
  for (const c of second) {
    const verdict = worktreeHoldVerdict(byId.get(c.threadId), byId);
    if (verdict.holds) hold(c.path, verdict.reason);
  }
  // What a worker left uncommitted since the thread let go of the worktree, nobody has settled: it is never discarded.
  for (const c of listWorkerCheckouts(deps)) if (isPathBusy(c.path, pointedAt) && hasChanges(c.path, deps)) notReleased.add(normalizePathNative(c.path));
  // Idle is a separate, non-destructive option for a different branch. Never discard or resume in place.
  const idleByPath = {};
  for (const group of idle.groups.values()) {
    const p = group.path;
    if (isPathBusy(p, notReleased)) hold(p, "idle thread shares this checkout with another workspace");
    if (isPathBusy(p, heldPaths)) continue;
    heldPaths.add(p);
    notReleased.add(p);
    idleByPath[p] = {
      branch: group.branch, threadIds: [...group.threads.keys()].sort(),
      blocker: () => idleBlocker(group, deps),
      move: () => moveIdleThreads(group, deps),
    };
  }
  // Compare the same native and resolved paths as isPathBusy, but resolve each exclusion once
  // for this snapshot. A history of settled threads otherwise repeats thousands of disk probes.
  const excluded = new Set([...busyPaths, ...notReleased]);
  const resolved = new Set(Array.from(excluded, (p) => normalizePathForCompare(p)));
  for (const p of pointedAt) if (!excluded.has(p) && !resolved.has(normalizePathForCompare(p))) releasedPaths.add(p);

  return { busyPaths, heldPaths, releasedPaths, idleByPath, threadsChecked: true, pathReasons, t3Reachable, warning };
}

/** Whether the checkout has uncommitted changes; one git can't say it of counts as having some. */
function hasChanges(dir, deps) {
  try {
    return runGit(["--no-optional-locks", "status", "--porcelain"], dir, deps).trim() !== "";
  } catch {
    return true;
  }
}

/** The shell's projects that exist and have a folder. */
function liveProjects(shell) {
  return (shell.projects ?? []).filter((p) => p?.workspaceRoot && !p.deletedAt);
}

/** A thread store record in the Settled state: settled, or already archived or deleted in its backend when settled. */
const isReleasedRecord = (rec) => rec?.state === "settled";

/** Every bot's Active threads in the thread store on `backend` that `match` takes, each with its bot (Settled ones hold nothing). */
function loggedThreads(backend, match, deps) {
  return listThreads({ backend, state: "active" }, deps).filter((rec) => rec.threadId && match(rec));
}

/** Every bot's Active threads in the thread store on `backend` whose worktree is `wtPath`. */
function loggedThreadsOn(wtPath, backend, deps = {}) {
  return loggedThreads(backend, (rec) => rec.worktreePath && pathsEqual(rec.worktreePath, wtPath), deps);
}

/** A repository's main checkout (its `.git` is a folder), where a T3 project's own folder is; a linked worktree's `.git` is a file. */
function isMainCheckout(p) {
  try {
    return statSync(path.join(p, ".git")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The T3 threads, any bot's or none, that hold the checkout at `wtPath` (`worktrees.holders`): one whose worktree it
 * is and that is not settled, archived or deleted (worktreeHoldVerdict), and, when it is a project's own folder (its
 * workspaceRoot), a thread of that project running there (no worktree of its own) with an active run or a pending
 * request. When T3 can't be asked (no key, unreachable), it depends on why (t3ServerState, `deps.serverState`):
 * - T3 isn't running at all (no runtime file, or its port refuses the connection): none of its threads can have a turn
 *   going, so none holds the checkout (`checked: false`, `stopped: true`, with `warning`);
 * - T3 runs but the request failed, or that can't be told (a timeout): every logged T3 thread on the worktree holds
 *   it, and in a main checkout every logged T3 thread launched in its project's folder too (`checked: false`, with
 *   `warning`).
 * @returns {Promise<{ holders: { threadId: string, reason: string }[], checked: boolean, stopped?: boolean, warning?: string }>}
 */
export async function worktreeHolders(token, wtPath, deps = {}) {
  const fallback = async (why) => {
    if ((await (deps.serverState ?? t3ServerState)({}, deps)) === "stopped") {
      return { holders: [], checked: false, stopped: true, warning: "T3 is not running, so none of its threads can have a turn going: its logged threads don't hold this checkout" };
    }
    const holders = loggedThreadsOn(wtPath, "t3", deps).map((rec) => ({ threadId: rec.threadId, reason: `logged T3 thread ${rec.threadId} (${why}, so it can't be shown settled)` }));
    // A thread launched in a project's own folder logs no path, and which folder its project has is T3's to say: in
    // a main checkout, any such thread may be running here.
    if (isMainCheckout(wtPath)) {
      for (const rec of loggedThreads("t3", (r) => !r.worktreePath, deps)) {
        holders.push({ threadId: rec.threadId, reason: `logged T3 thread ${rec.threadId} runs in its project's folder, which may be this one (${why}, so it can't be shown idle)` });
      }
    }
    return { holders, checked: false, warning: `T3 could not be asked (${why}): its logged threads that may run in this checkout count as holding it` };
  };
  if (!token) return fallback("no T3 key");
  let shell;
  try {
    shell = deps.shell ?? (await (deps.getShellSnapshot ?? getShellSnapshot)(token, deps));
  } catch (e) {
    return fallback(e?.message ?? String(e));
  }
  const holders = [];
  const threads = [...(shell.threads ?? []), ...(shell.archivedThreads ?? [])];
  const byId = new Map(threads.filter((t) => t?.id).map((t) => [t.id, t]));
  for (const t of threads) {
    if (!t?.worktreePath || !pathsEqual(t.worktreePath, wtPath)) continue;
    const verdict = worktreeHoldVerdict(t, byId);
    // A subagent whose root T3 no longer lists isn't shown to be done: it still holds a checkout here.
    if (verdict.holds || verdict.uncertain) holders.push({ threadId: t.id, reason: verdict.reason });
  }
  const projects = new Set(liveProjects(shell).filter((p) => pathsEqual(p.workspaceRoot, wtPath)).map((p) => p.id));
  for (const t of shell.threads ?? []) {
    if (t?.worktreePath || !projects.has(t?.projectId) || t.deletedAt != null) continue;
    const status = String(t.status ?? "").toLowerCase();
    if (t.activeRunId != null || ACTIVE_RUN_STATUSES.has(status)) holders.push({ threadId: t.id, reason: `thread ${t.id} has an active run in the project folder (${t.status})` });
    else if (t.pendingRuntimeRequest?.id) holders.push({ threadId: t.id, reason: `thread ${t.id} is waiting on a request in the project folder` });
  }
  return { holders, checked: true };
}

/**
 * Refuse branch switch when any thread on this project still has an active turn (shared root checkout).
 */
export async function assertNoActiveTurnOnProject(token, projectId, deps = {}) {
  const getShell = deps.getShellSnapshot ?? getShellSnapshot;
  const shell = deps.shell ?? await getShell(token, deps);
  const threads = (shell.threads ?? []).filter((t) => t.projectId === projectId);
  const getDetail = deps.getThreadSnapshot ?? getThreadSnapshot;

  for (const shellThread of threads) {
    const shellStatus = String(shellThread.status ?? "").toLowerCase();
    if (NON_BUSY_SHELL_STATUSES.has(shellStatus)) continue;

    let detail = deps.detailById?.[shellThread.id];
    if (detail === undefined) {
      detail = await getDetail(token, shellThread.id, deps);
    }
    const verdict = isThreadBlockingWorktreeReuse({ shellThread, detail });
    if (verdict.busy) {
      throw new Error(
        `Project has thread ${shellThread.id} with an active turn (${verdict.reason}); cannot switch branches for launch.`,
      );
    }
  }
}
