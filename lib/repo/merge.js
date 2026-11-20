import path from "node:path";
import { openThreadWorker } from "../backend/index.js";
import { botThreads } from "../state/thread-store.js";
import { recordBackend } from "../backend/default.js";
import { expandHome } from "../paths.js";
import { pathsEqual } from "../worktree/paths.js";
import { runGate } from "./gate.js";
import { gh, listCheckouts, viewPullRequest } from "./git.js";
import { repoOfUrl } from "./checks.js";
import { claimCliMerge, CLI_MERGING_STALE_MS, completeCliMerge, releaseCliMerge, touchCliMerge } from "./merge-queue.js";
import { installHead, restartWatcher, runSync } from "./sync.js";
import { assertNotInThread } from "./thread-guard.js";
import { configuredMergeMethod, DEFAULT_MERGE_METHOD, MERGE_METHODS, readSettings } from "../state/settings.js";
import { organizeThread } from "../sessions/thread-actions.js";

/**
 * `merge --bot <id> --pr <n> [--method merge|squash|rebase] [--repo-path <p>] [--sync <path>]... [--restart-watcher]`:
 * a lead bot's one call to land a pull request. The method is `--method`, else settings.json's `mergeMethod` (the
 * setup page's Config tab), else a merge commit (resolveMergeMethod). In order:
 * 1. refuses inside a dispatched thread's session or worktree (lib/repo/thread-guard.js): threads never self-merge;
 * 2. refuses a method the GitHub repository has turned off (`merge-method-not-allowed`, naming the ones it allows;
 *    never another method instead);
 * 3. runs the gate (lib/repo/gate.js) and refuses on any failed check (`gate-failed`, with the gate's results); the
 *    gate finds the PR's checkout by its head ref or, when the thread pushed under another name, its head commit;
 * 4. `gh pr merge <n> --merge|--squash|--rebase --match-head-commit <the gated head>`, so a head pushed after the gate
 *    is not merged; no branch is deleted;
 * 5. settles the bot's own threads that own the PR's branch (their worktree is its checkout, or another checkout of
 *    the same repository on that branch) and aren't settled yet (one archived in its backend is recorded as settled); their worktrees are kept for reuse;
 * 6. syncs each `--sync` checkout (lib/repo/sync.js), then restarts the watcher with `--restart-watcher`.
 * Steps 5 and 6 report what went wrong without undoing the merge.
 */

/**
 * The method a merge uses and where it came from: `given` (`--method`), else settings.json's `mergeMethod`, else
 * DEFAULT_MERGE_METHOD (a merge commit). A `given` method that isn't one of MERGE_METHODS throws.
 * @returns {{ method: string, source: "flag" | "config" | "default" }}
 */
export function resolveMergeMethod(given, settings = readSettings()) {
  if (given !== undefined && given !== null) {
    if (!MERGE_METHODS.includes(given)) throw new Error(`--method is one of ${MERGE_METHODS.join(", ")}`);
    return { method: given, source: "flag" };
  }
  const configured = configuredMergeMethod(settings);
  return configured ? { method: configured, source: "config" } : { method: DEFAULT_MERGE_METHOD, source: "default" };
}

/** gh's name for each method's switch in the repository's settings (`gh repo view --json`). */
const ALLOWED_FIELDS = { merge: "mergeCommitAllowed", squash: "squashMergeAllowed", rebase: "rebaseMergeAllowed" };

/**
 * The merge methods the GitHub repository allows (`gh repo view [<repo>] --json …`: `repo` as owner/name, else the one
 * `dir` is in), in MERGE_METHODS order; null when gh can't say (then `gh pr merge` itself refuses a method the
 * repository turned off).
 */
export async function allowedMergeMethods(dir, deps = {}, repo = null) {
  let data;
  try {
    data = JSON.parse(await gh(["repo", "view", ...(repo ? [repo] : []), "--json", Object.values(ALLOWED_FIELDS).join(",")], dir, deps));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || !Object.values(ALLOWED_FIELDS).every((k) => typeof data[k] === "boolean")) return null;
  return MERGE_METHODS.filter((m) => data[ALLOWED_FIELDS[m]]);
}

/**
 * Refuses (`merge-method-not-allowed`, naming the methods it allows) a method the repository turned off; another is
 * never used instead. `allowed` null (gh couldn't say) goes on: returns the warning, else no warnings.
 * @returns {string[]}
 */
