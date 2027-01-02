/** What a thread and its bot are told of a landing check (lib/repo/landing-check.js). Pure: the watcher's core and the harness hook use it. */

const NAMED = 8;

/** `src/a.js (lines 4-9), art/b.psd and 3 more`. */
export function conflictFiles({ conflicts }) {
  const named = conflicts.slice(0, NAMED).map(({ file, lines }) => (lines ? `${file} (${lines[0] === lines[1] ? `line ${lines[0]}` : `lines ${lines[0]}-${lines[1]}`})` : file));
  return `${named.join(", ")}${conflicts.length > NAMED ? ` and ${conflicts.length - NAMED} more` : ""}`;
}

/** The one message that has whoever did the work resolve its conflict. */
export const resolveMessage = (landing) =>
  [
    `Your finished work conflicts with what has landed on ${landing.target} meanwhile: ${conflictFiles(landing)}.`,
    `Resolve it now, while you know this work: merge ${landing.target} into your branch (no rebase, no force-push), keep what both sides meant, run the checks for these files again, and commit (and push, if you had pushed).`,
    "Then report again, and say how you resolved it. If it needs a decision that isn't yours, leave it and say so.",
  ].join("\n");
