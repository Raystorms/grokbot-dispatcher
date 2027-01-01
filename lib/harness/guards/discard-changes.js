import { gitCall, pathIn } from "../commands.js";
import { checkoutAt } from "../checkout.js";
import { pathsEqual } from "../../fs-paths.js";

/** A path that stands for the whole tree. */
const isWholeTree = (p) => /^(?:\.\/?|\*|:\/\.?|:\(top\)\.?)$/.test(p);
/** `args` has the short flag `letter` (alone or in a run: `-fdx`) or the long one. */
const has = (args, letter, long) => args.some((a) => a === long || new RegExp(`^-[a-zA-Z]*${letter}[a-zA-Z]*$`).test(a));

/**
 * What a git command would throw away: `{ dir, untracked, onlyUntracked, ignored, worktree }` (whether untracked files go
 * too, or only they, and ignored ones; `worktree`: the one `git worktree remove` names), or null when it throws nothing
 * away. Named paths are left alone: putting back a few files is how churn is meant to be undone.
 */
function discards({ sub, args, dir }) {
  const plain = args.filter((a) => !a.startsWith("-"));
  if (sub === "reset" && args.includes("--hard")) return { dir };
  if (sub === "clean" && has(args, "f", "--force") && !has(args, "n", "--dry-run")) {
    // `-e <pattern>` keeps files; any other word is a path to clean.
    const paths = plain.filter((a) => !/^(?:-[a-zA-Z]*e|--exclude)$/.test(args[args.indexOf(a) - 1] ?? "") && !isWholeTree(a));
    return paths.length ? null : { dir, onlyUntracked: true, ignored: has(args, "[xX]", "-x") };
  }
  if (sub === "checkout" && (plain.some(isWholeTree) || has(args, "f", "--force"))) return { dir };
  if (sub === "restore" && plain.some(isWholeTree) && (!has(args, "S", "--staged") || has(args, "W", "--worktree"))) return { dir };
  if (sub === "switch" && (has(args, "f", "--force") || args.includes("--discard-changes"))) return { dir };
  if (sub === "worktree" && plain[0] === "remove" && has(args, "f", "--force") && plain[1]) return { dir, worktree: plain[1], untracked: true };
  return null;
}

/** The folder of the worktree `word` names as git takes it: its path, or the end of it (`git worktree remove app-wt-1`). */
function worktreeAt(word, { dir, platform }, { git, checkout }) {
  const at = pathIn(dir, word, platform);
  if (at && pathsEqual(checkoutAt(at)?.root ?? "", at)) return at;
  const slashes = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const listed = (git(["worktree", "list", "--porcelain"], dir ?? checkout?.root) ?? "").split(/\r?\n/).filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
  return listed.find((p) => `/${slashes(p)}`.endsWith(`/${slashes(word)}`)) ?? at;
}

/** Never lose work nobody committed: another thread's, or the owner's. A tree with nothing to lose is let through. */
export const guard = {
  id: "discard-changes",
  about: "throwing away uncommitted work in a whole checkout (reset --hard, clean -f, checkout ., worktree remove --force)",
  allow: "self",
  check({ action, git, checkout }) {
    for (const command of action.commands ?? []) {
      const call = gitCall(command);
      const what = call && discards(call);
      if (!what) continue;
      what.dir ??= checkout?.root ?? null;
      if (what.worktree) what.dir = worktreeAt(what.worktree, { dir: call.dir, platform: command.platform }, { git, checkout });
      if (what.ignored) {
        return {
          reason: `\`git clean\` with -x or -X deletes the ignored files in ${what.dir ?? "the checkout"}: local settings, and caches that take long to build again.`,
          instead: "delete the few files you mean by path",
        };
      }
      const status = git(["status", "--porcelain", `--untracked-files=${what.untracked || what.onlyUntracked ? "normal" : "no"}`], what.dir);
      const changed = (status ?? "").split("\n").filter((line) => line && (!what.onlyUntracked || line.startsWith("??"))).map((line) => line.slice(3));
      if (!changed.length) continue;
      return {
        reason: `${what.dir} has ${changed.length} uncommitted ${changed.length === 1 ? "change" : "changes"} this would throw away (${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ", …" : ""}). They may be someone else's.`,
        instead: "put back only the files you changed (`git checkout -- <paths>`), or commit what is there first",
      };
    }
    return null;
  },
};