export function methodAllowed({ method, source, allowed }) {
  if (allowed === null) return ["gh could not read which merge methods the repository allows: gh pr merge decides"];
  if (allowed.includes(method)) return [];
  const from = source === "flag" ? "--method" : source === "config" ? "settings.json's mergeMethod" : "the default";
  const err = new Error(
    allowed.length
      ? `Not merged: the repository doesn't allow ${method} merges (${from}); it allows ${allowed.join(", ")}. Pass --method ${allowed[0]}, or set the merge method on the setup page's Config tab.`
      : "Not merged: the repository allows no merge method (merge commits, squash and rebase are all off in its settings).",
  );
  err.code = "merge-method-not-allowed";
  err.details = { method, methodSource: source, allowedMethods: allowed };
  throw err;
}

/**
 * The bot's threads that own the PR, newest first, not settled: one whose worktree is the PR's checkout, or is
 * another checkout of the same repository with the PR's branch (or the local branch the gate found the PR's head on). A branch name alone never counts (another
 * repository may have a branch of that name), nor does a T3 thread in a project's own folder (T3 settles those
 * itself when their PR merges). A CLI session launched with no worktree is judged by the folder its backend reports.
 * One the bot keeps open (`keep-open`) is left unsettled (`keptOpen`): the watcher would only unsettle it again.
 */
async function settleOwners({ bot, branch, localBranch, checkout, checkouts }, deps) {
  const settled = [];
  const keptOpen = [];
  const warnings = [];
  const ofRepo = (p) => p && checkouts.some((c) => pathsEqual(c.path, p));
  // The PR's head branch, or the local branch the gate found its head on (a thread may push under another name).
  const ownsBy = (wt, br) => Boolean(wt) && (pathsEqual(wt, checkout) || (ofRepo(wt) && Boolean(br) && (br === branch || br === localBranch)));
  // A record with no path may be a CLI session launched in a checkout (its backend knows the folder); a T3 thread in
  // a project's folder is left to T3.
  const logged = (deps.readThreads ?? botThreads)(bot)
    .filter((r) => r?.threadId && (ofRepo(r.worktreePath) || (!r.worktreePath && recordBackend(r) !== "t3")))
    .reverse();
  for (const rec of logged) {
    try {
      const { worker, threadId } = await (deps.openThreadWorker ?? openThreadWorker)(rec.threadId, { bot });
      await worker.connect();
      const t = await worker.threads.get(threadId);
      // An archived one goes through too: T3 refuses to settle it, and the settle path then records it as done.
      if (!t || t.settled) continue;
      if (!ownsBy(t.worktreePath ?? rec.worktreePath, t.branch ?? rec.branch)) continue;
      // The one settle path (the `settle` command's); the thread is one of the bot's threads already (read from the
      // store above).
      const out = await organizeThread({ bot, thread: threadId, action: "settle", anyThread: true, auto: true, live: t }, deps);
      (out?.keptOpen ? keptOpen : settled).push(threadId);
    } catch (e) {
      warnings.push(`could not settle thread ${rec.threadId}: ${e?.message ?? e}`);
    }
  }
  return { settled, keptOpen, warnings };
}

/**
 * After a merge landed: sync each checkout (lib/repo/sync.js), one by one; one that refuses is reported (`ok: false`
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

/**
 * Merge a pull request for `bot`. `deps`: run (git/gh/npm), insideThread guard inputs (env, cwd), sync, restart,
 * readThreads (the bot's threads in the thread store) and openThreadWorker (tests).
 * @param {{ bot: string, pr: number, method?: string, repoPath?: string, syncPaths?: string[], restartWatcher?: boolean, testTimeoutMs?: number }} opts
 */
