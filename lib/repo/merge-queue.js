import { homedir } from "node:os";
import path from "node:path";
import { openThreadWorker } from "../backend/index.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";
import { expandHome, pendingMergesPath } from "../paths.js";
import { redactStrict } from "../redact.js";
import { organizeThread } from "../sessions/thread-actions.js";
import { readSettings } from "../state/settings.js";
import { getThread } from "../state/thread-store.js";
import { assertBotMayUseThread } from "../state/thread-access.js";
import { MERGE_STATUS, wakeReason } from "../wake/statuses.js";
import { actionsJob, baseHistory, checkVerdict, failedLogExcerpt, localCheckouts, ownerThreads, readChecks, repoOfUrl } from "./checks.js";
import { gh, repoArgs, viewPullRequest } from "./git.js";
import { allowedMergeMethods, methodAllowed, resolveMergeMethod, runSyncs } from "./merge.js";
import { assertNotInThread } from "./thread-guard.js";

/**
 * `merge-when-green`: a merge the bot asked for (after the user approved it) that the watcher finishes. The command
 * pins the PR's head commit and queues the merge in `pending-merges.json` (data folder); the watcher
 * (lib/watcher/merge-watch.js) then checks each queued merge about once a minute (advanceMerge) and, once the PR's
 * required GitHub checks pass, runs `gh pr merge --match-head-commit <pinned sha>`, settles the PR's thread, runs the
 * syncs and sends the bot one `merge-result` wake. It merges nothing when a required check fails (after one re-run of
 * the failed jobs with `rerunFailedOnce`), the head moved, the PR conflicts, is closed or a draft, or the timeout
 * passes: the wake says why.
 *
 * Queuing again for the same PR updates a waiting merge's options. When the PR's head moved since it was pinned, that is
 * refused (`head-moved`, the entry left as it is) unless `repin` is given: the approval was for the pinned commit. That
 * holds after the merge ended with its head-moved wake too: the pin is kept (`movedPins`, for MOVED_PIN_KEEP_MS).
 *
 * Each entry, keyed `<owner/name>#<pr>`, moves through `stage`: `waiting` (checks not green yet) → `merging` (claimed
 * just before `gh pr merge`) → `merged` (gh accepted it: settle and sync next) → `done` (`outcome` known, wake owed),
 * and is removed once its wake is delivered. Every change is written before the next step, so a watcher restart picks
 * an entry up where it was; `rev` (bumped on each change) keeps a cancel or a re-queue from the CLI from racing the
 * watcher. Only a `waiting` merge can be cancelled or changed.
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
const keyOf = (repo, pr) => `${String(repo).toLowerCase()}#${pr}`;
const sameBot = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
const errText = (e) => redactStrict(String(e?.message ?? e)).slice(0, ERROR_MAX);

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

/** Locked change of one entry, only when it is still at `rev` (else null: the CLI or another pass changed it). */
function commit(key, rev, patch, deps) {
  return updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
      const cur = data.merges[key];
      if (!cur || cur.rev !== rev) return null;
      Object.assign(cur, patch, { rev: nextRev(data), updatedAt: iso(deps) });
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
      if (!cur || cur.stage !== "waiting" || cur.headSha !== headSha || cur.rerun) return false;
      Object.assign(cur, { rerun, rev: nextRev(data), updatedAt: iso(deps) });
      return true;
    },
    { empty },
  );
}

/** How long the pin of a merge that ended `head-moved` is kept, so a later call on the new head still needs --repin. */
export const MOVED_PIN_KEEP_MS = 30 * 24 * 60 * 60_000;

/** `movedPins`: key -> { headSha, at }, the pin of a merge dropped after its head moved (see queueMerge). */
const movedPins = (data) => (data?.movedPins && typeof data.movedPins === "object" && !Array.isArray(data.movedPins) ? data.movedPins : {});

function remove(key, rev, deps) {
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
 *   thread?: string, syncPaths?: string[], restartWatcher?: boolean, rerunFailedOnce?: boolean, timeoutMin?: number }} opts
 */
