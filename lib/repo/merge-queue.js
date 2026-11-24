// Over 400 lines: owns the single pending-merges.json state machine (queuing, CI checks, merge execution, delivery claims, CLI merge coordination, and fold matching) so every locked file transition lives in one place.
import { homedir } from "node:os";
import path from "node:path";
import { openThreadWorker } from "../backend/index.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { expandHome, pendingMergesPath } from "../paths.js";
import { isPidAlive } from "../process-util.js";
import { redactStrict } from "../redact.js";
import { organizeThread } from "../sessions/thread-actions.js";
import { readSettings } from "../state/settings.js";
import { getThread, listThreads } from "../state/thread-store.js";
import { assertBotMayUseThread } from "../state/thread-access.js";
import { MERGE_STATUS, wakeReason } from "../wake/statuses.js";
import { actionsJob, baseHistory, checkVerdict, failedLogExcerpt, localCheckouts, ownerThreads, readChecks, repoOfUrl } from "./checks.js";
import { gh, repoArgs, viewPullRequest } from "./git.js";
import { allowedMergeMethods, methodAllowed, resolveMergeMethod } from "./merge-method.js";
import { runSyncs } from "./sync.js";
import { assertNotInThread } from "./thread-guard.js";

/**
 * `merge-when-green`: a merge the bot asked for (after the user approved it) that the watcher finishes. The command
 * pins the PR's head commit and queues the merge in `pending-merges.json` (data folder); the watcher
 * (lib/watcher/merge-watch.js) then checks each queued merge about once a minute (advanceMerge) and, once the PR's
 * required GitHub checks pass, runs `gh pr merge --match-head-commit <pinned sha>`, settles the PR's thread, runs the
 * syncs and sends the bot one `merge-result` wake (or folds a succeeded merge into the owning thread's final/completed
 * wake instead of sending two). It merges nothing when a required check fails (after one re-run of the failed jobs with
 * `rerunFailedOnce`), the head moved, the PR conflicts, is closed or a draft, or the timeout passes: the wake says why.
 * Two retries it makes by itself, once each and logged, instead of waking the bot: required checks that were only
 * cancelled (none failed) are re-run (`rerunCancelled`, on unless `--no-rerun-cancelled`), and a merge that loses a race
 * to its base (GitHub says the branch is behind, or `gh pr merge` fails with the PR still open at the pinned head) has
 * the latest base merged into its branch by GitHub (`update-branch`, refused on a conflict) and, once that merge commit
 * is the head (a child of the pinned one), is pinned to it and merged when its checks pass (`updateBranch`, on unless
 * `--no-update-branch`; `baseUpdate` in the wake). A conflict, a failure or a second cancel wakes the bot as before.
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
export const DEFAULT_TIMEOUT_MIN = 180;
export const MAX_TIMEOUT_MIN = 24 * 60;
/** A PR with no checks at all after this long (from the queue) is taken as green: the repository has no CI. */
export const NO_CHECKS_GRACE_MS = 5 * 60_000;
/** After a re-run, a failed check that completed before it is the old attempt, for at most this long. */
export const RERUN_GRACE_MS = 10 * 60_000;
/** Checks green but GitHub says BLOCKED (a required review, or a required check not reported yet): waited on this long. */
export const BLOCKED_GRACE_MS = 15 * 60_000;
/** Delivery tries (one per pass) before an undelivered `merge-result` wake is dropped. */
export const MAX_WAKE_TRIES = 5;
/** How long a `delivering` claim from a live process is respected before assuming it hung. */
export const DELIVERING_STALE_MS = 2 * 60_000;
/** How long a `finishing` claim (settle + sync) from a live process is respected before taking over. */
export const FINISHING_STALE_MS = 5 * 60_000;
/** How long a `cli-merging` claim from a live `merge` command is respected before assuming PID reuse (dead PIDs recover immediately). */
export const CLI_MERGING_STALE_MS = 60 * 60_000;
/** How long delivered merge records are kept (prevents duplicate merge-result wakes across restarts / CLI merges). */
export const DELIVERED_KEEP_MS = 30 * 24 * 60 * 60_000;
/** Upper bound on PR keys kept in `delivered` (oldest dropped first). */
const DELIVERED_MAX = 500;
/** Failed checks a wake lists in full. */
const FAILED_MAX = 5;
const ERROR_MAX = 500;

const file = (deps) => deps.pendingFile ?? pendingMergesPath();
const nowMs = (deps) => (deps.now ? deps.now() : Date.now());
const iso = (deps) => new Date(nowMs(deps)).toISOString();
const empty = () => ({ version: 1, sequence: 0, merges: {} });
/** The next revision: one counter for the whole file, so a merge cancelled and queued again never reuses a `rev`. */
const nextRev = (data) => {
  data.sequence = Math.max(Number.isInteger(data.sequence) ? data.sequence : 0, ...Object.values(merges(data)).map((m) => (Number.isInteger(m?.rev) ? m.rev : 0))) + 1;
  return data.sequence;
};
const merges = (data) => (data?.merges && typeof data.merges === "object" && !Array.isArray(data.merges) ? data.merges : {});
const deliveredMap = (data) => (data?.delivered && typeof data.delivered === "object" && !Array.isArray(data.delivered) ? data.delivered : {});
/** A queued merge's key in the queue file. */
export const keyOf = (repo, pr) => `${String(repo).toLowerCase()}#${pr}`;
const botKey = (bot) => String(bot ?? "").toLowerCase();
const sameBot = (a, b) => botKey(a) === botKey(b);
const errText = (e) => redactStrict(String(e?.message ?? e)).slice(0, ERROR_MAX);
const pidLive = (pid, deps) => Number.isInteger(pid) && pid > 0 && (deps.isPidAlive ?? isPidAlive)(pid, deps);
const leaseFresh = (at, maxMs, deps) => {
  const ms = Date.parse(at ?? "");
  return Number.isFinite(ms) && nowMs(deps) - ms < maxMs;
};

/** `<owner/name>#<pr>` of a GitHub PR URL, or null. */
export function prKeyOfUrl(url) {
  const repo = repoOfUrl(url);
  const pr = Number(/\/pull\/(\d+)/i.exec(String(url ?? ""))?.[1]);
  return repo && Number.isInteger(pr) ? keyOf(repo, pr) : null;
}

function refusal(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details) err.details = details;
  return err;
}

/** Every queued merge, as stored (`{ key: entry }`). */
export function readPendingMerges(deps = {}) {
  return merges(readJsonSafe(file(deps), empty));
}

/** Delivered / handled PR merges recorded in the queue file (`{ key: { botLower: record } }`). */
export function readDeliveredMerges(deps = {}) {
  return deliveredMap(readJsonSafe(file(deps), empty));
}

/** Whether `bot` already received (or completed via CLI `merge`) a succeeded merge result for `key`. */
function isDelivered(data, key, bot) {
  const byBot = deliveredMap(data)[key];
  return Boolean(byBot && typeof byBot === "object" && byBot[botKey(bot)]?.outcome === "merged");
}

function wasDelivered(key, bot, deps) {
  return isDelivered(readJsonSafe(file(deps), empty), key, bot);
}

