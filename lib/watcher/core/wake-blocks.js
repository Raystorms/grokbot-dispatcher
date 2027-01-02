import { awaitedWork } from "../../wake/derive.js";
import { isShellThreadSettled } from "../../shell-thread.js";
import { pendingWorkSummary } from "../../wake/payload.js";
import { approvalBlock, buildWakeResult, carriesMessage, endedMidStep, foldedMessage, lastAssistantMessage, pullRequestUrls, questionBlock, wantsResult } from "../../wake/result.js";
import { runTookMessage } from "../../takeover.js";
import { PAUSE_MESSAGE } from "../../usage/pause/policy.js";
import { NUDGE_MESSAGE } from "../../wake/policy.js";
import { threadInstanceId } from "../../wake/usage.js";
import { RESULT_PROJECTION_TTL_MS } from "./constants.js";
import { runOfKey } from "./runs.js";
import { APPROVAL_STATUS, STALLED_STATUS } from "../../wake/statuses.js";
import { isQueued, isRunning } from "../../wake/run-status.js";

/** The thread a question or approval wake's request is on: a delegated helper's (`helper`, lib/wake/helpers.js), else the wake's own. */
const requestThreadOf = (item) => item.payload?.helper?.threadId ?? item.threadId;

/** At most this many approvals listed in one wake (`approvals`); a thread asking for more is cut (`approvalsTruncated`). */
const MAX_LISTED_APPROVALS = 20;

/**
 * A held wake's payload as it goes out later (a cap, pool or group release, a pooled entry): an approval wake without
 * its approval blocks, so they are read again (the approvals pending then, not those when it was held: `approve --all`
 * must never cover one the bot wasn't shown).
 */
export function freshApprovalPayload(payload) {
  if (payload?.status !== APPROVAL_STATUS) return payload;
  const { approval: _a, approvals: _l, approvalsTruncated: _t, ...rest } = payload;
  return rest;
}

/** The ids of the approval requests (not questions) still pending in a thread projection, oldest first. */
function pendingApprovalIds(projection) {
  return (projection?.runtimeRequests ?? [])
    .filter((r) => r && r.status === "pending" && r.kind !== "user_input" && typeof r.id === "string")
    .sort((a, b) => (Date.parse(a.createdAt ?? "") || 0) - (Date.parse(b.createdAt ?? "") || 0))
    .map((r) => r.id);
}

/**
 * Whether the thread has a run going now (`running`: its active run, its latest run's status, or T3's `activityRunStatus`)
 * and a follow-up waiting to start (`queued`), as the watcher sees it when the wake is sent; {} for a thread it doesn't see.
 * Added to a wake right before its POST (never recorded: a re-send reads them fresh), so the bot needn't `read` to know.
 */
export function threadFlags(live) {
  if (!live) return {};
  return { running: isRunning(live), queued: isQueued(live) };
}

/** Wakes that would otherwise have the bot retry or nudge the thread: a run that failed, stopped or stalled. */
export const STOPPABLE_STATUSES = new Set(["failed", "interrupted", "cancelled", STALLED_STATUS]);

/**
 * `{ stoppedOnPurpose: { by, at } }` when the bot itself stopped (`by: "stop"`) or settled (`by: "settle"`) the thread while
 * the wake's run was going (the thread store's `botStoppedAt` / `botSettledAt`, in `mark`), for a failed, interrupted,
 * cancelled or stalled wake: its end is what the bot asked for, not something to retry (lib/wake/hints.js says so in
 * `next`). Only for a wake about the thread's latest run (`runId`, from the wake's key), the one whose start and end the
 * thread shows: a mark at or after that run's start and at or before its end, so a stop or settle made after the run
 * was over doesn't count. The later mark wins. {}
 * otherwise, or when the run's times aren't known.
 * @param {object} payload
 * @param {object | undefined} live
 * @param {{ settledAt?: string, stoppedAt?: string } | undefined} mark
 * @param {string | null | undefined} runId the run the wake is about
 */
