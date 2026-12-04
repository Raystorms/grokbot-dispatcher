import { homedir } from "node:os";
import { organizeThread } from "../sessions/thread-actions.js";
import { getThread } from "../state/thread-store.js";
import { actionsJob, baseHistory, checkVerdict, failedLogExcerpt, readChecks } from "./checks.js";
import { gh, repoArgs, viewPullRequest } from "./git.js";
import { BASE_UPDATE_GRACE_MS, baseUpdateHead, updateBase } from "./merge-base-update.js";
import { buildMergeWakePayload, CLI_MERGING_STALE_MS, DELIVERING_STALE_MS, errText, FINISHING_STALE_MS, iso, leaseFresh, nowMs, pidLive } from "./merge-entry.js";
import { commit, readPendingMerges, recordBaseUpdate, recordRerun, remove, wasDelivered } from "./merge-store.js";
import { runSyncs } from "./sync.js";

/**
 * The watcher's steps on a queued `merge-when-green` (lib/repo/merge-queue.js; lib/watcher/merge-watch.js calls
 * advanceMerge about once a minute). Once the PR's required GitHub checks pass it runs
 * `gh pr merge --match-head-commit <pinned sha>`, settles the PR's thread, runs the syncs and leaves the entry `done`
 * with the one `merge-result` wake it owes. It merges nothing when a required check fails (after one re-run of the
 * failed jobs with `rerunFailedOnce`), the head moved, the PR conflicts, is closed or a draft, or the timeout passes:
 * the wake says why. Two retries it makes by itself, once each and logged, instead of waking the bot: required checks
 * that were only cancelled (none failed) are re-run (`rerunCancelled`, on unless `--no-rerun-cancelled`), and a merge
 * that loses a race to its base (GitHub says the branch is behind, or `gh pr merge` fails with the PR still open at the
 * pinned head) has the latest base merged into its branch by GitHub (`update-branch`, refused on a conflict) and, once
 * that merge commit is the head (a child of the pinned one), is pinned to it and merged when its checks pass
 * (`updateBranch`, on unless `--no-update-branch`; `baseUpdate` in the wake). A conflict, a failure or a second cancel
 * wakes the bot as before. Each change to the entry is a locked one in lib/repo/merge-store.js.
 */

/** A PR with no checks at all after this long (from the queue) is taken as green: the repository has no CI. */
export const NO_CHECKS_GRACE_MS = 5 * 60_000;
/** After a re-run, a failed check that completed before it is the old attempt, for at most this long. */
export const RERUN_GRACE_MS = 10 * 60_000;
/** Checks green but GitHub says BLOCKED (a required review, or a required check not reported yet): waited on this long. */
export const BLOCKED_GRACE_MS = 15 * 60_000;
/** Failed checks a wake lists in full. */
const FAILED_MAX = 5;
/** What gh says when a merge lost a race to its base (not a head that moved, nor any other refusal). */
const BASE_RACE_RE = /base branch (was|has been) modified|not up.to.date with the base|out.of.date with the base|branch is behind/i;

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
    const rerunNow = (flags, fields) => rerunOrFail({ runs, failing, flags, fields, at: new Date(now).toISOString() }, e, cwd, deps);
    // Only cancelled (none failed): run again once, whole runs (a cancel may have stopped jobs before they started).
    const cancelledOnly = failing.every((c) => c.conclusion === "cancel");
    if (cancelledOnly && e.rerunCancelled !== false && !e.rerun && runs.length && !timedOut) return rerunNow([], { reason: "cancelled" });
    // After the automatic re-run of cancelled checks, --rerun-failed-once still has its own for a real failure.
    const failedRerunLeft = !e.rerun || (e.rerun.reason === "cancelled" && !cancelledOnly);
    if (e.rerunFailedOnce && failedRerunLeft && runs.length && !timedOut) return rerunNow(["--failed"], {});
    return fail("checks-failed", { failedChecks: await failedDetail(failing, e, cwd, deps), ...(e.rerun ? { rerun: e.rerun } : {}) });
  }
  if (pending.length) return waitOr({ pendingChecks: pending.map((c) => c.name) });
  return green();
}

