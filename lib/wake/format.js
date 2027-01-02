/**
 * The wake format: what the watcher hands a lead-side connector (lib/notifiers/) for each wake.
 *
 * A wake is `{ version, payload }`. The version belongs to the envelope only; it is never put in the
 * payload, so the body a connector sends (Grok Bot: the payload as JSON) is the same as before
 * versioning. A connector lists the versions it reads (`wakeVersions`); a wake in any other version is
 * a non-retryable failure, never a guess.
 *
 * Version 1 payload (built by lib/wake/payload.js buildNotifyPayload, the takeover and pause wakes in
 * lib/watcher/core/ and lib/watcher/core/pause/controller.js, then completed just before delivery):
 *   bot, threadId, title, projectId   who and what (title clipped; projectId may be null)
 *   status, reason, at                the exact state, its coarser routing reason, when it was reached
 *   update                            explicit progress report: { file, updated, imagePaths, jobDone, text, truncated }
 *   result                            completed / stalled / error / limit / job-running / pause wakes (lib/wake/result.js);
 *                                     a completed turn proposing a plan adds `plan` { text, truncated }
 *   running, queued                   every thread wake, as of its POST: a run is going in the thread now, a follow-up
 *                                     waits to start (lib/watcher/core/wake-blocks.js threadFlags; pooled entries too)
 *   threadStatus, settled, pendingWork  every thread wake, as of its POST: the latest run's status, settled, work still
 *                                     out (with `pendingTasks` when the wake lists none) (wake-blocks.js threadState)
 *   stoppedOnPurpose                  failed / interrupted / cancelled / stalled, as of its POST: { by: "stop" | "settle", at }
 *                                     when the bot stopped or settled the thread after the run started (wake-blocks.js);
 *                                     the core now drops such a wake instead of sending it (lib/watcher/core/stale.js)
 *   usage                             usage left per provider instance, on every delivery (lib/wake/usage.js)
 *   approval                          approval-pending: kind, detail, truncated?, risk, riskReasons (lib/wake/risk-hint.js),
 *                                     answerable, needs ("bot" | "user"), decisions? (bot), answerIn? (user)
 *                                     (lib/wake/result.js approvalBlock)
 *   approvals, approvalsTruncated?    approval-pending with several approvals pending in the thread: every one, this
 *                                     wake's first, as [{ requestId, …approval block }] (at most 20; wake-blocks.js)
 *   helper                            question-pending / approval-pending about a delegated helper's request:
 *                                     { threadId, title, runtimeMode?, narrower?, parentRuntimeMode?, warning? }
 *                                     (lib/wake/helpers.js helperBlock)
 *   capped                            a wake that stands for others the thread's wake cap held: { folded, maxWakes,
 *                                     windowSec } (lib/watcher/core/cap.js)
 *   question                          question-pending: questions [{ id?, header?, question, options? [{ label,
 *                                     description? }], multiSelect? }],
 *                                     truncated?, partial? (lib/wake/result.js questionBlock)
 *   awaiting                          completed / idle-unsettled: "plan-ready" | "asked-you"
 *   idleSec, idleSince, pendingTasks, unwoken   stalled
 *   jobs, jobsMore, capWake, jobHoldMin, devServersRunning   background jobs (lib/worktree/jobs/index.js; a job's
 *                                     devServer, and devServersRunning, for dev servers still running)
 *   resetAt, autoResume, resumeAt     limit
 *   resetAt, resumeAt, pauseAt, pauseWindow, percentLeft, lowWindows, compacted   paused-low-usage (pauseWindow:
 *                                     "5-hour" | "weekly", the window whose threshold, pauseAt, tripped; lowWindows: every
 *                                     window under its threshold [{ window, id, label?, percentLeft, pauseAt, resetsAt }])
 *   resumeMissed                      limit / paused-low-usage folded into a later wake, sent after all: the resume
 *                                     it waited for hadn't happened 15 minutes after resumeAt (lib/watcher/core/notices.js)
 *   final                             the final wake after a restart
 *   earlyEnd, nudged                  completed: the turn ended mid-step with no final message (lib/wake/result.js
 *                                     endedMidStep); `nudged` { at, runId } when it was nudged once already and ended early
 *                                     again (lib/watcher/core/delivery.js)
 *   pr                                question-pending / approval-pending of a thread with a PR: its status, as
 *                                     result.pr gives it on the other wakes (lib/repo/checks.js wakePrStatus)
 *                                     (result.landing: the work against what landed, lib/repo/landing-check.js)
 *   resend                            1…6 on a re-send of an unread wake
 *   foldedEnds                        run ends that woke nobody on their own since the thread's last wake:
 *                                     [{ status, runId, at, unstarted?, compaction?, resetAt?, resumeAt?, autoResume?,
 *                                     compacted?, nudged?, lastMessage? | lastMessageOmitted? }] (lib/watcher/core/folds.js,
 *                                     notices.js; lastMessage: lib/wake/result.js foldedMessage, never kept in the record)
 *   unstarted                         a cancelled / interrupted run that never started
 *   group                             a wake about a thread in a wake group: name, complete, members [{ threadId, title,
 *                                     state ("carried" | "told" | "working"), merging? (a merge of it not finished yet),
 *                                     and when carried: status, runId, at, heldSince, result?, foldedEnds? }]
 *                                     (lib/watcher/core/groups.js)
 *   merges                            a wake group's finished merges, folded into its wake (completed, final or
 *                                     merge-result): [merge block…] (lib/watcher/merge-watch.js)
 *   groupTimeout                      a held group member's completed, sent by itself at the group hold cap
 *   pooled                            other threads' wakes held for the bot's wake pool and carried in this one: each the
 *                                     held wake whole (threadId, title, status, reason, at, its question / approval /
 *                                     limit / job fields, …) with runId, heldSince, result?, foldedEnds? and its own
 *                                     readNeeded, readReason?, next (lib/watcher/core/groups.js, lib/wake/hints.js)
 *   auth                              auth-failing: problem ("renew-failed" | "refused"), error, expiresAt, fix
 *                                     (lib/watcher/auth-keeper.js; threadId, title and projectId are null)
 *   merge                             merge-result, or folded onto a thread's completed / final wake when its PR merged
 *                                     (never folded when the merge failed): outcome ("merged" | "queued" | "unknown" |
 *                                     "not-merged"), reason? (not-merged: "checks-failed" | "head-moved" | "conflict" |
 *                                     "not-mergeable" | "closed" | "already-merged" | "timeout" | "merge-failed"), repo,
 *                                     pr, url, branch, base, method, headSha, headNow?, threads, mergeCommit?, mergedAt?,
 *                                     settled?, keptOpen?, synced?, failedChecks? [{ name, workflow?, state, conclusion,
 *                                     link?, logExcerpt?, onBase? }], pendingChecks?, rerun? (reason? "cancelled"),
 *                                     baseUpdate? { at, from, to?, upToDate?, failed? }, error?, warnings?,
 *                                     deletedScheduledTasks?, restartWatcher? (lib/repo/merge-advance.js, made a wake in lib/repo/merge-entry.js; title and projectId are null on a
 *                                     standalone merge-result)
 *   heldLaunch                        held-launch: outcome ("started" | "failed"), holdId, heldAt, startedAt?, failedAt?,
 *                                     instance?, model?, effort?, fast?, ultracode?, pickReason?, error? (lib/watcher/held-launch-watch.js;
 *                                     non-pooling informational wake when a held launch starts or fails to start)
 *   overlaps                          overlap: [{ repo, between: [{ path, branch, threadId?, title?, worker?, bot? }] (two),
 *                                     files: [{ file, lines: [first, last] | null }] }], the lines as in the commit they
 *                                     share; null: an LFS or binary file, or one both added (lib/watcher/overlap-watch.js;
 *                                     threadId, title and projectId are null)
 *   readNeeded, readReason?, next     every wake, added here by toWake (lib/wake/hints.js): whether the bot must
 *                                     `read` the thread, why, and a short hint of what to do
 *   readNote                          every wake, its first field (after threads and next with `pooled`): the same in a
 *                                     plain sentence, "Complete: … No read is needed." or which messages were left out
 *                                     and the one `read` command that gets them
 *   lastMessage (result, foldedEnds)  { text, truncated: false, chars, at } (lib/wake/message.js): always whole, never
 *                                     cut; one too big to send whole is left out, with lastMessageOmitted in its place
 *   lastMessageOmitted                { chars?, at }: a message left out (a connector's size limit, or a session hook's
 *                                     file), readReason "message-omitted" (or the carrying entry's own)
 *   threads                           a wake with `pooled` only, its first field (added by toWake): every thread it
 *                                     covers, its own first, as { threadId, title, status, next }
 * Fields are only ever added to a version; renaming or removing one, or changing its meaning, is a new
 * version (and every connector says whether it reads it).
 */
import { withHints } from "./hints.js";
import { leaveOutMessagesToFit, WAKE_MAX_BYTES } from "./message.js";

export const WAKE_FORMAT_VERSION = 1;

/**
 * Wrap a built payload as a wake in the current format, with its hints (`readNeeded`, `next`). One over
 * WAKE_MAX_BYTES leaves out whole messages until it fits (leaveOutMessagesToFit, never a cut one); one JSON can't
 * hold goes as it is (the connector says so).
 */
export function toWake(payload, version = WAKE_FORMAT_VERSION) {
  const hinted = withHints(payload);
  const fits = (p) => Buffer.byteLength(JSON.stringify(withHints(p))) <= WAKE_MAX_BYTES;
  try {
    if (Buffer.byteLength(JSON.stringify(hinted)) <= WAKE_MAX_BYTES) return { version, payload: hinted };
    const fitted = leaveOutMessagesToFit(payload, fits);
    return { version, payload: fitted ? withHints(fitted) : hinted };
  } catch {
    return { version, payload: hinted };
  }
}
