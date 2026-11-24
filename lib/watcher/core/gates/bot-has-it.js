/**
 * The bot started this run with `--wait`: it gets the result there, so it isn't woken for it. Mid wait: left unrecorded
 * and looked at again once the wait could be over (`hold.botWait`), logging nothing. Its wait already returned this
 * state: recorded `seen-by-bot`.
 */
export const gate = Object.freeze({
  name: "bot-has-it",
  check(_item, view) {
    const has = view.botHas();
    if (has === "waiting") return { event: null, outcome: null, hold: { botWait: true } };
    if (has === "seen") return { event: "skip-seen-by-bot", outcome: "seen-by-bot" };
    return null;
  },
});
