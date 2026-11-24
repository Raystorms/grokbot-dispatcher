/**
 * An overdue notice (notices.js) goes out only while the thread still shows the state it was folded for: resumed
 * meanwhile (while usage or the result was read), its next wake lists the notice instead. Left unrecorded.
 */
export const gate = Object.freeze({
  name: "overdue-moved-on",
  check: (item, view) => (item.overdue && !view.stillCurrent() ? { event: "skip-moved-on", once: true, fields: { overdue: true }, outcome: null } : null),
});
