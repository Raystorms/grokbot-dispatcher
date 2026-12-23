import path from "node:path";
import { openThreadWorker } from "../backend/index.js";
import { expandHome } from "../paths.js";
import { readSettings } from "../state/settings.js";
import { listThreads } from "../state/thread-store.js";
import { assertBotMayUseThread } from "../state/thread-access.js";
import { localCheckouts, ownerThreads, repoOfUrl } from "./checks.js";
import { viewPullRequest } from "./git.js";
import { botKey, sameBot } from "../text.js";
import { FINISHING_STALE_MS, iso, keyOf, leaseFresh, matchesThread, nowMs, pidLive, prKeyOfUrl } from "./merge-entry.js";
import { allowedMergeMethods, methodAllowed, resolveMergeMethod } from "./merge-method.js";
import { commit, dropQueued, putQueued, readDeliveredMerges, readPendingMerges, readPin } from "./merge-store.js";
import { assertNotInThread } from "./thread-guard.js";
import { codedError } from "../coded-error.js";

/**
 * `merge-when-green`: a merge the bot asked for (after the user approved it) that the watcher finishes. The command
 * pins the PR's head commit and queues the merge in `pending-merges.json` (data folder, lib/repo/merge-store.js); the
 * watcher (lib/watcher/merge-watch.js) then checks each queued merge about once a minute and merges it once the PR's
 * required GitHub checks pass (lib/repo/merge-advance.js), and sends the bot one `merge-result` wake (or folds a
 * succeeded merge into the owning thread's final/completed wake instead of sending two). This file is the command's
 * side (queue, cancel) and what the watcher asks of the queue about a thread.
 *
 * Queuing again for the same PR updates a waiting merge's options. When the PR's head moved since it was pinned, that is
 * refused (`head-moved`, the entry left as it is) unless `repin` is given: the approval was for the pinned commit. That
 * holds after the merge ended with its head-moved wake too: the pin is kept (`movedPins`, for MOVED_PIN_KEEP_MS).
 *
 * Each entry, keyed `<owner/name>#<pr>`, moves through `stage`: `waiting` (checks not green yet; `cli-merging` while
 * `merge` runs on the same PR) → `merging` (claimed just before `gh pr merge`) → `merged` → `finishing` (claimed while
 * settling and syncing) → `done` (`outcome` and stable `doneAt` known, wake owed) → `delivering` (claimed just before
 * POSTing, or while folding into a thread wake), and is removed once delivered (recording a succeeded merge in
 * `delivered` so restarts, `merge` + `merge-when-green` races, or re-queues never send a second wake). Every change is
 * written before the next step, and `rev` (bumped on each change) keeps CLI commands and watchers from racing.
 */

/** Default and bounds of `--timeout <min>`: CI on some repositories (a Swift build) takes long. */
const DEFAULT_TIMEOUT_MIN = 180;
export const MAX_TIMEOUT_MIN = 24 * 60;

function refusal(code, message, details, hint) {
  return codedError(message, code, { ...(details ? { details } : {}), ...(hint ? { hint } : {}) });
}

/** The next step after a refusal (the error's `hint`): the PR's state, or leaving a merge that isn't the bot's. */
const NOT_OPEN_HINT = "`pr-status --pr <n> --bot <id> --repo-path <path>` shows its state; a draft, closed or merged PR is the user's call.";
const CLI_BUSY_HINT = "Wait for its `merge-result` wake instead of queuing again.";
const OTHER_BOT_HINT = "That merge belongs to another bot: leave it to that bot, or ask the user.";

function movedRefusal(pr, pin, headSha) {
  return refusal(
    "head-moved",
    `Not changed: PR #${pr}'s head moved from the pinned ${pin.headSha.slice(0, 12)} to ${headSha.slice(0, 12)}, and the pin is what the user approved. The queued merge won't merge the new commits: it ends with a head-moved wake. Pass --repin to pin the new head, only once the user approved the new commits.`,
    { pinnedSha: pin.headSha, headSha, ...(pin.entry ? { pending: describe(pin.entry) } : {}) },
  );
}