/** Record that `bot` received/handled a succeeded merge of `key`, pruning expired entries and bounding size. */
function recordDelivered(data, key, rec, deps) {
  const now = nowMs(deps);
  const all = deliveredMap(data);
  const next = {};
  for (const [k, byBot] of Object.entries(all)) {
    if (!byBot || typeof byBot !== "object" || Array.isArray(byBot)) continue;
    const kept = {};
    for (const [b, r] of Object.entries(byBot)) {
      if (r && typeof r === "object" && now - Date.parse(r.at ?? "") < DELIVERED_KEEP_MS) kept[b] = r;
    }
    if (Object.keys(kept).length) next[k] = kept;
  }
  next[key] = { ...(next[key] ?? {}), [botKey(rec.bot)]: rec };
  const keys = Object.keys(next);
  if (keys.length > DELIVERED_MAX) {
    const oldest = keys
      .map((k) => [k, Math.max(...Object.values(next[k]).map((r) => Date.parse(r.at ?? "") || 0))])
      .sort((a, b) => a[1] - b[1])
      .slice(0, keys.length - DELIVERED_MAX);
    for (const [k] of oldest) delete next[k];
  }
  if (Object.keys(next).length) data.delivered = next;
  else delete data.delivered;
}

/** Clear volatile claim fields from an entry when leaving a claimed stage. */
function clearClaims(cur) {
  for (const k of ["deliveringPid", "deliveringOwner", "deliveringAt", "deliveringVia", "deliveringThread", "finishingPid", "finishingOwner", "finishingAt", "cliPid", "cliAt"]) {
    delete cur[k];
  }
}

/** Locked change of one entry, only when it is still at `rev` (else null: the CLI or another pass changed it). */
function commit(key, rev, patch, deps) {
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const cur = data.merges[key];
      if (!cur || cur.rev !== rev) return null;
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete cur[k];
        else cur[k] = v;
      }
      cur.rev = nextRev(data);
      cur.updatedAt = iso(deps);
      return structuredClone(cur);
    },
    { empty },
  );
}

/** The re-runs started are recorded whatever else changed meanwhile, as long as the merge still waits on that head. */
function recordRerun(key, headSha, rerun, deps) {
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const cur = data.merges[key];
      // One re-run per kind: a failed jobs' re-run (--rerun-failed-once) may follow the automatic one of cancelled checks.
      if (!cur || cur.stage !== "waiting" || cur.headSha !== headSha) return false;
      if (cur.rerun && !(cur.rerun.reason === "cancelled" && rerun.reason !== "cancelled")) return false;
      Object.assign(cur, { rerun, rev: nextRev(data), updatedAt: iso(deps) });
      return true;
    },
    { empty },
  );
}

/**
 * The base update GitHub took is recorded whatever else changed meanwhile (a second merge-when-green call), as long as
 * the merge still waits on that head: without it, the merge commit GitHub makes would read as someone else's push.
 */
function recordBaseUpdate(key, headSha, baseUpdate, deps) {
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const cur = data.merges[key];
      if (!cur || cur.stage !== "waiting" || cur.headSha !== headSha || cur.baseUpdate) return false;
      Object.assign(cur, { baseUpdate, rev: nextRev(data), updatedAt: iso(deps) });
      return true;
    },
    { empty },
  );
}

/** What gh says when a merge lost a race to its base (not a head that moved, nor any other refusal). */
const BASE_RACE_RE = /base branch (was|has been) modified|not up.to.date with the base|out.of.date with the base|branch is behind/i;

/** How long a base update (update-branch) may take to show as the PR's new head before the merge gives up on it. */
export const BASE_UPDATE_GRACE_MS = 10 * 60_000;

/** How long the pin of a merge that ended `head-moved` is kept, so a later call on the new head still needs --repin. */
export const MOVED_PIN_KEEP_MS = 30 * 24 * 60 * 60_000;

/** `movedPins`: key -> { headSha, at }, the pin of a merge dropped after its head moved (see queueMerge). */
const movedPins = (data) => (data?.movedPins && typeof data.movedPins === "object" && !Array.isArray(data.movedPins) ? data.movedPins : {});

function remove(key, rev, deps, { recordAs } = {}) {
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const cur = data.merges[key];
      if (cur?.rev !== rev) return false;
      delete data.merges[key];
      // The approval was for this pin: a call on the new head must still say --repin once the entry is gone.
      const kept = Object.fromEntries(Object.entries(movedPins(data)).filter(([, p]) => nowMs(deps) - Date.parse(p?.at) < MOVED_PIN_KEEP_MS));
      if (cur.outcome?.reason === "head-moved") kept[key] = { headSha: cur.headSha, at: iso(deps) };
      if (Object.keys(kept).length) data.movedPins = kept;
      else delete data.movedPins;
      if (recordAs && cur.outcome?.outcome === "merged") {
        recordDelivered(
          data,
          key,
          { bot: cur.bot, headSha: cur.headSha, mergeCommit: cur.outcome?.mergeCommit ?? null, outcome: "merged", via: recordAs, at: iso(deps) },
          deps,
        );
      }
      return true;
    },
    { empty },
  );
}

/** The commit a new call for `key` must match (or say --repin to replace): the waiting merge's pin, else a moved one's. */
function pinOf(data, key) {
  const cur = merges(data)[key];
  if (cur && (cur.stage === "waiting" || movedOut(cur))) return { headSha: cur.headSha, entry: cur };
  const moved = movedPins(data)[key];
  return moved?.headSha ? { headSha: moved.headSha, entry: null } : null;
}

/** A merge that ended because its head moved, its wake not delivered yet: --repin may replace it. */
const movedOut = (e) => e?.stage === "done" && e.outcome?.reason === "head-moved";

function movedRefusal(pr, pin, headSha) {
  return refusal(
    "head-moved",
    `Not changed: PR #${pr}'s head moved from the pinned ${pin.headSha.slice(0, 12)} to ${headSha.slice(0, 12)}, and the pin is what the user approved. The queued merge won't merge the new commits: it ends with a head-moved wake. Pass --repin to pin the new head, only once the user approved the new commits.`,
    { pinnedSha: pin.headSha, headSha, ...(pin.entry ? { pending: describe(pin.entry) } : {}) },
  );
}