export function stoppedOnPurpose(payload, live, mark, runId) {
  if (!mark || !live || !runId || runId !== live.latestRunId || !STOPPABLE_STATUSES.has(payload?.status)) return {};
  const started = Date.parse(live.latestRunStartedAt ?? live.latestRunRequestedAt ?? "");
  if (!Number.isFinite(started)) return {};
  // A failed, stopped or stalled wake is about a run that ended (a stall: one that finished and waits): the mark must
  // fall before that end, or the run wasn't going when the bot stopped or settled the thread.
  const until = Date.parse(live.latestRunCompletedAt ?? "");
  if (!Number.isFinite(until)) return {};
  let best = null;
  for (const [by, at] of [["settle", mark.settledAt], ["stop", mark.stoppedAt]]) {
    const ms = Date.parse(at ?? "");
    if (Number.isFinite(ms) && ms >= started && ms <= until && (!best || ms > best.ms)) best = { by, at, ms };
  }
  return best ? { stoppedOnPurpose: { by: best.by, at: best.at } } : {};
}

/**
 * The thread's state as of the POST, so the bot needn't `read` to know where it stands: `threadStatus` (its latest run's
 * status as the backend shows it, e.g. `completed`, `running`, `queued`, `failed`; `idle` with no run), `settled`, and
 * `pendingWork` (work it handed off and still waits on: a delegated task, a background command, a watch), listed in
 * `pendingTasks` when the wake has no list of its own. {} for a thread the watcher doesn't see.
 * @param {object | undefined} live
 * @param {object[]} [pending] the thread's pending work (the backend's `events.pendingWork`)
 */
export function threadState(live, pending = []) {
  if (!live) return {};
  const work = awaitedWork(pending);
  return {
    threadStatus: typeof live.status === "string" ? live.status : null,
    settled: isShellThreadSettled(live),
    pendingWork: work.length > 0,
    ...(work.length ? { pendingTasks: pendingWorkSummary(work) } : {}),
  };
}

/**
 * The blocks a wake carries, read right before its POST: the account's `usage` left (every wake), the
 * `result` block (completed, stalled, job-running, idle-unsettled or error, with its PR's status), the `approval` block and the `question` block. None of
 * them ever fails a wake: what can't be read is left out or marked `partial`.
 * @param {object} ctx the core's shared context
 */
