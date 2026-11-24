/**
 * A failed run that stopped on the account's usage limit (t3: lib/backend/t3/limits.js): sent as `limit`, keyed as
 * `failed`. It is that run's end (no `completed` to supersede); the resumed run's `completed` is sent as usual.
 * Re-sent while unread only under the `all` resend mode. Under the `act` wake policy one T3 resumes by itself
 * (`autoResume`, a `resumeAt` ahead) is not sent: it is folded into the resumed run's wake (`foldedEnds`), and sent
 * after all, with `resumeMissed: true`, if the thread hasn't resumed 15 minutes after `resumeAt`
 * (lib/watcher/core/notices.js).
 */
export const kind = Object.freeze({
  status: "limit",
  reason: "limit",
  hint(p) {
    if (p.resumeMissed) return "limit: auto-resume missed, resume the thread";
    if (p.autoResume && p.resumeAt) return `limit: wait until ${p.resumeAt}`;
    return p.resetAt ? `limit: resume after ${p.resetAt}` : "limit: decide when to resume";
  },
  supersedesCompleted: false,
  completedStillSent: false,
  resend: "unread",
  capExempt: false,
});