/**
 * The CLI side: check, pin and queue (or update a waiting one). `deps`: run (gh), env/cwd (the in-thread guard),
 * readSettings, resolveThread, pendingFile, now.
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
    throw refusal("pr-not-open", `Not queued: PR #${pr} is ${view.isDraft ? "a draft" : String(view.state).toLowerCase()}`, { state: view.state, isDraft: Boolean(view.isDraft) });
  }
  const key = keyOf(slug, view.number ?? pr);
  // Refused before the slower checks; the locked update below decides for good.
  const early = pinOf(readJsonSafe(file(deps), empty), key);
  if (early && early.headSha !== view.headRefOid && !repin) throw movedRefusal(view.number ?? pr, early, view.headRefOid);
  const warnings = methodAllowed({ method, source, allowed: await allowedMergeMethods(dir, deps, slug) });
  let threads;
  let allOwnerThreads;
  if (thread) {
    const { threadId } = await (deps.resolveThread ?? openThreadWorker)(thread, { bot });
    // The watcher settles it as this bot's: only one of the bot's own threads.
    (deps.assertBotMayUseThread ?? assertBotMayUseThread)(bot, threadId, {});
    threads = [threadId];
    allOwnerThreads = [threadId];
  } else {
    const checkouts = repoPath || !repo ? await localCheckouts(dir, deps) : null;
    const activeOwners = (await ownerThreads({ bot, branch: view.headRefName, checkouts, repo: slug, prUrl: view.url }, deps)).filter((t) => t.state === "active");
    allOwnerThreads = activeOwners.map((t) => t.threadId);
    // A T3 thread in a project's own folder is left to T3, which settles it when its PR merges (as merge does).
    // Still kept in `ownerThreads` so a succeeded merge can fold into that thread's final wake.
    threads = activeOwners.filter((t) => !(t.backend === "t3" && !t.worktreePath)).map((t) => t.threadId);
  }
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
  const result = updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      if (isDelivered(data, key, bot)) return { alreadyMerged: true };
      const botKey = bot.toLowerCase();
      const cliSlot = data.cliClaims?.[key];
      const cliClaim = cliSlot && typeof cliSlot === "object" ? cliSlot[botKey] : null;
      if (cliClaim) {
        if (pidLive(cliClaim.pid, deps) && leaseFresh(cliClaim.at, CLI_MERGING_STALE_MS, deps)) {
          return { cliBusy: true };
        }
        delete cliSlot[botKey];
        if (!Object.keys(cliSlot).length) delete data.cliClaims[key];
        if (!Object.keys(data.cliClaims).length) delete data.cliClaims;
      }
      const cur = data.merges[key];
      if (cur && !sameBot(cur.bot, bot)) return { refused: cur };
      if (cur && cur.stage !== "waiting" && !movedOut(cur)) return { busy: structuredClone(cur) };
      // The user approved the pinned commit, not what was pushed since: a new head replaces it only with --repin, also
      // once the merge ended with its head-moved wake.
      const pin = pinOf(data, key);
      if (pin && pin.headSha !== spec.headSha && !repin) return { moved: pin };
      delete data.movedPins?.[key];
      if (data.movedPins && !Object.keys(data.movedPins).length) delete data.movedPins;
      const repinned = pin && pin.headSha !== spec.headSha ? { from: pin.headSha, to: spec.headSha } : null;
      // A re-run used up, or a base update asked for, on another head doesn't count for this one.
      const sameHead = cur?.headSha === spec.headSha;
      const rerun = { ...(sameHead && cur.rerun ? { rerun: cur.rerun } : {}), ...(sameHead && cur.baseUpdate ? { baseUpdate: cur.baseUpdate } : {}) };
      // When this head was pinned: the no-checks grace counts from it, so a new head's CI gets its time to show up.
      const pinnedAt = cur?.headSha === spec.headSha ? (cur.pinnedAt ?? cur.createdAt) : at;
      data.merges[key] = { ...spec, stage: "waiting", createdAt: cur?.createdAt ?? at, pinnedAt, updatedAt: at, rev: nextRev(data), ...rerun };
      return { previous: cur && cur.stage === "waiting" ? structuredClone(cur) : null, repinned };
    },
    { empty },
  );
  if (result.alreadyMerged) throw refusal("pr-not-open", `Not queued: PR #${spec.pr} is already merged`, { state: "MERGED", isDraft: false });
  if (result.cliBusy) throw refusal("merge-already-pending", `PR #${spec.pr} is already being merged by \`merge\` for this bot`, { stage: "cli-merging" });
  if (result.refused) throw refusal("merge-already-pending", `PR #${spec.pr} already has a merge queued by ${result.refused.bot}`, { pending: describe(result.refused) });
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
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const keys = Object.keys(data.merges).filter((k) => data.merges[k]?.pr === pr && (!repo || k === keyOf(repo, pr)));
      if (!keys.length) return { cancelled: false, summary: `No merge of PR #${pr} is queued` };
      if (keys.length > 1) throw new Error(`Several repositories have a merge of PR #${pr} queued: pass --repo <owner>/<name>`);
      const e = data.merges[keys[0]];
      if (!sameBot(e.bot, bot)) throw refusal("merge-already-pending", `PR #${pr}'s merge was queued by ${e.bot}`, { pending: describe(e) });
      if (e.stage !== "waiting") return { cancelled: false, pending: describe(e), summary: `PR #${pr} is already being merged (${e.stage}): too late to cancel` };
      delete data.merges[keys[0]];
      return { cancelled: true, pending: describe(e), summary: `Cancelled the queued merge of PR #${pr}` };
    },
    { empty },
  );
}

/** A failed check as a wake lists it: its log excerpt and how it did on the base. */
async function failedDetail(checks, e, cwd, deps) {
  const failed = checks.slice(0, FAILED_MAX);
  const history = await baseHistory([...new Set(failed.map((c) => c.name))], { repo: e.repo, base: e.base, cwd }, deps);
  const excerpts = await Promise.all(failed.map((c) => failedLogExcerpt(c.link, { repo: e.repo, cwd }, deps)));
  return failed.map((c, i) => {
    const logExcerpt = excerpts[i];
    return { name: c.name, ...(c.workflow ? { workflow: c.workflow } : {}), state: c.state, conclusion: c.conclusion, ...(c.link ? { link: c.link } : {}), ...(logExcerpt ? { logExcerpt } : {}), ...(history[c.name] ? { onBase: history[c.name] } : {}) };
  });
}

/**
 * One look at a waiting merge: `{ wait, patch? }` (not yet), `{ fail: outcome }` (don't merge) or `{ merge: true }`
 * (green: merge now), or `{ landed: view }` (someone merged it at the pinned head already).
 */
export async function checkMerge(e, deps = {}) {
  const step = await lookAt(e, deps);
  // A BLOCKED spell is over once GitHub stops saying so (whatever the wait is for): a later one gets its whole grace.
  if (step.wait && e.blockedSince && !step.patch?.blockedSince && !step.blocked) return { ...step, patch: { ...step.patch, blockedSince: null } };
  return step;
}

