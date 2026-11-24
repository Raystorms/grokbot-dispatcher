/** Snoozed since it was planned (the latest snapshot shows it): held the same way (`paused`), so unsnoozing won't replay it. */
export const gate = Object.freeze({
  name: "snoozed",
  check: (_item, view) => (view.snoozed() ? { event: "skip-snoozed", once: true, outcome: "paused" } : null),
});