/** The threads a queued merge settles (`threads`) and the ones a succeeded merge may fold into (`allOwnerThreads`). */
async function mergeThreads({ bot, thread, repo, repoPath, slug, dir, view }, deps) {
  if (thread) {
    const { threadId } = await (deps.resolveThread ?? openThreadWorker)(thread, { bot });
    // The watcher settles it as this bot's: only one of the bot's own threads.
    (deps.assertBotMayUseThread ?? assertBotMayUseThread)(bot, threadId, {});
    return { threads: [threadId], allOwnerThreads: [threadId] };
  }
  const checkouts = repoPath || !repo ? await localCheckouts(dir, deps) : null;
  const activeOwners = (await ownerThreads({ bot, branch: view.headRefName, checkouts, repo: slug, prUrl: view.url }, deps)).filter((t) => t.state === "active");
  // A T3 thread in a project's own folder is left to T3, which settles it when its PR merges (as merge does).
  // Still kept in `ownerThreads` so a succeeded merge can fold into that thread's final wake.
  return { threads: activeOwners.filter((t) => !(t.backend === "t3" && !t.worktreePath)).map((t) => t.threadId), allOwnerThreads: activeOwners.map((t) => t.threadId) };
}

/**
 * The CLI side: check, pin and queue (or update a waiting one). `deps`: run (gh), env/cwd (the in-thread guard),
 * readSettings, resolveThread, now.
 * @param {{ bot: string, pr: number, repo?: string | null, repoPath?: string, method?: string, body?: string,
 *   thread?: string, syncPaths?: string[], restartWatcher?: boolean, rerunFailedOnce?: boolean, rerunCancelled?: boolean,
 *   updateBranch?: boolean, timeoutMin?: number }} opts
 */
export async function queueMerge(opts, deps = {}) {
  const { bot, pr, repo = null, repoPath, body, thread, syncPaths = [], restartWatcher = false, rerunFailedOnce = false, repin = false } = opts;
  const rerunCancelled = opts.rerunCancelled !== false;
  const updateBranch = opts.updateBranch !== false;
  const { method, source } = resolveMergeMethod(opts.method, (deps.readSettings ?? readSettings)(deps.settingsFile));
  if (body !== undefined && method === "rebase") throw new Error("--body works with merge and squash merges only (a rebase makes no merge commit)");
  await assertNotInThread({ env: deps.env ?? process.env, cwd: deps.cwd ?? process.cwd() }, deps);
  const dir = path.resolve(expandHome(repoPath ?? deps.cwd ?? process.cwd()));
  const view = await viewPullRequest(pr, dir, deps, { repo });
  const slug = repo ?? repoOfUrl(view.url);
  if (!slug) throw new Error(`gh gave no GitHub URL for PR #${pr}: pass --repo <owner>/<name>`);
  if (view.state !== "OPEN" || view.isDraft) {
    throw refusal("pr-not-open", `Not queued: PR #${pr} is ${view.isDraft ? "a draft" : String(view.state).toLowerCase()}`, { state: view.state, isDraft: Boolean(view.isDraft) }, NOT_OPEN_HINT);
  }
  const key = keyOf(slug, view.number ?? pr);
  // Refused before the slower checks; the locked update below decides for good.
  const early = readPin(key, deps);
  if (early && early.headSha !== view.headRefOid && !repin) throw movedRefusal(view.number ?? pr, early, view.headRefOid);
  const warnings = methodAllowed({ method, source, allowed: await allowedMergeMethods(dir, deps, slug) });
  const { threads, allOwnerThreads } = await mergeThreads({ bot, thread, repo, repoPath, slug, dir, view }, deps);
  const timeoutMin = opts.timeoutMin ?? DEFAULT_TIMEOUT_MIN;
  const at = iso(deps);
  const spec = {
    bot,
    repo: slug,
    pr: view.number ?? pr,
    url: view.url ?? null,
    branch: view.headRefName,
    base: view.baseRefName,
    headSha: view.headRefOid,
    method,
    methodSource: source,
    ...(body !== undefined ? { body } : {}),
    threads,
    ...(allOwnerThreads.length && allOwnerThreads.some((id) => !threads.includes(id)) ? { ownerThreads: allOwnerThreads } : {}),
    syncPaths: syncPaths.map((p) => path.resolve(expandHome(p))),
    restartWatcher: Boolean(restartWatcher),
    rerunFailedOnce: Boolean(rerunFailedOnce),
    // Off only when asked: an entry from before these options has neither, and gets both.
    ...(rerunCancelled ? {} : { rerunCancelled: false }),
    ...(updateBranch ? {} : { updateBranch: false }),
    timeoutMin,
    timeoutAt: new Date(nowMs(deps) + timeoutMin * 60_000).toISOString(),
  };
  const result = putQueued(key, spec, { repin, at }, deps);
  if (result.alreadyMerged) throw refusal("pr-not-open", `Not queued: PR #${spec.pr} is already merged`, { state: "MERGED", isDraft: false }, NOT_OPEN_HINT);
  if (result.cliBusy) throw refusal("merge-already-pending", `PR #${spec.pr} is already being merged by \`merge\` for this bot`, { stage: "cli-merging" }, CLI_BUSY_HINT);
  if (result.refused) throw refusal("merge-already-pending", `PR #${spec.pr} already has a merge queued by ${result.refused.bot}`, { pending: describe(result.refused) }, OTHER_BOT_HINT);
  if (result.moved) throw movedRefusal(spec.pr, result.moved, spec.headSha);
  if (repin && !result.repinned) warnings.push("--repin had nothing to replace: no other commit of this PR was pinned");
  if (result.busy) return { queued: false, pending: describe(result.busy), summary: `PR #${spec.pr} is already being merged (${result.busy.stage}): its wake will say how it went` };
  const prev = result.previous;
  return {
    queued: true,
    ...(prev ? { updated: true } : {}),
    ...(result.repinned ? { repinned: result.repinned } : {}),
    pending: describe({ ...spec, stage: "waiting" }),
    ...(warnings.length ? { warnings } : {}),
    summary: `${prev ? "Updated the" : "Queued a"} ${method} merge of PR #${spec.pr} at ${spec.headSha.slice(0, 12)}: the watcher merges it once its required checks pass (timeout ${timeoutMin} min) and wakes you once`,
  };
}

