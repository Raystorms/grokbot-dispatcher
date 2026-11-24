import { wokeFor } from "../finals.js";
import { CAP_HELD } from "../cap.js";
import { GROUP_HELD, POOL_HELD } from "../groups.js";
import { recordCovers } from "../planning.js";

const SKIP = Object.freeze({ event: "skip-absorbed", outcome: null });

/**
 * Asked only right before the POST (`atSend`), after usage and the result were read: handed back, or this run's state
 * recorded (e.g. by a handback) meanwhile. A worktree stall keeps only the handback check (a completed covers a stall,
 * so the record isn't asked; a stall queued before a user stepped in must not post after the handback). An unwoken stall
 * is about a turn whose record (if any) did not wake the bot: gone once it is no longer due. A final wake: once the bot
 * heard of its end otherwise, or never will (planFinalWakes's own rule); a wake held for the thread's pool, group,
 * pending work or jobs is no telling. Any other: once a record that woke the bot covers it, unless it is the wake's own
 * (an overdue notice goes out over its own `folded` record, notices.js, and a release over its own hold, groups.js and
 * cap.js); anything recorded since stands.
 */
export const gate = Object.freeze({
  name: "absorbed",
  atSend: true,
  check(item, view) {
    if (item.worktreeStall) return view.handedBack() ? SKIP : null;
    const rec = view.rec;
    const ownFold =
      (item.overdue && rec?.outcome === "folded" && rec.key === item.key) ||
      (item.groupRelease && rec?.outcome === GROUP_HELD && rec.key === item.key) ||
      (item.poolRelease && rec?.outcome === POOL_HELD && rec.key === item.key) ||
      (item.capRelease && rec?.outcome === CAP_HELD && rec.key === item.key);
    const gone = item.unwoken ? view.unwokenStallKey() !== item.key : item.final ? view.heard() : wokeFor(rec) && recordCovers(rec, item.key) && !ownFold;
    return !view.handedBack() && !gone ? null : SKIP;
  },
});
