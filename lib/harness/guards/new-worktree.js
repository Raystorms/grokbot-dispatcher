import path from "node:path";
import { gitCall } from "../commands.js";
import { checkoutAt } from "../checkout.js";

const VALUED = new Set(["-b", "-B", "--reason"]);

/** `git worktree add`'s words as `{ branch, base }`: the branch it makes (or checks out) and what it starts from. */
function asked(args) {
  let made = null;
  const plain = [];
  for (let i = 1; i < args.length; i++) {
    if (VALUED.has(args[i])) {
      const value = args[++i];
      if (args[i - 1] !== "--reason") made = value;
    } else if (!args[i].startsWith("-")) plain.push(args[i]);
  }
  const [, commit] = plain;
  return made ? { branch: made, base: commit } : args.includes("--detach") || args.includes("-d") ? { base: commit } : { branch: commit };
}

/**
 * A new worktree of a large repository costs minutes and gigabytes while a warm one sits idle, so a thread that needs a
 * second checkout asks `worktree --worker` (lib/worktree/worker.js) for one: it reuses a free one and makes one only when
 * there is none.
 */
export const guard = {
  id: "new-worktree",
  about: "git worktree add, in place of the reuse `worktree --worker` does",
  allow: "self",
  check({ action, cli }) {
    for (const command of action.commands ?? []) {
      const call = gitCall(command);
      if (call?.sub !== "worktree" || call.args[0] !== "add") continue;
      const checkout = checkoutAt(call.dir);
      if (!checkout) continue;
      const { branch, base } = asked(call.args);
      const flags = ["--repo-path", checkout.root, ...(branch ? ["--branch", branch] : []), ...(base ? ["--base", base] : [])];
      return {
        reason: `a fresh worktree of ${path.basename(checkout.main ?? checkout.root)} starts cold and takes the disk of a full checkout, while an idle one may be free.`,
        instead: `get a checkout with ${cli(["worktree", "--worker", ...flags])} and work in the \`path\` it prints; it reuses a clean, idle one and makes a new one only when none is free`,
      };
    }
    return null;
  },
};
