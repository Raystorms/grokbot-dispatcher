import { gate as overdueMovedOn } from "./overdue-moved-on.js";
import { gate as staleThread } from "./stale-thread.js";
import { gate as settledFinal } from "./settled-final.js";
import { gate as settled } from "./settled.js";
import { gate as requestGone } from "./request-gone.js";
import { gate as duplicate } from "./duplicate.js";
import { gate as staleBehind } from "./stale-behind.js";
import { gate as pendingWork } from "./pending-work.js";
import { gate as queued } from "./queued.js";
import { gate as movedOn } from "./moved-on.js";
import { gate as pausePending } from "./pause-pending.js";
import { gate as jobsEnded } from "./jobs-ended.js";
import { gate as takenOver } from "./taken-over.js";
import { gate as snoozed } from "./snoozed.js";
import { gate as checking } from "./checking.js";
import { gate as botHasIt } from "./bot-has-it.js";
import { gate as jobsHeld } from "./jobs-held.js";
import { gate as earlierRunJobs } from "./earlier-run-jobs.js";
import { gate as absorbed } from "./absorbed.js";

/**
 * The delivery gates: the checks a wake passes right before it is sent (lib/watcher/core/delivery.js `deliver`), one
 * file each here (`<name>.js`, exported as `gate`), and a row in GATES. A gate is `{ name, check(item, view), atSend? }`:
 * `check` decides, from the wake (`item`) and what the view (view.js) reads, whether the wake stops here; it logs,
 * records, holds and sends nothing itself (`deliver` applies what it returns). Two of the view's reads are not plain
 * reads: `heldForJobs` and `earlierRunJobs` (holds-jobs.js) start a process scan for the thread's jobs when none ran yet,
 * whose end later holds the wake or lets it go, as `deliver` always did at that point of its checks; so a walk is not a
 * what-if, and a gate asks them only once every gate before it let the wake on. `atSend`: asked only on the walk right
 * before the POST, after usage and the result were read (a handback or a record made meanwhile), not on the walks
 * before.
 *
 * `check` returns null to let the wake on to the next gate, or what becomes of it:
 * - `event` (string | null): the line logged, with the wake's `bot`, `threadId` and `status` and the gate's `fields`
 *   (which may set `status` itself); null logs nothing. `once`: logged once until what the thread's wake does changes
 *   (it is sent, recorded, or skipped otherwise: delivery.js logSkip), else every time.
 * - `outcome` (string | null): the outcome the wake is recorded with, null to leave it unrecorded (planned again on a
 *   later pass while the thread shows it). `reason` goes on the record with it, then `record`'s fields (the payload,
 *   when the stop was, a duplicate's sent time); `uncovered`: recorded without the wake's `covers`.
 * - `cover` (record): instead of recording the wake, the thread's record (this one) is recorded again covering its key.
 * - `hold`: looked at again later. `{ until }`: at that time (ms); `{ botWait: true }`: once the bot's `--wait` could be
 *   over.
 * - `noteSettle`: the thread settled: put on the final-wake watch (finals.js noteSettle).
 * - `fold`: the wake's run end is listed in the thread's next wake instead (folds.js). `clearFolds`: the ends folded into
 *   this wake are done with.
 *
 * The order of GATES is the order they are asked in, and the first that stops the wake wins, so it is load-bearing: a
 * gate may assume every one before it let the wake on (the settle gate never sees a stale thread, the duplicate gate
 * never a question no longer waiting). test/structure.test.js pins it; test/delivery-gates-golden.test.js holds the
 * skip each one logs and records, and their precedence, through `deliver`.
 *
 * A new gate is a file here plus its row, at its place in the order; what it reads goes on the view (view.js), as a read
 * made only when asked, so a gate that isn't reached reads nothing (two of them start a process scan when asked).
 */
export const GATES = Object.freeze([
  overdueMovedOn,
  staleThread,
  settledFinal,
  settled,
  requestGone,
  duplicate,
  staleBehind,
  pendingWork,
  queued,
  movedOn,
  pausePending,
  jobsEnded,
  takenOver,
  snoozed,
  checking,
  botHasIt,
  jobsHeld,
  earlierRunJobs,
  absorbed,
]);

/**
 * Walk GATES for `item`: the first that stops it, as what its `check` returned plus its `gate` name, or null when every
 * one lets it on. `atSend`: the walk right before the POST, which also asks the `atSend` gates. `gates`: the gates
 * walked (a test's own list; GATES otherwise). Pure.
 */
export function firstGate(item, view, { atSend = false, gates = GATES } = {}) {
  for (const g of gates) {
    if (g.atSend && !atSend) continue;
    const hit = g.check(item, view);
    if (hit) return { gate: g.name, ...hit };
  }
  return null;
}
