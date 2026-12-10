import { gh } from "./git.js";
import { configuredMergeMethod, DEFAULT_MERGE_METHOD, MERGE_METHODS, readSettings } from "../state/settings.js";
import { codedError } from "../coded-error.js";

/**
 * The merge method `merge` and `merge-when-green` use (lib/repo/merge.js, lib/repo/merge-queue.js), and whether the
 * GitHub repository allows it.
 */

/**
 * The method a merge uses and where it came from: `given` (`--method`), else settings.json's `mergeMethod`, else
 * DEFAULT_MERGE_METHOD (a merge commit). A `given` method that isn't one of MERGE_METHODS throws.
 * @returns {{ method: string, source: "flag" | "config" | "default" }}
 */
export function resolveMergeMethod(given, settings = readSettings()) {
  if (given !== undefined && given !== null) {
    if (!MERGE_METHODS.includes(given)) throw new Error(`--method is one of ${MERGE_METHODS.join(", ")}`);
    return { method: given, source: "flag" };
  }
  const configured = configuredMergeMethod(settings);
  return configured ? { method: configured, source: "config" } : { method: DEFAULT_MERGE_METHOD, source: "default" };
}

/** gh's name for each method's switch in the repository's settings (`gh repo view --json`). */
const ALLOWED_FIELDS = { merge: "mergeCommitAllowed", squash: "squashMergeAllowed", rebase: "rebaseMergeAllowed" };

/**
 * The merge methods the GitHub repository allows (`gh repo view [<repo>] --json …`: `repo` as owner/name, else the one
 * `dir` is in), in MERGE_METHODS order; null when gh can't say (then `gh pr merge` itself refuses a method the
 * repository turned off).
 */
export async function allowedMergeMethods(dir, deps = {}, repo = null) {
  let data;
  try {
    data = JSON.parse(await gh(["repo", "view", ...(repo ? [repo] : []), "--json", Object.values(ALLOWED_FIELDS).join(",")], dir, deps));
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || !Object.values(ALLOWED_FIELDS).every((k) => typeof data[k] === "boolean")) return null;
  return MERGE_METHODS.filter((m) => data[ALLOWED_FIELDS[m]]);
}

/**
 * Refuses (`merge-method-not-allowed`, naming the methods it allows) a method the repository turned off; another is
 * never used instead. `allowed` null (gh couldn't say) goes on: returns the warning, else no warnings.
 * @returns {string[]}
 */
export function methodAllowed({ method, source, allowed }) {
  if (allowed === null) return ["gh could not read which merge methods the repository allows: gh pr merge decides"];
  if (allowed.includes(method)) return [];
  const from = source === "flag" ? "--method" : source === "config" ? "settings.json's mergeMethod" : "the default";
  throw codedError(
    allowed.length
      ? `Not merged: the repository doesn't allow ${method} merges (${from}); it allows ${allowed.join(", ")}. Pass --method ${allowed[0]}, or set the merge method on the setup page's Config tab.`
      : "Not merged: the repository allows no merge method (merge commits, squash and rebase are all off in its settings).",
    "merge-method-not-allowed",
    { details: { method, methodSource: source, allowedMethods: allowed } },
  );
}