async function lookAt(e, deps) {
  const cwd = deps.ghCwd ?? homedir();
  const now = nowMs(deps);
  const timedOut = now > Date.parse(e.timeoutAt);
  const fail = (reason, extra = {}) => ({ fail: { outcome: "not-merged", reason, ...extra } });
  const waitOr = (extra = {}, patch) => (timedOut ? fail("timeout", { timeoutMin: e.timeoutMin, ...extra }) : { wait: true, ...(patch ? { patch } : {}) });
  let view;
  let read;
  try {
    [view, read] = await Promise.all([viewPullRequest(e.pr, cwd, deps, { repo: e.repo }), readChecks({ pr: e.pr, repo: e.repo, cwd }, deps)]);
  } catch (err) {
    return waitOr({ error: errText(err) }, { lastError: errText(err) });
  }
  if (view.state === "MERGED") {
    return view.headRefOid === e.headSha ? { landed: view } : fail("already-merged", { headNow: view.headRefOid, ...(view.mergeCommit?.oid ? { mergeCommit: view.mergeCommit.oid } : {}) });
  }
  if (view.state !== "OPEN") return fail("closed");
  if (view.headRefOid !== e.headSha) {
    // The head the base update made (a merge of the pinned head and the base): pinned to it, its checks waited for.
    const repin = await baseUpdateHead(e, view.headRefOid, cwd, deps);
    if (!repin) return fail("head-moved", { headNow: view.headRefOid });
    return timedOut ? fail("timeout", { timeoutMin: e.timeoutMin, headNow: view.headRefOid }) : { wait: true, patch: repin, repinned: true };
  }
  if (view.isDraft) return fail("not-mergeable", { error: "the PR is a draft" });

  const required = read.checks.filter((c) => c.required);
  const green = () => mergeableOr(view, e, now, waitOr, fail);
  if (!required.length) return now - Date.parse(e.pinnedAt ?? e.createdAt) < NO_CHECKS_GRACE_MS ? waitOr({ pendingChecks: [] }) : green();
  const rerunAt = e.rerun ? Date.parse(e.rerun.at) : null;
  // A failed check that completed before the re-run is its old attempt: pending for a while (the new one may not show yet).
  const stale = (c) => rerunAt !== null && now - rerunAt < RERUN_GRACE_MS && (!c.completedAt || Date.parse(c.completedAt) < rerunAt);
  const failing = required.filter((c) => checkVerdict(c) === "fail" && !stale(c));
  const pending = required.filter((c) => checkVerdict(c) === "pending" || (checkVerdict(c) === "fail" && stale(c)));
  if (failing.length) {
    const runs = [...new Set(failing.map((c) => actionsJob(c.link)?.runId).filter(Boolean))];
    // Only cancelled (none failed): run again once, whole runs (a cancel may have stopped jobs before they started).
    const cancelledOnly = failing.every((c) => c.conclusion === "cancel");
    if (cancelledOnly && e.rerunCancelled !== false && !e.rerun && runs.length && !timedOut) {
      const errors = [];
      for (const id of runs) {
        try {
          await gh(["run", "rerun", id, ...repoArgs(e.repo)], cwd, deps);
        } catch (err) {
          errors.push(errText(err));
        }
      }
      const rerun = { at: new Date(now).toISOString(), runs, checks: failing.map((c) => c.name), reason: "cancelled", ...(errors.length ? { errors } : {}) };
      if (errors.length < runs.length) return { wait: true, patch: { rerun } };
      return fail("checks-failed", { failedChecks: await failedDetail(failing, e, cwd, deps), rerun });
    }
    // After the automatic re-run of cancelled checks, --rerun-failed-once still has its own for a real failure.
    const failedRerunLeft = !e.rerun || (e.rerun.reason === "cancelled" && !cancelledOnly);
    if (e.rerunFailedOnce && failedRerunLeft && runs.length && !timedOut) {
      const errors = [];
      for (const id of runs) {
        try {
          await gh(["run", "rerun", id, ...repoArgs(e.repo), "--failed"], cwd, deps);
        } catch (err) {
          errors.push(errText(err));
        }
      }
      const rerun = { at: new Date(now).toISOString(), runs, checks: failing.map((c) => c.name), ...(errors.length ? { errors } : {}) };
      // Not one re-run started: nothing to wait for.
      if (errors.length < runs.length) return { wait: true, patch: { rerun } };
      return fail("checks-failed", { failedChecks: await failedDetail(failing, e, cwd, deps), rerun });
    }
    return fail("checks-failed", { failedChecks: await failedDetail(failing, e, cwd, deps), ...(e.rerun ? { rerun: e.rerun } : {}) });
  }
  if (pending.length) return waitOr({ pendingChecks: pending.map((c) => c.name) });
  return green();
}

/**
 * Green: merge, unless GitHub says it conflicts, hasn't worked out whether it merges (wait), or is BLOCKED (wait up
 * to BLOCKED_GRACE_MS from when it was first seen so: a required check may not be reported yet; then not-mergeable).
 * Anything else gh pr merge decides.
 */
function mergeableOr(view, e, now, waitOr, fail) {
  if (view.mergeable === "CONFLICTING" || view.mergeStateStatus === "DIRTY") return fail("conflict");
  if (view.mergeable === "UNKNOWN") return waitOr({ error: "GitHub hasn't worked out whether it merges yet" });
  // A base update asked for and not the head yet: wait for it (a merge now would lose to the base again).
  if (e.baseUpdate && !e.baseUpdate.to) {
    if (now - Date.parse(e.baseUpdate.at) < BASE_UPDATE_GRACE_MS) return waitOr({ error: "waiting for the base update to show as the PR's head" });
    return fail("merge-failed", { error: "GitHub took the base update but the PR's head never moved to it", baseUpdate: e.baseUpdate });
  }
  // Behind a base that requires branches to be up to date: the base merged in first (once).
  if (view.mergeStateStatus === "BEHIND" && e.updateBranch !== false && !e.baseUpdate) {
    // Never a new commit on the PR's branch for a merge that has timed out.
    const late = waitOr();
    return late.fail ? late : { updateBase: true };
  }
  if (view.mergeStateStatus === "BLOCKED") {
    const since = e.blockedSince ? Date.parse(e.blockedSince) : now;
    const error = "GitHub says the merge is blocked (a required review, or a required check not reported yet)";
    if (now - since >= BLOCKED_GRACE_MS) return fail("not-mergeable", { error, mergeStateStatus: "BLOCKED" });
    const step = waitOr({ error, mergeStateStatus: "BLOCKED" }, e.blockedSince ? undefined : { blockedSince: new Date(now).toISOString() });
    return step.wait ? { ...step, blocked: true } : step;
  }
  return { merge: true };
}

/**
 * Ask GitHub to merge the latest base into the PR's branch (`update-branch`, guarded by the pinned head). `{ patch }`
 * with `baseUpdate` (`{ at, from }`; with `to` and `upToDate` when there was nothing to merge in, so the merge is only
 * tried again) to wait for the new head, or `{ fail }` on a conflict or an error. Never throws.
 */
async function updateBase(e, deps) {
  const cwd = deps.ghCwd ?? homedir();
  const at = iso(deps);
  try {
    await gh(["api", "-X", "PUT", `repos/${e.repo}/pulls/${e.pr}/update-branch`, "-f", `expected_head_sha=${e.headSha}`], cwd, deps);
    return { patch: { baseUpdate: { at, from: e.headSha } } };
  } catch (err) {
    const text = errText(err);
    if (/no new commits|already up.to.date/i.test(text)) return { patch: { baseUpdate: { at, from: e.headSha, to: e.headSha, upToDate: true } } };
    const reason = /conflict/i.test(text) ? "conflict" : "merge-failed";
    return { fail: { outcome: "not-merged", reason, error: text, baseUpdate: { at, from: e.headSha, failed: true } } };
  }
}

/**
 * The PR's head moved to `headNow` after the base update this merge asked for: when `headNow` is the merge GitHub made
 * (committed by GitHub, `web-flow`, within BASE_UPDATE_GRACE_MS of the update; two parents: the pinned head and a commit
 * of the base branch), the patch that pins it (its checks get their own run, and their own re-run); null otherwise
 * (someone pushed, even a merge of the base of their own: `head-moved` as before). Never throws.
 */
