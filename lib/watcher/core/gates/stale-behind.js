import { wakeId } from "../../../wake/payload.js";
import { runOfKey } from "../runs.js";

/**
 * Older than a wake the bot already has (a notice behind a later wake of its run, a run's end behind a newer run's,
 * woken.js staleBehind): never sent; the newer wake told the bot of that turn. Never recorded over a record about
 * something newer (a held pool or group end, a wake that already covers another key): that one stands, and this wake,
 * planned again while the thread still shows it, is dropped again. Its own record (a pool or group hold of it, a delivery
 * given up on) is replaced (`superseded`), so the hold is let go. The thread's state behind a newer wake of the same run
 * (planned on every pass while the thread shows it) is covered by that wake's record (`cover`: the record stands for it,
 * keeping its payload and re-send clock). An earlier run's end is not the thread's state, so nothing plans it again: the
 * newer record is left as it is.
 */
export const gate = Object.freeze({
  name: "stale-behind",
  check(item, view) {
    const newer = view.staleBehind();
    if (!newer) return null;
    const hit = { event: "skip-stale", once: true, fields: { key: item.key, behind: newer }, outcome: null };
    const rec = view.rec;
    if (item.hidden || item.earlierEnd || !rec || rec.key === item.key) return { ...hit, outcome: "superseded" };
    if (!rec.covers && wakeId(rec.key, rec.status) === newer && runOfKey(rec.key) === runOfKey(item.key)) return { ...hit, cover: rec };
    return hit;
  },
});
