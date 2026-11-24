import { isShellThreadSettled } from "../../../shell-thread.js";

/**
 * A final wake is for a settled thread (see planFinalWakes). A settle is not the thread moving on: an end the bot has not
 * heard of goes out as the thread's final wake instead (finals.js watchSettles), planned once this is done (`noteSettle`).
 * Not a settled member held for its wake group (groups.js keepsSettled): its release is the group's wake.
 */
export const gate = Object.freeze({
  name: "settled",
  check(item, view) {
    const current = view.current;
    if (!current || !isShellThreadSettled(current) || item.final || (item.groupRelease && view.keepsSettled())) return null;
    return { event: "skip-settled", once: true, outcome: null, noteSettle: true };
  },
});