async function baseUpdateHead(e, headNow, cwd, deps) {
  if (!e.baseUpdate || e.baseUpdate.from !== e.headSha || e.baseUpdate.to || !headNow || !e.base) return null;
  if (nowMs(deps) - Date.parse(e.baseUpdate.at) > BASE_UPDATE_GRACE_MS) return null;
  let commit;
  try {
    commit = JSON.parse(await gh(["api", `repos/${e.repo}/commits/${headNow}`, "--jq", "{parents: [.parents[].sha], committer: .committer.login}"], cwd, deps));
  } catch {
    return null;
  }
  const parents = commit?.parents;
  if (!Array.isArray(parents) || parents.length !== 2 || !parents.includes(e.headSha) || commit.committer !== "web-flow") return null;
  // The other parent is the base's tip, or behind it (the base moved on since): GitHub's compare says the base is
  // identical to it or ahead of it.
  const other = parents.find((p) => p !== e.headSha);
  let status;
  try {
    status = String(await gh(["api", `repos/${e.repo}/compare/${other}...${e.base}`, "--jq", ".status"], cwd, deps)).trim();
  } catch {
    return null;
  }
  if (status !== "identical" && status !== "ahead") return null;
  return { headSha: headNow, pinnedAt: iso(deps), baseUpdate: { ...e.baseUpdate, to: headNow }, rerun: undefined, blockedSince: undefined };
}

