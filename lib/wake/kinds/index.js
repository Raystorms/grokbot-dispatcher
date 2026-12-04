import { kind as approvalPending } from "./approval-pending.js";
import { kind as authFailing } from "./auth-failing.js";
import { kind as cancelled } from "./cancelled.js";
import { kind as completed } from "./completed.js";
import { kind as failed } from "./failed.js";
import { kind as heldLaunch } from "./held-launch.js";
import { kind as idleUnsettled } from "./idle-unsettled.js";
import { kind as interrupted } from "./interrupted.js";
import { kind as jobRunning } from "./job-running.js";
import { kind as limit } from "./limit.js";
import { kind as mergeResult } from "./merge-result.js";
import { kind as pausedLowUsage } from "./paused-low-usage.js";
import { kind as questionPending } from "./question-pending.js";
import { kind as rolledBack } from "./rolled-back.js";
import { kind as stalled } from "./stalled.js";
import { kind as update } from "./update.js";

/**
 * The wake kinds: one descriptor per wake status, each in its own file here (`<status>.js`, exported as `kind`), and a
 * row in KINDS. What reads a status's routing reason (lib/wake/statuses.js wakeReason), its `next` hint
 * (lib/wake/hints.js nextHint), whether the per-thread wake cap counts it (lib/watcher/core/cap.js) and whether the
 * default `input-only` resend mode re-sends it (lib/watcher/core/resends.js) reads it here. Pure: no I/O, no imports
 * outside this folder.
 *
 * A descriptor is `{ status, reason, hint(payload), supersedesCompleted, completedStillSent, resend, capExempt }`:
 * - `status` (string): the payload's `status`.
 * - `reason` (string): its coarser routing `reason` (`error` covers a failed end).
 * - `hint(payload)` (string): the `next` hint, `<state>: <what to do>`, once the hints every wake shares (a wake
 *   group's, a stop on purpose) haven't answered (lib/wake/hints.js nextHint). Read off the payload alone.
 * - `supersedesCompleted` (boolean): the wake stands for the same run's `completed` (sent in its place).
 * - `completedStillSent` (boolean): a `completed` for the same run can still go out after it. False for a run's own
 *   end, which is that run's one wake.
 * - `resend` (one of RESEND_KINDS): how it is re-sent while the bot hasn't `read` it since (lib/watcher/core/resends.js,
 *   within the bot's `resend` mode, lib/wake/policy.js). `input`: someone is blocked on the bot (a question, an
 *   approval), re-sent under the default `input-only` and under `all`; `unread`: re-sent only under `all`; `never`:
 *   sent outside the core's planner, so never recorded where the core re-sends from (a failed delivery is retried by
 *   its sender if it has a retry policy). The core reads only `input`: under `all` it re-sends whatever it has recorded, so a `never` kind must
 *   not be recorded there.
 * - `capExempt` (boolean): the per-thread wake cap neither holds nor counts it.
 * - `selfContained` (optional boolean): the wake always has enough to act without reading the thread.
 * - `readNote(payload)` (optional string-returning function): replaces the default note when no read is needed.
 *
 * `supersedesCompleted` and `completedStillSent` are the kind's contract with the planner, not switches it reads: which
 * wake stands for a run's `completed` is decided in lib/watcher/core/planning.js (isCoveredBy, isCoveredByIdleReminder,
 * a record's `covers`), so a kind that supersedes `completed` adds its case there. A status that sends two different
 * wakes (`stalled`: the pending-work and the worktree stall) describes its main one, and its JSDoc says how the other
 * differs.
 *
 * A new kind is a file here plus a row below; the code that builds and sends it (its emitter); a detect step in
 * lib/wake/derive.js when it is a state of a thread's run; its read rule in lib/wake/hints.js readReason when a wake
 * of it needs no `read` without a whole result block (one about no thread, as `auth-failing`); its case in the planner
 * when it supersedes `completed`; and a row in the wake table in docs/reference.md and a line in the wake skill.
 * test/structure.test.js checks every descriptor's fields and its row in the wake table.
 */
export const KINDS = Object.freeze([
  completed,
  stalled,
  failed,
  interrupted,
  cancelled,
  rolledBack,
  questionPending,
  approvalPending,
  idleUnsettled,
  jobRunning,
  limit,
  pausedLowUsage,
  authFailing,
  mergeResult,
  heldLaunch,
  update,
]);

/** A descriptor's `resend` values (see KINDS). */
export const RESEND_KINDS = Object.freeze(["input", "unread", "never"]);

/**
 * Statuses no wake is sent with any more, which the wake cap still exempts so they stay out if one ever comes back.
 * `user-stepped-in`: the user typing in a bot's thread (lib/takeover.js) now pauses it silently, its wakes held
 * (recorded, not sent) until `handback`.
 */
export const RETIRED_STATUSES = Object.freeze(["user-stepped-in"]);

const BY_STATUS = new Map(KINDS.map((k) => [k.status, k]));

/** The descriptor of `status`, or null for a status that has none. */
export const kindOf = (status) => BY_STATUS.get(status) ?? null;
