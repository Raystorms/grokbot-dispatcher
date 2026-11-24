/**
 * A new user message is still being classified (takeover on): decide nothing yet (left unrecorded, so it is planned
 * again once the check ends, then sent or held).
 */
export const gate = Object.freeze({
  name: "checking",
  check: (_item, view) => (view.takeoverOn && view.checking() ? { event: "skip-checking", once: true, outcome: null } : null),
});