/** After gh accepted the merge: read it back, settle the PR's threads, run the syncs. Never throws. */
async function finishMerge(e, deps) {
  const cwd = deps.ghCwd ?? homedir();
  const warnings = [];
  const after = await viewPullRequest(e.pr, cwd, deps, { repo: e.repo }).catch((err) => {
    warnings.push(`gh accepted the merge, but the PR could not be read again (${errText(err)}): no thread settled, nothing synced`);
    return null;
  });
  const merged = after ? after.state === "MERGED" : null;
  if (merged === false) warnings.push(`gh accepted the merge but the PR is ${String(after.state).toLowerCase()} (queued?): no thread settled, nothing synced`);
  const settled = [];
  // One the bot keeps open (`keep-open`) is left unsettled: the watcher would only unsettle it again.
  const keptOpen = [];
  for (const id of merged ? (e.threads ?? []) : []) {
    try {
      const out =
        (deps.getThread ?? getThread)(id)?.state !== "settled"
          ? await (deps.organizeThread ?? organizeThread)({ bot: e.bot, thread: id, action: "settle", anyThread: true, auto: true }, deps)
          : null;
      (out?.keptOpen ? keptOpen : settled).push(id);
    } catch (err) {
      warnings.push(`could not settle thread ${id}: ${errText(err)}`);
    }
  }
  const synced = merged ? await runSyncs(e.syncPaths ?? [], deps, (m) => errText(m)) : [];
  return {
    outcome: merged ? "merged" : merged === false ? "queued" : "unknown",
    ...(after?.mergeCommit?.oid ? { mergeCommit: after.mergeCommit.oid } : {}),
    ...(after?.mergedAt ? { mergedAt: after.mergedAt } : {}),
    settled,
    ...(keptOpen.length ? { keptOpen } : {}),
    ...(e.syncPaths?.length && merged ? { synced } : {}),
    ...(e.restartWatcher && merged ? { restartWatcher: true } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** The `merge-result` wake for a finished entry (lib/wake/statuses.js MERGE_STATUS). */
export function buildMergeWakePayload(e, at) {
  const o = e.outcome ?? {};
  return {
    bot: e.bot,
    threadId: e.threads?.[0] ?? null,
    title: null,
    projectId: null,
    status: MERGE_STATUS,
    reason: wakeReason(MERGE_STATUS),
    // Stable timestamp from when the merge reached `done`: retries and recoveries keep the same delivery id (openbot).
    at: e.doneAt ?? at,
    merge: {
      ...o,
      ...(e.baseUpdate && !o.baseUpdate ? { baseUpdate: e.baseUpdate } : {}),
      ...(e.rerun && !o.rerun ? { rerun: e.rerun } : {}),
      repo: e.repo,
      pr: e.pr,
      url: e.url ?? null,
      branch: e.branch,
      base: e.base,
      method: e.method,
      headSha: e.headSha,
      threads: e.threads ?? [],
    },
  };
}

/** Whether `entry` belongs to `(threadId, bot)` (its settled/owner threads, or its PR URL in `prUrls`). */
function matchesThread(entry, threadId, bot, prUrls = []) {
  if (!entry || !sameBot(entry.bot, bot)) return false;
  if ((entry.threads ?? []).includes(threadId) || (entry.ownerThreads ?? []).includes(threadId)) return true;
  if (!entry.repo || !entry.pr || !prUrls?.length) return false;
  const targetKey = keyOf(entry.repo, entry.pr);
  return prUrls.some((u) => prKeyOfUrl(u) === targetKey);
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
 * Move one entry as far as it goes in this pass. Returns what happened: `waiting`, `wake` (a finished entry with its
 * payload; the caller claims delivery, delivers it and then calls `wakeDelivered`/`wakeFailed`) or null (gone,
 * already delivered, or changed meanwhile).
 * `deps`: run, now, pendingFile, organizeThread, getThread, sync, ghCwd, log, canSend, pid, ownerId, isPidAlive.
 */
export async function advanceMerge(key, deps = {}) {
  const log = deps.log ?? (() => {});
  const maySend = () => (typeof deps.canSend === "function" ? deps.canSend() : true);
  let e = readPendingMerges(deps)[key];
  if (!e) return null;
  if (e.stage === "cli-merging") {
    if (pidLive(e.cliPid, deps) && leaseFresh(e.cliAt, CLI_MERGING_STALE_MS, deps)) return { state: "waiting" };
    // A `merge` CLI process died mid-merge: check GitHub directly. If the PR is still OPEN (CLI died before `gh`
    // merged it), restore `waiting` so the approved merge-when-green entry isn't consumed; if MERGED, verify which
    // head landed (the queued head, or the CLI's gated `cliHeadSha`) instead of blindly assuming `e.headSha`.
    let view = null;
    const clearCli = { cliPid: undefined, cliAt: undefined, cliHeadSha: undefined };
    try {
      view = await viewPullRequest(e.pr, deps.ghCwd ?? homedir(), deps, { repo: e.repo });
    } catch (err) {
      if (nowMs(deps) <= Date.parse(e.timeoutAt)) return { state: "waiting" };
      e = commit(
        key,
        e.rev,
        {
          stage: "done",
          doneAt: iso(deps),
          ...clearCli,
          outcome: { outcome: "unknown", error: errText(err), warnings: ["a `merge` command stopped mid-merge, and GitHub couldn't be asked whether it landed: check it with pr-status"] },
        },
        deps,
      );
      if (!e) return null;
    }
    if (view && view.state === "MERGED") {
      if (wasDelivered(key, e.bot, deps)) {
        remove(key, e.rev, deps);
        log("merge-wake-suppressed", { key, bot: e.bot, reason: "already-delivered" });
        return null;
      }
      const landed = view.headRefOid ?? null;
      if (landed && landed !== e.headSha && landed !== e.cliHeadSha) {
        const outcome = { outcome: "not-merged", reason: "already-merged", ...(view.mergedAt ? { mergedAt: view.mergedAt } : {}), ...(view.mergeCommit?.oid ? { mergeCommit: view.mergeCommit.oid } : {}) };
        e = commit(key, e.rev, { stage: "done", outcome, doneAt: iso(deps), ...clearCli }, deps);
        if (!e) return null;
      } else {
        e = commit(key, e.rev, { stage: "merged", ...(landed && landed === e.cliHeadSha ? { headSha: landed } : {}), ...clearCli }, deps);
        if (!e) return null;
      }
    } else if (view) {
      // Still OPEN (or CLOSED): restore `waiting` so the normal waiting path checks CI/head or reports `closed`.
      e = commit(key, e.rev, { stage: "waiting", ...clearCli }, deps);
      if (!e) return null;
    }
  }
  if (e.stage === "waiting") {
    if (wasDelivered(key, e.bot, deps)) {
      remove(key, e.rev, deps);
      log("merge-wake-suppressed", { key, bot: e.bot, reason: "already-delivered" });
      return null;
    }
    const step = await checkMerge(e, deps);
    if (step.updateBase) {
      if (!maySend()) return { state: "waiting" };
      const up = await updateBase(e, deps);
      if (up.patch) {
        log("merge-base-update", { key, from: e.headSha, ...(up.patch.baseUpdate.upToDate ? { upToDate: true } : {}) });
        if (!commit(key, e.rev, up.patch, deps)) recordBaseUpdate(key, e.headSha, up.patch.baseUpdate, deps);
        return { state: "waiting" };
      }
      e = commit(key, e.rev, { stage: "done", outcome: up.fail, doneAt: iso(deps) }, deps);
      if (!e) return null;
      log("merge-not-merged", { key, reason: up.fail.reason });
      return { state: "wake", entry: e, payload: buildMergeWakePayload(e, e.doneAt) };
    }
    if (step.wait) {
      if (step.patch) {
        if (step.patch.rerun) {
          log("merge-rerun", { key, runs: step.patch.rerun.runs, checks: step.patch.rerun.checks, ...(step.patch.rerun.reason ? { reason: step.patch.rerun.reason } : {}) });
          recordRerun(key, e.headSha, step.patch.rerun, deps);
        } else {
          if (step.repinned) log("merge-repinned", { key, from: e.headSha, to: step.patch.headSha });
          commit(key, e.rev, step.patch, deps);
        }
      }
      return { state: "waiting" };
    }
    if (step.fail) {
      if (step.fail.reason === "already-merged" && wasDelivered(key, e.bot, deps)) {
        remove(key, e.rev, deps);
        log("merge-wake-suppressed", { key, bot: e.bot, reason: "already-delivered" });
        return null;
      }
      e = commit(key, e.rev, { stage: "done", outcome: step.fail, doneAt: iso(deps) }, deps);
      if (!e) return null;
      log("merge-not-merged", { key, reason: step.fail.reason });
    } else if (step.landed) {
      if (wasDelivered(key, e.bot, deps)) {
        remove(key, e.rev, deps);
        log("merge-wake-suppressed", { key, bot: e.bot, reason: "already-delivered" });
        return null;
      }
      e = commit(key, e.rev, { stage: "merged" }, deps);
      if (!e) return null;
    } else {
      if (!maySend()) return { state: "waiting" };
      // Claimed before gh is asked: from here on the CLI can't change or cancel it.
      e = commit(key, e.rev, { stage: "merging" }, deps);
      if (!e) return null;
      e = await mergeNow(key, e, deps);
      if (!e) return null;
    }
  }
  if (e.stage === "merging") {
    // A pass that stopped between the claim and gh's answer: GitHub says whether it landed.
    let view = null;
    try {
      view = await viewPullRequest(e.pr, deps.ghCwd ?? homedir(), deps, { repo: e.repo });
    } catch (err) {
      // GitHub can't be asked: tried again each pass until the merge's timeout, then the bot is told.
      if (nowMs(deps) <= Date.parse(e.timeoutAt)) return { state: "waiting" };
      e = commit(
        key,
        e.rev,
        {
          stage: "done",
          doneAt: iso(deps),
          outcome: { outcome: "unknown", error: errText(err), warnings: ["the watcher stopped while asking gh to merge, and GitHub couldn't be asked whether it landed: check it with pr-status"] },
        },
        deps,
      );
      if (!e) return null;
    }
    // Not merged: gh may have put it in GitHub's merge queue, or never been asked. Asking again could only fail on a
    // queued one, so the bot is told instead (it can queue the merge again).
    const unknown = view && {
      outcome: "unknown",
      warnings: [`the watcher stopped while asking gh to merge; GitHub shows the PR ${String(view.state).toLowerCase()} (in a merge queue, or not merged): check it with pr-status`],
    };
    if (view) {
      if (view.state === "MERGED" && wasDelivered(key, e.bot, deps)) {
        remove(key, e.rev, deps);
        log("merge-wake-suppressed", { key, bot: e.bot, reason: "already-delivered" });
        return null;
      }
      if (view.state === "MERGED" && view.headRefOid && view.headRefOid !== e.headSha) {
        const outcome = { outcome: "not-merged", reason: "already-merged", ...(view.mergedAt ? { mergedAt: view.mergedAt } : {}), ...(view.mergeCommit?.oid ? { mergeCommit: view.mergeCommit.oid } : {}) };
        e = commit(key, e.rev, { stage: "done", outcome, doneAt: iso(deps) }, deps);
        if (!e) return null;
      } else {
        e = commit(key, e.rev, view.state === "MERGED" ? { stage: "merged" } : { stage: "done", outcome: unknown, doneAt: iso(deps) }, deps);
        if (!e) return null;
      }
    }
  }
  if (e.stage === "finishing") {
    // Another live watcher is running settle + sync right now: don't run them twice.
    if (pidLive(e.finishingPid, deps) && leaseFresh(e.finishingAt, FINISHING_STALE_MS, deps)) return { state: "waiting" };
    if (!maySend()) return { state: "waiting" };
    e = commit(key, e.rev, { stage: "merged", finishingPid: undefined, finishingOwner: undefined, finishingAt: undefined }, deps);
    if (!e) return null;
  }
  if (e.stage === "merged") {
    if (!maySend()) return { state: "waiting" };
    // Claim before settling and syncing so an overlapping watcher doesn't run finishMerge concurrently.
    e = commit(key, e.rev, { stage: "finishing", finishingPid: deps.pid ?? process.pid, finishingOwner: deps.ownerId ?? null, finishingAt: iso(deps) }, deps);
    if (!e) return null;
    const outcome = await finishMerge(e, deps);
    e = commit(key, e.rev, { stage: "done", outcome, doneAt: iso(deps), finishingPid: undefined, finishingOwner: undefined, finishingAt: undefined }, deps);
    if (!e) return null;
    log("merge-merged", { key, outcome: outcome.outcome, settled: outcome.settled.length });
  }
  if (e.stage === "delivering") {
    // Active delivery (another live watcher, or our own core delivering a folded wake): wait for it to finish.
    if (e.deliveringVia === "folded-wake" && deps.ownerId && e.deliveringOwner === deps.ownerId) return { state: "waiting" };
    if (pidLive(e.deliveringPid, deps) && leaseFresh(e.deliveringAt, DELIVERING_STALE_MS, deps)) return { state: "waiting" };
    // A standalone delivery on a deduping connector (OpenBot) can safely retry using the persisted `doneAt` / delivery ID.
    if (e.deliveringVia === "merge-result" && e.deliveringDedupes && e.doneAt) {
      log("merge-wake-recovered", { key, bot: e.bot, pr: e.pr, repo: e.repo, outcome: e.outcome?.outcome ?? null, deliveringPid: e.deliveringPid ?? null });
      e = commit(key, e.rev, { stage: "done", standaloneOnly: true, deliveringPid: undefined, deliveringOwner: undefined, deliveringAt: undefined, deliveringVia: undefined, deliveringThread: undefined, deliveringDedupes: undefined }, deps);
      if (!e) return null;
    } else {
      // The delivering watcher died mid-POST on a non-deduping connector or folded wake: don't send a duplicate.
      log("merge-wake-interrupted", { key, bot: e.bot, pr: e.pr, repo: e.repo, outcome: e.outcome?.outcome ?? null, deliveringPid: e.deliveringPid ?? null });
      remove(key, e.rev, deps, { recordAs: "interrupted" });
      return null;
    }
  }
  if (e.stage === "done") {
    if (e.outcome?.outcome === "merged" && wasDelivered(key, e.bot, deps)) {
      remove(key, e.rev, deps);
      log("merge-wake-suppressed", { key, bot: e.bot, reason: "already-delivered" });
      return null;
    }
    return { state: "wake", entry: e, payload: buildMergeWakePayload(e, e.doneAt ?? iso(deps)) };
  }
  return null;
}

async function mergeNow(key, e, deps) {
  const args = ["pr", "merge", String(e.pr), ...repoArgs(e.repo), `--${e.method}`, "--match-head-commit", e.headSha, ...(e.body !== undefined ? ["--body", e.body] : [])];
  try {
    await gh(args, deps.ghCwd ?? homedir(), deps);
  } catch (err) {
    // gh may have failed (or timed out) after GitHub merged it: GitHub says.
    const view = await viewPullRequest(e.pr, deps.ghCwd ?? homedir(), deps, { repo: e.repo }).catch(() => null);
    if (view?.state === "MERGED" && view.headRefOid === e.headSha) return commit(key, e.rev, { stage: "merged" }, deps);
    deps.log?.("merge-refused", { key, error: errText(err) });
    // Lost a race to the base (the PR still open at the pinned head, no conflict, and GitHub says the branch is behind or
    // gh says the base moved): the base merged in and tried again, once. Any other refusal wakes the bot as before.
    const baseMoved = view?.mergeStateStatus === "BEHIND" || BASE_RACE_RE.test(String(err?.message ?? err));
    const raced = baseMoved && view?.state === "OPEN" && view.headRefOid === e.headSha && view.mergeable !== "CONFLICTING" && view.mergeStateStatus !== "DIRTY";
    if (raced && e.updateBranch !== false && !e.baseUpdate) {
      const up = await updateBase(e, deps);
      if (up.patch) {
        deps.log?.("merge-retry", { key, from: e.headSha, ...(up.patch.baseUpdate.upToDate ? { upToDate: true } : {}) });
        return commit(key, e.rev, { stage: "waiting", ...up.patch }, deps);
      }
      return commit(key, e.rev, { stage: "done", outcome: { ...up.fail, error: `${errText(err)}; then ${up.fail.error}` }, doneAt: iso(deps) }, deps);
    }
    return commit(key, e.rev, { stage: "done", outcome: { outcome: "not-merged", reason: "merge-failed", error: errText(err) }, doneAt: iso(deps) }, deps);
  }
  return commit(key, e.rev, { stage: "merged" }, deps);
}

/**
 * Atomically claim a `done` entry right before POSTing its wake so two watchers (or a thread wake folding it and
 * merge-watch) can never deliver the same merge twice. Returns `{ entry, payload }`, `{ alreadyDelivered: true }`,
 * or null if another caller already claimed/changed it.
 */
export function claimDelivery(e, { ownerId = null, via = "merge-result", threadId = null, dedupesRetries = false } = {}, deps = {}) {
  const key = keyOf(e.repo, e.pr);
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const cur = data.merges[key];
      if (!cur || cur.rev !== e.rev || cur.stage !== "done") return null;
      if (cur.outcome?.outcome === "merged" && isDelivered(data, key, cur.bot)) {
        delete data.merges[key];
        return { alreadyDelivered: true };
      }
      const at = iso(deps);
      Object.assign(cur, {
        stage: "delivering",
        // Persist a stable `doneAt` on pre-upgrade `done` entries so retries keep the same OpenBot delivery ID.
        doneAt: cur.doneAt ?? at,
        deliveringPid: deps.pid ?? process.pid,
        deliveringOwner: ownerId,
        deliveringAt: at,
        deliveringVia: via,
        ...(dedupesRetries ? { deliveringDedupes: true } : {}),
        ...(threadId ? { deliveringThread: threadId } : {}),
        rev: nextRev(data),
        updatedAt: at,
      });
      const entry = structuredClone(cur);
      return { entry, payload: buildMergeWakePayload(entry, entry.doneAt) };
    },
    { empty },
  );
}

/**
 * Atomically claim a succeeded (`outcome: "merged"`) `done` merge for `(threadId, bot)` so the watcher core can fold
 * its `merge` block into the thread's `completed` / `final` wake instead of sending two wakes. Never claims a failed
 * or non-merged outcome. Fast-paths with a lockless read when nothing matches.
 */
export function claimMergeForThread({ threadId, bot, prUrls = [] }, { ownerId = null } = {}, deps = {}) {
  const snap = readPendingMerges(deps);
  const candidate = Object.entries(snap).find(([, e]) => e?.stage === "done" && !e.standaloneOnly && e.outcome?.outcome === "merged" && matchesThread(e, threadId, bot, prUrls));
  if (!candidate) return null;
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      for (const [key, cur] of Object.entries(data.merges)) {
        if (!cur || cur.stage !== "done" || cur.standaloneOnly || cur.outcome?.outcome !== "merged" || !matchesThread(cur, threadId, bot, prUrls)) continue;
        if (isDelivered(data, key, cur.bot)) {
          delete data.merges[key];
          continue;
        }
        const at = iso(deps);
        Object.assign(cur, {
          stage: "delivering",
          doneAt: cur.doneAt ?? at,
          deliveringPid: deps.pid ?? process.pid,
          deliveringOwner: ownerId,
          deliveringAt: at,
          deliveringVia: "folded-wake",
          deliveringThread: threadId,
          rev: nextRev(data),
          updatedAt: at,
        });
        const entry = structuredClone(cur);
        return { entry, merge: buildMergeWakePayload(entry, entry.doneAt).merge };
      }
      return null;
    },
    { empty },
  );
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

const WATCHER_OWNED_STAGES = new Set(["merging", "merged", "finishing", "delivering"]);

/**
 * `merge` CLI: hold off any waiting merge-when-green entry of `bot` — or reserve ownership in `cliClaims` when no
 * queue entry exists yet so a concurrent `merge-when-green` cannot slip in while `merge` is running. If the watcher
 * (or another live `merge` CLI) already owns landing or reporting this PR for `bot`, returns `{ claimed: false, busy: true, stage }`.
 */
export function claimCliMerge({ repo, pr, bot, headSha }, deps = {}) {
  const key = keyOf(repo, pr);
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const cur = data.merges[key];
      if (cur && sameBot(cur.bot, bot)) {
        if (WATCHER_OWNED_STAGES.has(cur.stage) || (cur.stage === "done" && cur.outcome?.outcome === "merged")) {
          return { claimed: false, busy: true, stage: cur.stage };
        }
        if (cur.stage === "cli-merging" && pidLive(cur.cliPid, deps) && leaseFresh(cur.cliAt, CLI_MERGING_STALE_MS, deps)) {
          return { claimed: false, busy: true, stage: cur.stage };
        }
        if (cur.stage === "waiting" || cur.stage === "cli-merging") {
          const at = iso(deps);
          Object.assign(cur, { stage: "cli-merging", cliPid: deps.pid ?? process.pid, cliAt: at, ...(headSha ? { cliHeadSha: headSha } : {}), rev: nextRev(data), updatedAt: at });
          return { claimed: true, rev: cur.rev, inQueue: true };
        }
      }
      const claims = data.cliClaims && typeof data.cliClaims === "object" ? data.cliClaims : {};
      const slot = claims[key] && typeof claims[key] === "object" ? claims[key] : {};
      const botKey = bot.toLowerCase();
      const existing = slot[botKey];
      if (existing && pidLive(existing.pid, deps) && leaseFresh(existing.at, CLI_MERGING_STALE_MS, deps)) {
        return { claimed: false, busy: true, stage: "cli-merging" };
      }
      const at = iso(deps);
      const rev = nextRev(data);
      slot[botKey] = { bot, pid: deps.pid ?? process.pid, at, ...(headSha ? { headSha } : {}), rev };
      claims[key] = slot;
      data.cliClaims = claims;
      return { claimed: true, rev, inQueue: false };
    },
    { empty },
  );
}