export async function runMerge({ bot, pr, method: given, repoPath, syncPaths = [], restartWatcher: restart = false, testTimeoutMs }, deps = {}) {
  const { method, source } = resolveMergeMethod(given, (deps.readSettings ?? readSettings)(deps.settingsFile));
  await assertNotInThread({ env: deps.env ?? process.env, cwd: deps.cwd ?? process.cwd() }, deps);
  const dir = path.resolve(expandHome(repoPath ?? deps.cwd ?? process.cwd()));
  // Before the gate (its test run is long): a method the repository turned off is refused, never swapped for another.
  const warnings = methodAllowed({ method, source, allowed: await allowedMergeMethods(dir, deps) });
  const gate = await runGate({ pr, repoPath: dir, ...(testTimeoutMs ? { testTimeoutMs } : {}) }, deps);
  if (!gate.passed) {
    const err = new Error(`Not merged: ${gate.summary}`);
    err.code = "gate-failed";
    err.details = { gate };
    throw err;
  }
  const repo = repoOfUrl(gate.url);
  // Hold off any waiting merge-when-green entry of this bot while `gh pr merge` runs, and refuse if the watcher
  // (or another `merge` CLI) already owns merging/reporting this PR for `bot`.
  const cliClaim = repo ? claimCliMerge({ repo, pr: gate.pr, bot, headSha: gate.headSha }, deps) : null;
  if (cliClaim?.busy) {
    const err = new Error(`Not merged: PR #${gate.pr} is already being handled for this bot (${cliClaim.stage}); wait for its wake instead of merging again.`);
    err.code = "merge-already-pending";
    err.details = { gate, stage: cliClaim.stage };
    throw err;
  }
  try {
    await gh(["pr", "merge", String(pr), `--${method}`, "--match-head-commit", gate.headSha], dir, deps);
  } catch (e) {
    if (cliClaim?.claimed) {
      try {
        releaseCliMerge({ repo, pr: gate.pr, rev: cliClaim.rev }, deps);
      } catch {
        /* best effort: the watcher recovers stale cli-merging claims */
      }
    }
    const err = new Error(`Not merged: gh pr merge refused: ${e.message}`);
    err.code = "merge-failed";
    err.details = { gate };
    throw err;
  }
  const after = await viewPullRequest(pr, dir, deps).catch((e) => {
    warnings.push(`gh accepted the merge, but the PR could not be read again (${e.message}): no thread settled, nothing synced`);
    return null;
  });
  // gh may have queued it (a merge queue) instead, and a PR that can't be read again may be queued too: nothing is
  // settled or synced until it is known to have landed (`merged`: null when unknown).
  const merged = after ? after.state === "MERGED" : null;
  if (!merged && cliClaim?.claimed) {
    try {
      releaseCliMerge({ repo, pr: gate.pr, rev: cliClaim.rev }, deps);
    } catch (e) {
      warnings.push(`could not update merge queue state: ${e?.message ?? e}`);
    }
  }
  if (merged === false) warnings.push(`gh accepted the merge but the PR is ${String(after.state).toLowerCase()} (queued?): no thread settled, nothing synced`);
  const renewClaim = () => {
    if (!cliClaim?.claimed || !repo) return;
    try {
      touchCliMerge({ repo, pr: gate.pr, rev: cliClaim.rev }, deps);
    } catch {
      /* best effort */
    }
  };
  let heartbeat = null;
  if (merged && cliClaim?.claimed && repo) {
    renewClaim();
    heartbeat = setInterval(renewClaim, Math.max(60_000, Math.floor(CLI_MERGING_STALE_MS / 2)));
    heartbeat.unref?.();
  }
  let owners = { settled: [], keptOpen: [], warnings: [] };
  let synced = [];
  let oldHead = null;
  try {
    const checkouts = merged ? await listCheckouts(gate.checkout, deps).catch(() => [{ path: gate.checkout }]) : [];
    owners = merged ? await settleOwners({ bot, branch: gate.branch, localBranch: gate.localBranch, checkout: gate.checkout, checkouts }, deps) : owners;
    warnings.push(...owners.warnings);
    renewClaim();
    oldHead = restart && merged ? await installHead(deps) : null;
    synced = merged ? await runSyncs(syncPaths, deps, (m) => m, renewClaim) : [];
  } finally {
    if (heartbeat) clearInterval(heartbeat);
  }
  // Keep `cli-merging` alive through settle and sync so a killed CLI stays recoverable by the watcher; only drop
  // the queue entry and record `delivered` once post-merge work is done and we are about to return (or restart).
  if (merged && repo) {
    try {
      completeCliMerge(
        { repo, pr: gate.pr, bot, headSha: gate.headSha, mergeCommit: after?.mergeCommit?.oid ?? null, mergedAt: after?.mergedAt ?? null },
        deps,
      );
    } catch (e) {
      warnings.push(`could not update merge queue state: ${e?.message ?? e}`);
    }
  }
  const watcher = restart && merged ? await (deps.restart ?? restartWatcher)({ oldHead }, deps) : null;
  return {
    pr: gate.pr,
    url: gate.url,
    method,
    methodSource: source,
    merged,
    headSha: gate.headSha,
    ...(after?.mergeCommit?.oid ? { mergeCommit: after.mergeCommit.oid } : {}),
    ...(after?.mergedAt ? { mergedAt: after.mergedAt } : {}),
    branch: gate.branch,
    ...(gate.localBranch && gate.localBranch !== gate.branch ? { localBranch: gate.localBranch } : {}),
    base: gate.base,
    settled: owners.settled,
    ...(owners.keptOpen.length ? { keptOpen: owners.keptOpen } : {}),
    ...(syncPaths.length && merged ? { synced } : {}),
    ...(watcher ? { watcher } : {}),
    gate,
    ...(warnings.length ? { warnings } : {}),
    summary: `${merged ? "Merged" : merged === false ? "Queued" : "Merge sent for"} PR #${gate.pr} (${method}) at ${gate.headSha.slice(0, 12)}${owners.settled.length ? `; settled ${owners.settled.length} thread(s)` : ""}${synced.length ? `; synced ${synced.filter((s) => s.ok).length}/${synced.length}` : ""}`,
  };
}
