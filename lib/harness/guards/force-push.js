import { gitCall } from "../commands.js";

const forces = (a) => a === "--force" || a === "--mirror" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || /^\+\S/.test(a);

/** A plain force push overwrites whatever is on the remote, also what someone pushed a minute ago. */
export const guard = {
  id: "force-push",
  about: "git push --force, a + refspec or --mirror (--force-with-lease passes)",
  allow: "self",
  check({ action }) {
    const found = (action.commands ?? []).map(gitCall).find((call) => call?.sub === "push" && call.args.some(forces));
    if (!found) return null;
    return {
      reason: "a force push overwrites the remote branch, including commits someone else pushed since you last fetched.",
      instead: "merge the base branch into yours and push normally; for a rewrite of your own branch, `git push --force-with-lease`",
    };
  },
};