/** `merge` CLI: renew a live `cli-merging` claim (or standalone `cliClaims` reservation) during long post-merge work. */
export function touchCliMerge({ repo, pr, rev }, deps = {}) {
  const key = keyOf(repo, pr);
  return updateJsonFile(
    file(deps),
    (data) => {
      const at = iso(deps);
      let touched = false;
      const slot = data.cliClaims?.[key];
      if (slot && typeof slot === "object") {
        for (const c of Object.values(slot)) {
          if (c?.rev === rev) {
            c.at = at;
            touched = true;
          }
        }
      }
      data.merges = merges(data);
      const cur = data.merges[key];
      if (cur && cur.stage === "cli-merging" && cur.rev === rev) {
        cur.cliAt = at;
        cur.updatedAt = at;
        touched = true;
      }
      return touched;
    },
    { empty },
  );
}

/** `merge` CLI: release a `cli-merging` claim (or standalone `cliClaims` reservation) when `gh pr merge` did not confirm a merge. */
export function releaseCliMerge({ repo, pr, rev }, deps = {}) {
  const key = keyOf(repo, pr);
  return updateJsonFile(
    file(deps),
    (data) => {
      let released = false;
      const slot = data.cliClaims?.[key];
      if (slot && typeof slot === "object") {
        for (const [bk, c] of Object.entries(slot)) {
          if (c?.rev === rev) {
            delete slot[bk];
            released = true;
          }
        }
        if (!Object.keys(slot).length) delete data.cliClaims[key];
        if (!Object.keys(data.cliClaims).length) delete data.cliClaims;
      }
      data.merges = merges(data);
      const cur = data.merges[key];
      if (cur && cur.stage === "cli-merging" && cur.rev === rev) {
        cur.stage = "waiting";
        delete cur.cliPid;
        delete cur.cliAt;
        delete cur.cliHeadSha;
        cur.rev = nextRev(data);
        cur.updatedAt = iso(deps);
        released = true;
      }
      return released;
    },
    { empty },
  );
}

