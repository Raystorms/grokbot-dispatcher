import { listWorkerCheckouts, workerCheckoutFor } from "../../state/worker-checkouts.js";
import { checkoutAt, sameRepository } from "../checkout.js";
import { gitCall } from "../commands.js";
import { pathsEqual } from "../../fs-paths.js";

/** git subcommands that change a checkout or its branch. */
const CHANGES = new Set(["add", "am", "apply", "checkout", "cherry-pick", "clean", "commit", "merge", "mv", "pull", "rebase", "reset", "restore", "revert", "rm", "stash", "switch"]);

/** The folders an action changes: of the files it writes, and of the git commands that change a checkout. */
function changedDirs(action) {
  const git = (action.commands ?? []).map(gitCall).filter((call) => call && CHANGES.has(call.sub));
  return [...(action.kind === "read" ? [] : (action.files ?? [])), ...git.map((call) => call.dir)].filter(Boolean);
}

/** A subagent whose checkout went to someone else after it stopped (lib/harness/worker-brief.js continueSubagent). */
function lostCheckout(action, { path: lost, branch }, cli) {
  if (!changedDirs(action).map(checkoutAt).some((c) => c && pathsEqual(c.root, lost))) return null;
  return {
    reason: `${lost} was given to someone else after this subagent stopped; its branch ${branch} is kept.`,
    instead: `get a checkout for the branch with ${cli(["worktree", "--worker", "--repo-path", lost, "--branch", branch])} and work in the \`path\` it prints`,
  };
}

/**
 * A delegated task that asked for its own checkout starts in its parent's folder (T3 has no way to start one in a
 * checkout that exists), so until it is in its own, and after, what it changes must not land in the parent's.
 */
export const guard = {
  id: "worker-checkout",
  about: "a worker changing its parent's checkout instead of the one it was given",
  allow: "self",
  check({ action, session, sessionId, checkout, cli }) {
    const lost = session.lost && lostCheckout(action, session.lost, cli);
    if (lost) return lost;
    if (!session.ticket || !checkout) return null;
    const own = workerCheckoutFor(session.ticket);
    // Its own, or one a subagent of it was given.
    const given = [...(own ? [own] : []), ...listWorkerCheckouts().filter((c) => c.sessionId && c.sessionId === sessionId)];
    const astray = changedDirs(action).map(checkoutAt).find((c) => c && sameRepository(c, checkout) && !given.some((g) => pathsEqual(c.root, g.path)));
    if (!astray) return null;
    return own
      ? { reason: `${astray.root} is another thread's checkout; this task's own is ${own.path} (branch ${own.branch}).`, instead: `make the change under ${own.path}` }
      : { reason: `${astray.root} is the parent thread's checkout, and this task has none of its own yet.`, instead: "run the `worktree --worker` command at the top of this task first, then work in the `path` it prints" };
  },
};