/** What the CLI shows of an entry. */
function describe(e) {
  return {
    key: keyOf(e.repo, e.pr),
    bot: e.bot,
    repo: e.repo,
    pr: e.pr,
    url: e.url ?? null,
    branch: e.branch,
    headSha: e.headSha,
    method: e.method,
    stage: e.stage,
    threads: e.threads ?? [],
    timeoutAt: e.timeoutAt,
    ...(e.rerunCancelled === false ? { rerunCancelled: false } : {}),
    ...(e.updateBranch === false ? { updateBranch: false } : {}),
    ...(e.rerun ? { rerun: e.rerun } : {}),
  };
}

/**
 * `merge-when-green --cancel`: drop a waiting merge of PR `pr` (`repo` given, or the one queued PR of that number).
 * One the watcher is already merging is not stopped (`cancelled: false`).
 */
export function cancelMerge({ bot, pr, repo = null }, deps = {}) {
  const r = dropQueued({ bot, pr, repo }, deps);
  if (r.none) return { cancelled: false, summary: `No merge of PR #${pr} is queued` };
  if (r.several) throw new Error(`Several repositories have a merge of PR #${pr} queued: pass --repo <owner>/<name>`);
  if (r.otherBot) throw refusal("merge-already-pending", `PR #${pr}'s merge was queued by ${r.entry.bot}`, { pending: describe(r.entry) }, OTHER_BOT_HINT);
  if (r.late) return { cancelled: false, pending: describe(r.entry), summary: `PR #${pr} is already being merged (${r.entry.stage}): too late to cancel` };
  return { cancelled: true, pending: describe(r.entry), summary: `Cancelled the queued merge of PR #${pr}` };
}

/** Every candidate thread id owned by `entry.bot` for `entry` (settle list, owner list, plus store records for its PR). */
export function mergeThreadsOf(entry, deps = {}) {
  const ids = new Set([...(entry?.threads ?? []), ...(entry?.ownerThreads ?? [])].filter(Boolean));
  if (entry?.url && entry?.bot) {
    try {
      for (const r of (deps.listThreads ?? listThreads)({ bot: entry.bot, pr: entry.url })) {
        if (r?.threadId) ids.add(r.threadId);
      }
    } catch {
      /* best effort: the threads recorded on the entry still count */
    }
  }
  return [...ids];
}

/**
 * Lockless check of whether `(threadId, bot)` has a pending merge in `pending-merges.json` that a `completed` / `final`
 * wake should coordinate with: `"in-progress"` (merging/merged/finishing right now), `"waiting-settled"` (thread just
 * settled while merge-when-green is still in `waiting`), or `"ready"` (`done` + `outcome: "merged"` ready to fold).
 */
export function pendingMergeForThread({ threadId, bot, prUrls = [], settled = false }, deps = {}) {
  const all = readPendingMerges(deps);
  for (const [key, e] of Object.entries(all)) {
    if (!matchesThread(e, threadId, bot, prUrls)) continue;
    if (e.standaloneOnly) continue;
    if (e.stage === "merging" || e.stage === "merged" || e.stage === "finishing") {
      const liveFinish = e.stage === "merged" || (e.stage === "finishing" && pidLive(e.finishingPid, deps) && leaseFresh(e.finishingAt, FINISHING_STALE_MS, deps));
      return { state: "in-progress", key, stage: e.stage, liveFinish };
    }
    if (settled && e.stage === "waiting") return { state: "waiting-settled", key, stage: e.stage };
    if (e.stage === "done" && e.outcome?.outcome === "merged") return { state: "ready", key, stage: e.stage };
  }
  return null;
}

