import { kind as approvalPending } from "../../../wake/kinds/approval-pending.js";
import { kind as questionPending } from "../../../wake/kinds/question-pending.js";
import { CAP_HELD } from "../cap.js";
import { GROUP_HELD, POOL_HELD } from "../groups.js";

/** A question or approval answered (or gone) before its wake could go out: recorded, not sent. */
const REQUEST_GONE = "request-gone";
/** Records of a wake held to go out later, which a dropped request never replaces. */
const HELD_OUTCOMES = new Set([GROUP_HELD, POOL_HELD, CAP_HELD]);
/** The kinds about a runtime request, keyed `<status>:<request id>`. */
const REQUEST_STATUSES = new Set([questionPending.status, approvalPending.status]);

/**
 * A wake about a runtime request (a question, an approval: REQUEST_STATUSES) that the thread no longer shows waiting
 * (its own, or a delegated helper's it takes up: lib/wake/helpers.js):
 * answered, its run ended, or another request shown in its place (whose own wake lists every approval still pending,
 * wake-blocks.js withApproval). Recorded as if it went (`request-gone`), so it stands for what
 * such a wake would have (a pause's end it is recorded over); only when the thread shows no request at all (with another
 * one shown, this one may still be pending behind it, and is planned again, unrecorded, when the thread shows it), and
 * never over a held wake still to go out (a pool, group or cap hold), which stands.
 */
export const gate = Object.freeze({
  name: "request-gone",
  check(item, view) {
    const current = view.current;
    if (!current || !REQUEST_STATUSES.has(item.payload?.status)) return null;
    // Its own request, or (a wake about a delegated helper's) the helper's: lib/wake/helpers.js.
    const shown = view.shownRequestId();
    if (shown === item.key.slice(item.key.indexOf(":") + 1)) return null;
    const recorded = !shown && !HELD_OUTCOMES.has(view.rec?.outcome);
    return { event: "skip-request-gone", once: true, outcome: recorded ? REQUEST_GONE : null };
  },
});
