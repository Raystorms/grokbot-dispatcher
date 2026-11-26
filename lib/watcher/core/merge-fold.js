/**
 * Merges folded into a wake: a `completed` or final wake carries the succeeded merges merge-watch holds for its thread
 * (lib/watcher/merge-watch.js, through the lane's `ctx.mergeWake` bridge; none in a dry run, which never merges)
 * instead of each going out as a merge-result wake of its own. Claimed right before the wake is sent, and settled by
 * what the send did: delivered, or failed (for good, or to be tried again, or with an unknown outcome).
 * @param {object} ctx the core's shared context
 * @param {(threadId: string) => string[]} prUrlsOf the PR URLs recorded for a thread
 */
export function createMergeFold(ctx, prUrlsOf) {
  /** A wake that can carry merges: a completed wake, or a final one. */
  const foldable = (item) => Boolean(item.final || item.payload.status === "completed");

  /**
   * The wake `out` with the merges it carries (`merge`: its own thread's; `merges`: every one claimed, in a wake group's
   * own wake), and what was claimed (`claimed`, for `settle`). Recorded without them: a re-send never repeats a merge.
   */
  function claim(item, out) {
    const { mergeWake } = ctx;
    if (!foldable(item) || !mergeWake) return { wire: out, claimed: [] };
    const own = mergeWake.claimForThread(item.threadId, item.bot, out, prUrlsOf(item.threadId)) ?? null;
    let wire = own ? { ...out, merge: own.merge } : out;
    const claimed = own ? [own] : [];
    // A wake group that folds its merges (groupMerges): every member's finished merge rides in the group's own wake
    // (`group.complete`, whose hint names them), never in a member's question or other wake about itself.
    const groupDone = out.group?.complete === true;
    const group = groupDone && ctx.wakePolicyFor(item.bot)?.groupMerges === true && typeof mergeWake.claimAllForThread === "function" ? ctx.groups.groupOf(item.threadId) : null;
    if (group) {
      for (const id of group.others) claimed.push(...mergeWake.claimAllForThread(id, item.bot, prUrlsOf(id)));
      if (claimed.length) wire = { ...wire, merges: claimed.map((c) => c.merge) };
    }
    return { wire, claimed };
  }

  /**
   * What became of the merges `claimed` for a wake, by its send's response `res` (null: it never went out). One whose
   * response was lost is uncertain: never retried without its `merge` block, which would send it twice or not at all.
   */
  function settle(claimed, res) {
    for (const c of claimed) {
      if (res?.ok) ctx.mergeWake.delivered(c);
      else if (res === null) ctx.mergeWake.failed(c, { permanent: false, uncertain: false });
      else if (res.uncertain) ctx.mergeWake.failed(c, { permanent: Boolean(res.permanent), uncertain: true });
      else if (res.permanent) ctx.mergeWake.failed(c, { permanent: true });
      else ctx.mergeWake.failed(c, { permanent: false, uncertain: false });
    }
  }

  return { foldable, claim, settle };
}