export function createWakeBlocks(ctx) {
  const { deps, log, liveById, nowMs, state } = ctx;

  /**
   * Every POST carries the usage left (`usage`, lib/wake/usage.js), read when it is sent so a re-send
   * has fresh numbers. Read before a send's last checks (settled, handed back, paused, read), so a
   * state that went stale while it was read is not sent. The reader is bounded and never fails;
   * anything else wrong sends the wake without it.
   */
  const usageFor = (threadId) =>
    typeof deps.usageForWake !== "function"
      ? Promise.resolve(null)
      : Promise.resolve()
          .then(() => deps.usageForWake(threadInstanceId(liveById.get(threadId))))
          .then((usage) => (usage && typeof usage === "object" ? usage : null))
          .catch(() => null);

  /** threadId -> { sig, atMs, promise }: the projection read for a wake's result or approval block */
  const resultProjections = new Map();
  /** The thread's projection for a wake's result or approval block, read at most once per RESULT_PROJECTION_TTL_MS while the thread is unchanged. */
  function resultProjection(fetch, threadId) {
    const live = liveById.get(threadId) ?? {};
    // A new run, a new state or a new request is a different thing to read: only the same state is shared
    // (a completed wake and the stalled one that follows it).
    const sig = [live.latestRunId, live.status, live.activeRunId, live.pendingRuntimeRequest?.id, live.latestRunCompletedAt, live.updatedAt].join("|");
    const hit = resultProjections.get(threadId);
    if (hit && hit.sig === sig && nowMs() - hit.atMs < RESULT_PROJECTION_TTL_MS) return hit.promise;
    const entry = { sig, atMs: nowMs(), promise: null };
    const forget = () => {
      if (resultProjections.get(threadId) === entry) resultProjections.delete(threadId);
    };
    entry.promise = Promise.resolve()
      .then(() => fetch(threadId))
      .then(
        (projection) => {
          if (!projection) forget();
          return projection;
        },
        (e) => {
          forget();
          throw e;
        },
      );
    resultProjections.set(threadId, entry);
    return entry.promise;
  }

  /**
   * The payload with its `result` block, for a completed, stalled or error wake. Never fails: if the
   * projection can't be read the block has only what the shell knows (`partial: true`).
   */
  function withResult(item) {
    const status = item.payload.status;
    if (!wantsResult(status) || item.payload.result) return Promise.resolve(item.payload);
    const sep = item.key.indexOf(":");
    const runId = item.runId ?? (sep >= 0 ? item.key.slice(sep + 1) : null);
    const live = liveById.get(item.threadId) ?? {};
    const fetch = deps.fetchResultProjection ?? deps.fetchProjection;
    const attempt = (fn) =>
      Promise.resolve()
        .then(fn)
        .catch((e) => {
          log("result-lookup-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
          return null;
        });
    return Promise.all([
      typeof fetch === "function" ? attempt(() => resultProjection(fetch, item.threadId)) : null,
      typeof deps.headCommit === "function" ? attempt(() => deps.headCommit({ worktreePath: live.worktreePath, branch: live.branch })) : null,
      // Work reported done, against what has landed on its target meanwhile (a settled thread's is past that).
      status === "completed" && !item.final && live.worktreePath && typeof deps.checkLanding === "function" ? attempt(() => deps.checkLanding({ threadId: item.threadId, worktreePath: live.worktreePath })) : null,
    ])
      // The shell's `lastError` is the latest run's: a wake about an earlier run (looked up behind it, or an earlier folded
      // end's final wake) doesn't take it.
      .then(([projection, commit, landing]) => {
        const current = liveById.get(item.threadId) ?? live;
        const shellThread = runId && current.latestRunId && runId !== current.latestRunId ? { ...current, lastError: null } : current;
        noteFoldedMessages(item, projection);
        if (status === "completed") {
          earlyEnds.delete(item.threadId);
          const priorNudge = state.nudges[item.threadId];
          const early = endedMidStep(projection, runId)
            && !runTookMessage(projection, runId, shellThread, lastAssistantMessage(projection, runId), {
              sent: deps.readSent?.(item.threadId),
              legacyPauseText: PAUSE_MESSAGE,
              legacyNudgeText: priorNudge && priorNudge.runId !== runId ? NUDGE_MESSAGE : undefined,
            });
          earlyEnds.set(item.threadId, { key: item.key, early });
        }
        const result = buildWakeResult({ status, shellThread, projection, runId, commit });
        return landing ? { ...result, landing } : result;
      })
      // The plan only on a wake that awaits it (`awaiting: "plan-ready"`), the one the bot approves or revises.
      .then(({ plan, ...rest }) => (plan && item.payload.awaiting === "plan-ready" ? { ...rest, plan } : rest))
      .then((result) => withPrStatus(item, result))
      .then((result) => ({ ...item.payload, result }))
      .catch((e) => {
        log("result-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return item.payload;
      });
  }

  /** threadId -> { key, early }: whether the `completed` run `key` ended mid-step (endedMidStep), as read with its result */
  const earlyEnds = new Map();
  /** The `completed` end `key` ended mid-step, as its result read (withResult) showed; false when unknown. */
  const endedEarly = (threadId, key) => {
    const e = earlyEnds.get(threadId);
    return Boolean(e && e.key === key && e.early);
  };

  /** threadId -> { key, byRun: Map<runId, { lastMessage } | { lastMessageOmitted }> }: the folded ends' own messages, read with the wake's result */
  const foldedMessages = new Map();
  /**
   * The last message of each run end folded into this wake (ctx.folds.forWake), read from the projection the result is
   * built from, so `foldedEnds` can carry them (withFoldedMessages): the bot then has every turn's result without a
   * `read`. A compaction, a run that never started and a limit or pause notice have none to give.
   */
  function noteFoldedMessages(item, projection) {
    foldedMessages.delete(item.threadId);
    if (!projection || !ctx.folds) return;
    const byRun = new Map();
    const ownRun = runOfKey(item.key);
    // The newest end first.
    for (const e of [...ctx.folds.forWake(item.threadId, item.key)].reverse()) {
      // One run can end twice over (stalled, then completed): its message is read and counted once, for the newest
      // end; and the wake's own run's message is its result's, never carried again.
      if (byRun.has(e.runId) || e.runId === ownRun) continue;
      const msg = foldedMessage(projection, e);
      if (msg) byRun.set(e.runId, msg);
    }
    if (byRun.size) foldedMessages.set(item.threadId, { key: item.key, byRun });
  }

  /**
   * `foldedEnds` entries with their run's last message (`lastMessage`), as read with this wake's result, on the newest
   * entry of each run that can carry one (carriesMessage: a run that ended twice carries it once, never on a pause or
   * limit notice); as they are otherwise.
   */
  function withFoldedMessages(threadId, key, entries) {
    const got = foldedMessages.get(threadId);
    if (!got || got.key !== key) return entries;
    const newest = new Map(entries.map((e, i) => [e?.runId, i]).filter(([, i]) => carriesMessage(entries[i])));
    const has = (e) => Boolean(e.lastMessage || e.lastMessageOmitted);
    return entries.map((e, i) => (got.byRun.has(e.runId) && newest.get(e.runId) === i && !has(e) ? { ...e, ...got.byRun.get(e.runId) } : e));
  }

  /**
   * The result with `pr`, the one-line status of the thread's first PR (`deps.prStatusForWake`, lib/repo/checks.js),
   * when it has one (in the wake, else in its thread store record: `deps.recordedPrUrls`) and it can be read; as it
   * was otherwise.
   */
  function withPrStatus(item, result) {
    return prStatusOf(item, result.prUrls?.[0]).then((pr) => (pr ? { ...result, pr } : result));
  }

  /**
   * The status of the thread's first PR (`url`, else its thread store record's: `deps.recordedPrUrls`), read with gh
   * (`deps.prStatusForWake`); null when it has none or it can't be read. Never fails.
   */
  function prStatusOf(item, url) {
    // A PR an earlier wake found is kept in the thread's record: a later turn that doesn't name it still has it.
    if (!url && typeof deps.recordedPrUrls === "function") {
      try {
        url = deps.recordedPrUrls(item.threadId)?.find((u) => typeof u === "string" && /^https:\/\/github\.com\//.test(u));
      } catch {
        url = undefined;
      }
    }
    if (!url || typeof deps.prStatusForWake !== "function") return Promise.resolve(null);
    return Promise.resolve()
      .then(() => deps.prStatusForWake(url))
      .then((pr) => (pr && typeof pr === "object" ? pr : null))
      .catch((e) => {
        log("pr-status-failed", { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return null;
      });
  }

  /**
   * A wake with no result block (a question, an approval) of a thread that has a PR: its status as `pr` (state, head
   * sha, checks, mergeable), as `result.pr` is on the others, so the bot needn't ask gh. As it was otherwise.
   */
  function withThreadPr(item, payload) {
    if (!payload || payload.pr || payload.result) return Promise.resolve(payload);
    const url = pullRequestUrls(liveById.get(item.threadId), "").find((u) => /^https:\/\/github\.com\//.test(u));
    return prStatusOf(item, url).then((pr) => (pr ? { ...payload, pr } : payload));
  }

  /**
   * A block read from the projection (same bounded lookup as a result block) and added to the payload as `field`.
   * Never fails: without the projection the block is built from what the shell knows (`build(null)`). Read from the
   * thread that holds the request (requestThreadOf).
   */
  function withBlock(item, field, build) {
    if (item.payload[field]) return item.payload;
    const fetch = deps.fetchResultProjection ?? deps.fetchProjection;
    // No projection to read: the block from what is known, without waiting.
    if (typeof fetch !== "function") return { ...item.payload, [field]: build(null) };
    return Promise.resolve()
      .then(() => resultProjection(fetch, requestThreadOf(item)))
      .catch((e) => {
        log(`${field}-lookup-failed`, { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return null;
      })
      .then((projection) => ({ ...item.payload, [field]: build(projection) }))
      .catch((e) => {
        log(`${field}-failed`, { bot: item.bot, threadId: item.threadId, error: e?.message ?? String(e) });
        return item.payload;
      });
  }

  /**
   * An approval wake with what is being approved, a coarse risk hint (lib/wake/risk-hint.js) and who decides it
   * (`needs`: the bot, or the user when the thread's backend takes no answers, `deps.answersRequests === false`).
   * Without the projection the block has the request kind and a hint from it alone (`partial: true`).
   */
  function withApproval(item) {
    const requestId = item.key.slice(item.key.indexOf(":") + 1);
    // A delegated helper's request (lib/wake/helpers.js) is read from the helper's thread, and `approvals` lists its others.
    const live = liveById.get(requestThreadOf(item)) ?? {};
    const kind = live.pendingRuntimeRequest?.id === requestId ? live.pendingRuntimeRequest.kind : null;
    const answerable = deps.answersRequests !== false;
    let projectionRead = null;
    const out = withBlock(item, "approval", (projection) => {
      projectionRead = projection;
      return approvalBlock({ projection, requestId, kind, answerable });
    });
    const addOthers = (payload) => withOtherApprovals(payload, projectionRead, requestId, answerable);
    return out instanceof Promise ? out.then(addOthers) : addOthers(out);
  }

  /**
   * The payload with `approvals` when the thread has other approvals pending besides `requestId` (several asked for
   * close together, e.g. parallel commands): every pending approval, this one first, each `{ requestId, …approval block }`,
   * so the bot answers them all in one turn (`approve --all`, or `--request <id>` each). Left as it is otherwise.
   */
  function withOtherApprovals(payload, projection, requestId, answerable) {
    if (!projection || !payload?.approval) return payload;
    const pending = pendingApprovalIds(projection);
    const others = pending.filter((id) => id !== requestId);
    if (!others.length) return payload;
    // This wake's own approval is listed only while the projection read shows it pending: the shell can lag behind an
    // answer the projection already has, and `approvals` lists only what `approve --all` would answer.
    const own = pending.includes(requestId) ? [{ requestId, ...payload.approval }] : [];
    const room = MAX_LISTED_APPROVALS - own.length;
    const approvals = [...own, ...others.slice(0, room).map((id) => ({ requestId: id, ...approvalBlock({ projection, requestId: id, answerable }) }))];
    return { ...payload, approvals, ...(others.length > room ? { approvalsTruncated: true } : {}) };
  }

  /** A question wake with the questions asked, so the bot can `answer` without a `read` (`partial` when unreadable). */
  function withQuestion(item) {
    const requestId = item.key.slice(item.key.indexOf(":") + 1);
    return withBlock(item, "question", (projection) => questionBlock({ projection, requestId }));
  }

  /** Drop cached projections of threads that are gone or settled, and expired ones (see pruneThreadCaches). */
  function prune(gone) {
    for (const [id, entry] of [...resultProjections]) {
      if (gone(id) || isShellThreadSettled(liveById.get(id)) || nowMs() - entry.atMs >= RESULT_PROJECTION_TTL_MS) resultProjections.delete(id);
    }
    for (const id of [...foldedMessages.keys()]) if (gone(id)) foldedMessages.delete(id);
    for (const id of [...earlyEnds.keys()]) if (gone(id)) earlyEnds.delete(id);
  }

  /**
   * The payload with the thread's state as of now: its `running` and `queued` flags (threadFlags), `threadStatus`,
   * `settled`, `pendingWork` and, when the wake lists none, `pendingTasks` (threadState), and `stoppedOnPurpose` when the
   * bot stopped or settled the thread while the run `key` names was going (stoppedOnPurpose).
   */
  function withFlags(threadId, payload, key) {
    if (!threadId || !liveById.has(threadId)) return payload;
    const live = liveById.get(threadId);
    const { pendingTasks, pendingWork, ...state } = threadState(live, ctx.pendingOf(live));
    const stopped = stoppedOnPurpose(payload, live, ctx.botMarks?.get(threadId), runOfKey(key));
    // A final wake about an earlier run's end carries nothing of the latest run's (finals.js): no pending work of it.
    if (payload.earlierEnd) return { ...payload, ...threadFlags(live), ...state, ...stopped };
    // A wake's own list (even an empty one: an unwoken or worktree stall's) stands; `pendingWork` is the thread as of now.
    return { ...payload, ...threadFlags(live), ...state, pendingWork, ...(pendingTasks && !Object.hasOwn(payload, "pendingTasks") ? { pendingTasks } : {}), ...stopped };
  }

  return { usageFor, withResult, withApproval, withQuestion, withThreadPr, withFlags, withFoldedMessages, endedEarly, prune };
}