/**
 * `merge` CLI: PR `pr` in `repo` merged for `bot`. Drops any queued merge-when-green entry or CLI reservation of that
 * same bot (whatever stage it was in) and records the merge in `delivered` so the watcher never settles, syncs or wakes
 * a second time for it. Another bot's queued entry is left alone so that bot still gets its one wake.
 */
export function completeCliMerge({ repo, pr, bot, headSha = null, mergeCommit = null, mergedAt = null }, deps = {}) {
  const key = keyOf(repo, pr);
  return updateJsonFile(
    file(deps),
    (data) => {
      const botKey = bot.toLowerCase();
      const slot = data.cliClaims?.[key];
      if (slot && typeof slot === "object" && slot[botKey]) {
        delete slot[botKey];
        if (!Object.keys(slot).length) delete data.cliClaims[key];
        if (!Object.keys(data.cliClaims).length) delete data.cliClaims;
      }
      data.merges = merges(data);
      const cur = data.merges[key];
      const removed = Boolean(cur && sameBot(cur.bot, bot));
      if (removed) delete data.merges[key];
      recordDelivered(data, key, { bot, headSha, mergeCommit, mergedAt, outcome: "merged", via: "cli-merge", at: iso(deps) }, deps);
      return { removed };
    },
    { empty },
  );
}

/** The wake went out (standalone or folded into a thread wake): remove the entry and record a succeeded merge. */
export function wakeDelivered(e, deps = {}) {
  return remove(keyOf(e.repo, e.pr), e.rev, deps, { recordAs: deps.via ?? "merge-result" });
}

/**
 * The wake didn't go out: restore `stage: "done"` (clearing delivery claim fields) to try again next pass, until
 * MAX_WAKE_TRIES (or a permanent failure) drops it. `standaloneOnly: true` pins retries to standalone `merge-result`
 * (used when a deduping connector had an uncertain standalone response so a later fold cannot switch delivery IDs).
 * A wake group's merges whose one wake had an uncertain response on such a connector are retried together under the
 * same delivery id: the first carries `groupRetry` (`{ name, keys }`), each other one `heldBy` (the first's key).
 */
export function wakeFailed(e, { permanent = false, countTry = true, standaloneOnly = false, groupRetry = null, heldBy = null } = {}, deps = {}) {
  const key = keyOf(e.repo, e.pr);
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const cur = data.merges[key];
      if (!cur || cur.rev !== e.rev) return false;
      const tries = (cur.wakeTries ?? 0) + (countTry ? 1 : 0);
      if (permanent || tries >= MAX_WAKE_TRIES) {
        delete data.merges[key];
        const kept = Object.fromEntries(Object.entries(movedPins(data)).filter(([, p]) => nowMs(deps) - Date.parse(p?.at) < MOVED_PIN_KEEP_MS));
        if (cur.outcome?.reason === "head-moved") kept[key] = { headSha: cur.headSha, at: iso(deps) };
        if (Object.keys(kept).length) data.movedPins = kept;
        else delete data.movedPins;
        return true;
      }
      cur.stage = "done";
      clearClaims(cur);
      if (standaloneOnly) cur.standaloneOnly = true;
      if (groupRetry) cur.groupRetry = groupRetry;
      if (heldBy) cur.heldBy = heldBy;
      cur.wakeTries = tries;
      cur.rev = nextRev(data);
      cur.updatedAt = iso(deps);
      return false;
    },
    { empty },
  );
}
