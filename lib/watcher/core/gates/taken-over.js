/** The user stepped in meanwhile (takeover on): recorded as seen (`paused`), so handback won't replay it. */
export const gate = Object.freeze({
  name: "taken-over",
  check: (_item, view) => (view.takeoverOn && view.takenOver() ? { event: "skip-paused", once: true, outcome: "paused" } : null),
});