/** Record when merge-watch stops waiting for a thread wake to fold this succeeded merge (set once per entry). */
export function markFoldWait(e, untilIso, deps = {}) {
  if (e.foldWaitUntil) return e;
  return commit(keyOf(e.repo, e.pr), e.rev, { foldWaitUntil: untilIso }, deps) ?? e;
}

/**
 * Record when merge-watch stops holding this succeeded merge for the rest of its wake group (set once per entry):
 * past it, the merge goes out without waiting for the group (lib/watcher/merge-watch.js).
 */
export function markGroupWait(e, untilIso, deps = {}) {
  if (e.groupWaitUntil) return e;
  return commit(keyOf(e.repo, e.pr), e.rev, { groupWaitUntil: untilIso }, deps) ?? e;
}

/** Stages of a queued merge not finished yet: its checks, its merge, or its settle and syncs still to come. */
const UNFINISHED_STAGES = new Set(["waiting", "cli-merging", "merging", "merged", "finishing"]);

/**
 * Lockless: `(threadId, bot)` has a merge queued (merge-when-green) that hasn't finished: still waiting on checks, merging,
 * or settling and syncing (a wake group waits for it, lib/watcher/core/groups.js). A finished one waiting to be reported
 * doesn't count: the group's wake carries it.
 */
export function mergeInProgressForThread({ threadId, bot, prUrls = [], merges: snapshot }, deps = {}) {
  return Object.values(snapshot ?? readPendingMerges(deps)).some((e) => UNFINISHED_STAGES.has(e?.stage) && matchesThread(e, threadId, bot, prUrls));
}

/**
 * Lockless: the merges queued for `bot` (other than `exceptKey`) about any of `threadIds`, as `{ key, entry }`: the wake
 * group's other merges (lib/watcher/merge-watch.js).
 */
export function mergesForThreads({ threadIds, bot, exceptKey = null }, deps = {}) {
  const out = [];
  for (const [key, e] of Object.entries(readPendingMerges(deps))) {
    if (key === exceptKey || !e) continue;
    // Matched as the group itself is (mergeThreadsOf: the entry's threads and the store's records of its PR).
    if (!sameBot(e.bot, bot)) continue;
    const ids = mergeThreadsOf(e, deps);
    if (threadIds.some((id) => ids.includes(id))) out.push({ key, entry: e });
  }
  return out;
}

/**
 * Lockless: `(threadId, bot)` has a merge queued that is still to report, whatever its stage (an entry leaves the file
 * once its wake is delivered): the bot's own action on the thread is still pending.
 */
export function mergeOwedForThread({ threadId, bot, prUrls = [], merges: snapshot }, deps = {}) {
  return Object.values(snapshot ?? readPendingMerges(deps)).some((e) => matchesThread(e, threadId, bot, prUrls));
}

/** Whether `e` is still on its way: not finished (UNFINISHED_STAGES). */
export const mergeUnfinished = (e) => UNFINISHED_STAGES.has(e?.stage);

/** The deliveries of a merge's wake known to have reached the bot (not `uncertain`, `folded-uncertain` or `interrupted`). */
const TOLD_VIAS = new Set(["merge-result", "folded-wake", "cli-merge"]);

/**
 * Lockless: the succeeded merges of `threadId` (ones that named it, or of its PRs `prUrls`) that `bot` was told of (its
 * `merge-result`, a wake it folded into, or `merge`'s own report), as `{ at, mergedAt }` (when it was told, and when
 * GitHub merged it, null when not known), from `delivered`.
 */
export function mergeReportsFor({ threadId, bot, prUrls }, deps) {
  const keys = new Set(prUrls.map(prKeyOfUrl));
  const out = [];
  for (const [key, byBot] of Object.entries(readDeliveredMerges(deps))) {
    const r = byBot && typeof byBot === "object" ? byBot[botKey(bot)] : null;
    if (r?.outcome !== "merged" || !TOLD_VIAS.has(r.via)) continue;
    if (keys.has(key) || (Array.isArray(r.threads) && r.threads.includes(threadId))) out.push({ at: r.at ?? null, mergedAt: r.mergedAt ?? null });
  }
  return out;
}
