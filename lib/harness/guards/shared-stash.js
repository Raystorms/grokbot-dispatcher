import { gitCall } from "../commands.js";
import { checkoutAt, hasLinkedWorktrees } from "../checkout.js";

/** Every worktree of a repository shares one stash, so a plain push and pop can hand a thread another one's changes. */
export const guard = {
  id: "shared-stash",
  about: "a plain git stash, stash pop or stash clear in a repository with several worktrees",
  allow: "self",
  check({ action, checkout: own }) {
    for (const command of action.commands ?? []) {
      const call = gitCall(command);
      if (call?.sub !== "stash") continue;
      const [verb = "push", ...rest] = call.args[0]?.startsWith("-") ? ["push", ...call.args] : call.args;
      const named = rest.some((a) => /^(?:-m|--message|-[a-zA-Z]*m|--message=.*)$/.test(a)) || (verb === "save" && rest.some((a) => !a.startsWith("-")));
      const blind = ((verb === "push" || verb === "save") && !named) || verb === "pop" || verb === "clear" || (verb === "drop" && !rest.length);
      const checkout = blind ? checkoutAt(call.dir ?? own?.root) : null;
      if (!checkout || !hasLinkedWorktrees(checkout)) continue;
      return {
        reason: `every worktree of this repository shares one stash, so \`git stash ${verb}\` can take or drop another thread's changes.`,
        instead: "undo generated churn with `git checkout -- <paths>`, or set work aside in a WIP commit on your branch",
      };
    }
    return null;
  },
};
