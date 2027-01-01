import path from "node:path";
import { gitCall } from "../commands.js";
import { checkoutAt } from "../checkout.js";

const VALUED = new Set(["-b", "-B", "--reason"]);

/**
 * `git worktree add`'s words as `worktree --worker` takes them. A commit-ish given alone is `--branch` only when it is a
 * branch here or one origin has; a remote branch, a tag or a commit is where the worker's own branch starts.
 */
function flagsFor(args, isRef) {
  let made = null;
  const plain = [];
  for (let i = 1; i < args.length; i++) {
    if (VALUED.has(args[i])) {
      const value = args[++i];
      if (args[i - 1] !== "--reason") made = value;
    } else if (!args[i].startsWith("-")) plain.push(args[i]);
  }
  const [, from] = plain;
  if (made) return ["--branch", made, ...(from ? ["--base", from] : [])];
  if (!from) return [];
  const isBranch = !args.includes("--detach") && !args.includes("-d") && (isRef(`refs/heads/${from}`) || isRef(`refs/remotes/origin/${from}`));
  return [isBranch ? "--branch" : "--base", from];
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
  check({ action, cli, git, checkout: own }) {
    for (const command of action.commands ?? []) {
      const call = gitCall(command);
      if (call?.sub !== "worktree" || call.args[0] !== "add") continue;
      const checkout = checkoutAt(call.dir ?? own?.root);
      if (!checkout) continue;
      const flags = ["--repo-path", checkout.root, ...flagsFor(call.args, (ref) => git(["show-ref", "--verify", ref], checkout.root) !== null)];
      return {
        reason: `a fresh worktree of ${path.basename(checkout.main ?? checkout.root)} starts cold and takes the disk of a full checkout, while an idle one may be free.`,
        instead: `get a checkout with ${cli(["worktree", "--worker", ...flags])} and work in the \`path\` it prints; it reuses a clean, idle one and makes a new one only when none is free`,
      };
    }
    return null;
  },
};