/** Re-run the failing checks' `runs` (`gh run rerun`, with `flags`): wait for them, or, when not one started, fail. */
async function rerunOrFail({ runs, failing, flags, fields, at }, e, cwd, deps) {
  const errors = [];
  for (const id of runs) {
    try {
      await gh(["run", "rerun", id, ...repoArgs(e.repo), ...flags], cwd, deps);
    } catch (err) {
      errors.push(errText(err));
    }
  }
  const rerun = { at, runs, checks: failing.map((c) => c.name), ...fields, ...(errors.length ? { errors } : {}) };
  // Not one re-run started: nothing to wait for.
  if (errors.length < runs.length) return { wait: true, patch: { rerun } };
  return { fail: { outcome: "not-merged", reason: "checks-failed", failedChecks: await failedDetail(failing, e, cwd, deps), rerun } };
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
  const deletedScheduledTasks = [];
  // One the bot keeps open (`keep-open`) is left unsettled: the watcher would only unsettle it again.
  const keptOpen = [];
  for (const id of merged ? (e.threads ?? []) : []) {
    try {
      const out =
        (deps.getThread ?? getThread)(id)?.state !== "settled"
          ? await (deps.organizeThread ?? organizeThread)({ bot: e.bot, thread: id, action: "settle", anyThread: true, auto: true }, deps)
          : null;
      (out?.keptOpen ? keptOpen : settled).push(id);
      deletedScheduledTasks.push(...(out?.deletedScheduledTasks ?? []));
      for (const warning of out?.warnings ?? []) warnings.push(`Thread ${id}: ${errText(warning)}`);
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
    ...(deletedScheduledTasks.length ? { deletedScheduledTasks } : {}),
    ...(keptOpen.length ? { keptOpen } : {}),
    ...(e.syncPaths?.length && merged ? { synced } : {}),
    ...(e.restartWatcher && merged ? { restartWatcher: true } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** A stage's step either ends the pass (`{ out }`, what advanceMerge returns) or goes on with the entry as it now is. */
const end = (out) => ({ out });
const waiting = () => end({ state: "waiting" });
/** Go on with `e`, or end the pass with null when a commit found the entry changed meanwhile. */
const next = (e) => (e ? { e } : end(null));
const wake = (e, at) => end({ state: "wake", entry: e, payload: buildMergeWakePayload(e, at) });
/** The outcome of a PR GitHub merged at a head other than the one this merge waited on. */
const landedElsewhere = (view) => ({ outcome: "not-merged", reason: "already-merged", ...(view.mergedAt ? { mergedAt: view.mergedAt } : {}), ...(view.mergeCommit?.oid ? { mergeCommit: view.mergeCommit.oid } : {}) });

/** Already delivered to the bot (by `merge`, or before a restart): the entry is dropped and no second wake goes out. */
function suppressed(e, { key, deps, log }) {
  if (!wasDelivered(key, e.bot, deps)) return false;
  remove(key, e.rev, deps);
  log("merge-wake-suppressed", { key, bot: e.bot, reason: "already-delivered" });
  return true;
}

/** `cli-merging`: a live `merge` command has it; one that died mid-merge leaves it to what GitHub says. */
async function fromCliMerging(e, ctx) {
  const { key, deps } = ctx;
  if (pidLive(e.cliPid, deps) && leaseFresh(e.cliAt, CLI_MERGING_STALE_MS, deps)) return waiting();
  // A `merge` CLI process died mid-merge: check GitHub directly. If the PR is still OPEN (CLI died before `gh`
  // merged it), restore `waiting` so the approved merge-when-green entry isn't consumed; if MERGED, verify which
  // head landed (the queued head, or the CLI's gated `cliHeadSha`) instead of blindly assuming `e.headSha`.
  let view = null;
  const clearCli = { cliPid: undefined, cliAt: undefined, cliHeadSha: undefined };
  try {
    view = await viewPullRequest(e.pr, deps.ghCwd ?? homedir(), deps, { repo: e.repo });
  } catch (err) {
    if (nowMs(deps) <= Date.parse(e.timeoutAt)) return waiting();
    const warnings = ["a `merge` command stopped mid-merge, and GitHub couldn't be asked whether it landed: check it with pr-status"];
    return next(commit(key, e.rev, { stage: "done", doneAt: iso(deps), ...clearCli, outcome: { outcome: "unknown", error: errText(err), warnings } }, deps));
  }
  if (!view) return { e };
  // Still OPEN (or CLOSED): restore `waiting` so the normal waiting path checks CI/head or reports `closed`.
  if (view.state !== "MERGED") return next(commit(key, e.rev, { stage: "waiting", ...clearCli }, deps));
  if (suppressed(e, ctx)) return end(null);
  const landed = view.headRefOid ?? null;
  if (landed && landed !== e.headSha && landed !== e.cliHeadSha) return next(commit(key, e.rev, { stage: "done", outcome: landedElsewhere(view), doneAt: iso(deps), ...clearCli }, deps));
  return next(commit(key, e.rev, { stage: "merged", ...(landed && landed === e.cliHeadSha ? { headSha: landed } : {}), ...clearCli }, deps));
}

/** `waiting`: look at the PR and its checks; wait, re-run, update the base, give up, or claim the merge and run it. */
async function fromWaiting(e, ctx) {
  const { key, deps, log } = ctx;
  if (suppressed(e, ctx)) return end(null);
  const step = await checkMerge(e, deps);
  if (step.updateBase) return baseUpdateStep(e, ctx);
  if (step.wait) {
    if (step.patch?.rerun) {
      log("merge-rerun", { key, runs: step.patch.rerun.runs, checks: step.patch.rerun.checks, ...(step.patch.rerun.reason ? { reason: step.patch.rerun.reason } : {}) });
      recordRerun(key, e.headSha, step.patch.rerun, deps);
    } else if (step.patch) {
      if (step.repinned) log("merge-repinned", { key, from: e.headSha, to: step.patch.headSha });
      commit(key, e.rev, step.patch, deps);
    }
    return waiting();
  }
  if (step.fail) {
    if (step.fail.reason === "already-merged" && suppressed(e, ctx)) return end(null);
    const done = commit(key, e.rev, { stage: "done", outcome: step.fail, doneAt: iso(deps) }, deps);
    if (done) log("merge-not-merged", { key, reason: step.fail.reason });
    return next(done);
  }
  if (step.landed) return suppressed(e, ctx) ? end(null) : next(commit(key, e.rev, { stage: "merged" }, deps));
  if (!ctx.maySend()) return waiting();
  // Claimed before gh is asked: from here on the CLI can't change or cancel it.
  const claimed = commit(key, e.rev, { stage: "merging" }, deps);
  return next(claimed && (await mergeNow(key, claimed, deps)));
}

/** Behind its base: GitHub merges the base in, and the merge waits for that head (or the bot is told why not). */
async function baseUpdateStep(e, { key, deps, log, maySend }) {
  if (!maySend()) return waiting();
  const up = await updateBase(e, deps);
  if (up.patch) {
    log("merge-base-update", { key, from: e.headSha, ...(up.patch.baseUpdate.upToDate ? { upToDate: true } : {}) });
    if (!commit(key, e.rev, up.patch, deps)) recordBaseUpdate(key, e.headSha, up.patch.baseUpdate, deps);
    return waiting();
  }
  const done = commit(key, e.rev, { stage: "done", outcome: up.fail, doneAt: iso(deps) }, deps);
  if (!done) return end(null);
  log("merge-not-merged", { key, reason: up.fail.reason });
  return wake(done, done.doneAt);
}

/** `merging`: a pass that stopped between the claim and gh's answer. GitHub says whether it landed. */
async function fromMerging(e, ctx) {
  const { key, deps } = ctx;
  let view = null;
  try {
    view = await viewPullRequest(e.pr, deps.ghCwd ?? homedir(), deps, { repo: e.repo });
  } catch (err) {
    // GitHub can't be asked: tried again each pass until the merge's timeout, then the bot is told.
    if (nowMs(deps) <= Date.parse(e.timeoutAt)) return waiting();
    const warnings = ["the watcher stopped while asking gh to merge, and GitHub couldn't be asked whether it landed: check it with pr-status"];
    return next(commit(key, e.rev, { stage: "done", doneAt: iso(deps), outcome: { outcome: "unknown", error: errText(err), warnings } }, deps));
  }
  if (!view) return { e };
  if (view.state === "MERGED" && suppressed(e, ctx)) return end(null);
  if (view.state === "MERGED" && view.headRefOid && view.headRefOid !== e.headSha) return next(commit(key, e.rev, { stage: "done", outcome: landedElsewhere(view), doneAt: iso(deps) }, deps));
  if (view.state === "MERGED") return next(commit(key, e.rev, { stage: "merged" }, deps));
  // Not merged: gh may have put it in GitHub's merge queue, or never been asked. Asking again could only fail on a
  // queued one, so the bot is told instead (it can queue the merge again).
  const warnings = [`the watcher stopped while asking gh to merge; GitHub shows the PR ${String(view.state).toLowerCase()} (in a merge queue, or not merged): check it with pr-status`];
  return next(commit(key, e.rev, { stage: "done", outcome: { outcome: "unknown", warnings }, doneAt: iso(deps) }, deps));
}

/** `finishing`: another live watcher is settling and syncing; a dead one's claim is taken back to `merged`. */
function fromFinishing(e, { key, deps, maySend }) {
  if (pidLive(e.finishingPid, deps) && leaseFresh(e.finishingAt, FINISHING_STALE_MS, deps)) return waiting();
  if (!maySend()) return waiting();
  return next(commit(key, e.rev, { stage: "merged", finishingPid: undefined, finishingOwner: undefined, finishingAt: undefined }, deps));
}

/** `merged`: claimed (`finishing`) so an overlapping watcher doesn't run them too, then settle and sync. */
async function fromMerged(e, { key, deps, log, maySend }) {
  if (!maySend()) return waiting();
  const claimed = commit(key, e.rev, { stage: "finishing", finishingPid: deps.pid ?? process.pid, finishingOwner: deps.ownerId ?? null, finishingAt: iso(deps) }, deps);
  if (!claimed) return end(null);
  const outcome = await finishMerge(claimed, deps);
  const done = commit(key, claimed.rev, { stage: "done", outcome, doneAt: iso(deps), finishingPid: undefined, finishingOwner: undefined, finishingAt: undefined }, deps);
  if (done) log("merge-merged", { key, outcome: outcome.outcome, settled: outcome.settled.length });
  return next(done);
}

/** `delivering`: a live delivery is waited on; a dead one is retried only where the connector dedupes, else dropped. */
function fromDelivering(e, { key, deps, log }) {
  // Active delivery (another live watcher, or our own core delivering a folded wake): wait for it to finish.
  if (e.deliveringVia === "folded-wake" && deps.ownerId && e.deliveringOwner === deps.ownerId) return waiting();
  if (pidLive(e.deliveringPid, deps) && leaseFresh(e.deliveringAt, DELIVERING_STALE_MS, deps)) return waiting();
  const seen = { key, bot: e.bot, pr: e.pr, repo: e.repo, outcome: e.outcome?.outcome ?? null, deliveringPid: e.deliveringPid ?? null };
  // A standalone delivery on a deduping connector (OpenBot) can safely retry using the persisted `doneAt` / delivery ID.
  if (e.deliveringVia === "merge-result" && e.deliveringDedupes && e.doneAt) {
    log("merge-wake-recovered", seen);
    const unclaim = { deliveringPid: undefined, deliveringOwner: undefined, deliveringAt: undefined, deliveringVia: undefined, deliveringThread: undefined, deliveringDedupes: undefined };
    return next(commit(key, e.rev, { stage: "done", standaloneOnly: true, ...unclaim }, deps));
  }
  // The delivering watcher died mid-POST on a non-deduping connector or folded wake: don't send a duplicate.
  log("merge-wake-interrupted", seen);
  remove(key, e.rev, deps, { recordAs: "interrupted" });
  return end(null);
}

/** `done`: the wake it owes, unless the bot already had a succeeded merge's. */
function fromDone(e, ctx) {
  if (e.outcome?.outcome === "merged" && suppressed(e, ctx)) return end(null);
  return wake(e, e.doneAt ?? iso(ctx.deps));
}

/** Each stage's step, in the order a pass takes them (one step may leave the entry at a later stage's). */
const STAGE_STEPS = [
  ["cli-merging", fromCliMerging],
  ["waiting", fromWaiting],
  ["merging", fromMerging],
  ["finishing", fromFinishing],
  ["merged", fromMerged],
  ["delivering", fromDelivering],
  ["done", fromDone],
];

/**
 * Move one entry as far as it goes in this pass. Returns what happened: `waiting`, `wake` (a finished entry with its
 * payload; the caller claims delivery, delivers it and then calls `wakeDelivered`/`wakeFailed`) or null (gone,
 * already delivered, or changed meanwhile).
 * `deps`: run, now, pendingFile, organizeThread, getThread, sync, ghCwd, log, canSend, pid, ownerId, isPidAlive.
 */
export async function advanceMerge(key, deps = {}) {
  const ctx = { key, deps, log: deps.log ?? (() => {}), maySend: () => (typeof deps.canSend === "function" ? deps.canSend() : true) };
  let e = readPendingMerges(deps)[key];
  if (!e) return null;
  for (const [stage, step] of STAGE_STEPS) {
    if (e.stage !== stage) continue;
    const r = await step(e, ctx);
    if ("out" in r) return r.out;
    e = r.e;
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
