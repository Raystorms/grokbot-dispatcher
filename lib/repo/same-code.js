/**
 * Whether a checkout still holds the code a check was asked about. A check can wait for its turn for a long time, and
 * the thread it belongs to may go on editing or commit meanwhile: what runs then says nothing about the commit.
 */
import { globRegExp } from "../glob.js";
import { commitOf, git } from "./git.js";

const SHOWN = 5;
const nulSeparated = (text) => text.split("\0").filter(Boolean);

/** What the checkout has that the commit `from` hasn't, committed since or not, as paths from the root (deleted ones too). */
export async function changesFrom(from, root, deps = {}) {
  const [tracked, untracked] = await Promise.all([
    git(["diff", "--name-only", "--no-renames", "-z", from], root, deps),
    git(["ls-files", "--others", "--exclude-standard", "-z"], root, deps),
  ]);
  return { tracked: nulSeparated(tracked), untracked: nulSeparated(untracked) };
}

/**
 * Watches the clean checkout at `root`, which is at `commit`, over one or more checks. Both calls resolve to what is
 * different now, in words, or null; once something was, it stays said.
 * - `atTurn()`: before a check runs. Nothing may have changed but what earlier checks wrote.
 * - `afterRun(rewrites)`: after it. New files are its own output, and so are changes to what `rewrites` (path patterns)
 *   names; any other change to a tracked file may be an edit made while it ran.
 */
export function watchCode({ root, commit }, deps = {}) {
  const written = new Set();
  let moved = null;
  const look = async (isExpected) => {
    if (moved) return moved;
    const at = await commitOf("HEAD", root, deps);
    if (at !== commit) return (moved = `it is at ${at?.slice(0, 12) ?? "no commit"} now`);
    const { tracked, untracked } = await changesFrom("HEAD", root, deps);
    const files = [...tracked.filter((f) => !isExpected(f, true)), ...untracked.filter((f) => !isExpected(f, false))];
    if (files.length) return (moved = `${files.slice(0, SHOWN).join(", ")}${files.length > SHOWN ? ` and ${files.length - SHOWN} more` : ""} changed`);
    for (const f of [...tracked, ...untracked]) written.add(f);
    return null;
  };
  return {
    atTurn: () => look((f) => written.has(f)),
    afterRun: (rewrites = []) => {
      const patterns = rewrites.map(globRegExp);
      return look((f, isTracked) => !isTracked || written.has(f) || patterns.some((re) => re.test(f)));
    },
  };
}