export async function queueMerge(opts, deps = {}) {
  const { bot, pr, repo = null, repoPath, body, thread, syncPaths = [], restartWatcher = false, rerunFailedOnce = false, repin = false } = opts;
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
  if (thread) {
    const { threadId } = await (deps.resolveThread ?? openThreadWorker)(thread, { bot });
    // The watcher settles it as this bot's: only one of the bot's own threads.
    (deps.assertBotMayUseThread ?? assertBotMayUseThread)(bot, threadId, {});
    threads = [threadId];
  } else {
    const checkouts = repoPath || !repo ? await localCheckouts(dir, deps) : null;
    // A T3 thread in a project's own folder is left to T3, which settles it when its PR merges (as merge does).
    threads = (await ownerThreads({ bot, branch: view.headRefName, checkouts, repo: slug, prUrl: view.url }, deps))
      .filter((t) => t.state === "active" && !(t.backend === "t3" && !t.worktreePath))
      .map((t) => t.threadId);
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
    syncPaths: syncPaths.map((p) => path.resolve(expandHome(p))),
    restartWatcher: Boolean(restartWatcher),
    rerunFailedOnce: Boolean(rerunFailedOnce),
    timeoutMin,
    timeoutAt: new Date(nowMs(deps) + timeoutMin * 60_000).toISOString(),
  };
  const result = updateJsonFile(
    file(deps),
    (data) => {
      data.merges = merges(data);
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
      // A re-run used up on another head doesn't count for this one.
      const rerun = cur?.rerun && cur.headSha === spec.headSha ? { rerun: cur.rerun } : {};
      // When this head was pinned: the no-checks grace counts from it, so a new head's CI gets its time to show up.
      const pinnedAt = cur?.headSha === spec.headSha ? (cur.pinnedAt ?? cur.createdAt) : at;
      data.merges[key] = { ...spec, stage: "waiting", createdAt: cur?.createdAt ?? at, pinnedAt, updatedAt: at, rev: nextRev(data), ...rerun };
      return { previous: cur && cur.stage === "waiting" ? structuredClone(cur) : null, repinned };
    },
    { empty },
  );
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
  if (view.headRefOid !== e.headSha) return fail("head-moved", { headNow: view.headRefOid });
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
    if (e.rerunFailedOnce && !e.rerun && runs.length && !timedOut) {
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
  if (view.mergeStateStatus === "BLOCKED") {
    const since = e.blockedSince ? Date.parse(e.blockedSince) : now;
    const error = "GitHub says the merge is blocked (a required review, or a required check not reported yet)";
    if (now - since >= BLOCKED_GRACE_MS) return fail("not-mergeable", { error, mergeStateStatus: "BLOCKED" });
    const step = waitOr({ error, mergeStateStatus: "BLOCKED" }, e.blockedSince ? undefined : { blockedSince: new Date(now).toISOString() });
    return step.wait ? { ...step, blocked: true } : step;
  }
  return { merge: true };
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
      const rec = (deps.getThread ?? getThread)(id);
      if (rec?.keepOpen === true && rec.state !== "settled") {
        keptOpen.push(id);
        continue;
      }
      if (rec?.state !== "settled") await (deps.organizeThread ?? organizeThread)({ bot: e.bot, thread: id, action: "settle", anyThread: true }, deps);
      settled.push(id);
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
    at,
    merge: {
      ...o,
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

/**
 * Move one entry as far as it goes in this pass. Returns what happened: `waiting`, `wake` (a finished entry with its
 * payload; the caller delivers it and then calls `wakeDelivered`/`wakeFailed`) or null (gone or changed meanwhile).
 * `deps`: run, now, pendingFile, organizeThread, getThread, sync, ghCwd, log.
 */
export async function advanceMerge(key, deps = {}) {
  const log = deps.log ?? (() => {});
  let e = readPendingMerges(deps)[key];
  if (!e) return null;
  if (e.stage === "waiting") {
    const step = await checkMerge(e, deps);
    if (step.wait) {
      if (step.patch) {
        if (step.patch.rerun) {
          log("merge-rerun", { key, runs: step.patch.rerun.runs, checks: step.patch.rerun.checks });
          recordRerun(key, e.headSha, step.patch.rerun, deps);
        } else commit(key, e.rev, step.patch, deps);
      }
      return { state: "waiting" };
    }
    if (step.fail) {
      e = commit(key, e.rev, { stage: "done", outcome: step.fail }, deps);
      if (!e) return null;
      log("merge-not-merged", { key, reason: step.fail.reason });
    } else if (step.landed) {
      e = commit(key, e.rev, { stage: "merged" }, deps);
      if (!e) return null;
    } else {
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
      e = commit(key, e.rev, { stage: "done", outcome: { outcome: "unknown", error: errText(err), warnings: ["the watcher stopped while asking gh to merge, and GitHub couldn't be asked whether it landed: check it with pr-status"] } }, deps);
      if (!e) return null;
    }
    // Not merged: gh may have put it in GitHub's merge queue, or never been asked. Asking again could only fail on a
    // queued one, so the bot is told instead (it can queue the merge again).
    const unknown = view && {
      outcome: "unknown",
      warnings: [`the watcher stopped while asking gh to merge; GitHub shows the PR ${String(view.state).toLowerCase()} (in a merge queue, or not merged): check it with pr-status`],
    };
    if (view) {
      e = commit(key, e.rev, view.state === "MERGED" ? { stage: "merged" } : { stage: "done", outcome: unknown }, deps);
      if (!e) return null;
    }
  }
  if (e.stage === "merged") {
    const outcome = await finishMerge(e, deps);
    e = commit(key, e.rev, { stage: "done", outcome }, deps);
    if (!e) return null;
    log("merge-merged", { key, outcome: outcome.outcome, settled: outcome.settled.length });
  }
  if (e.stage === "done") return { state: "wake", entry: e, payload: buildMergeWakePayload(e, iso(deps)) };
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
    return commit(key, e.rev, { stage: "done", outcome: { outcome: "not-merged", reason: "merge-failed", error: errText(err) } }, deps);
  }
  return commit(key, e.rev, { stage: "merged" }, deps);
}

/** The wake went out: the entry is done with. */
export function wakeDelivered(e, deps = {}) {
  return remove(keyOf(e.repo, e.pr), e.rev, deps);
}

/** The wake didn't go out: tried again next pass, until MAX_WAKE_TRIES (or a permanent failure) drops it. Returns whether it was dropped. */
export function wakeFailed(e, { permanent = false } = {}, deps = {}) {
  const tries = (e.wakeTries ?? 0) + 1;
  if (permanent || tries >= MAX_WAKE_TRIES) {
    remove(keyOf(e.repo, e.pr), e.rev, deps);
    return true;
  }
  commit(keyOf(e.repo, e.pr), e.rev, { wakeTries: tries }, deps);
  return false;
}
