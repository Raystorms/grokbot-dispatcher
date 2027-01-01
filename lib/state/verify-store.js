import { verifyResultsPath } from "../paths.js";
import { readJsonSafe, updateJsonFile } from "../json-store.js";

/**
 * The checks that passed, by exactly what they ran on (`verify-results.json`): a repository, a check's own words and
 * the content of the commit (its git tree), so the same check on the same code isn't run twice, by `verify` or by the
 * gate. Only passes on a clean checkout are kept: a failure is always run again. A damaged file starts anew: it costs a
 * run of each check.
 */

const RESULTS_MAX = 500;

/** The pass recorded under `key` (`{ commit, atMs, ms, counts? }`), or null. */
export function recordedPass(key, deps = {}) {
  const all = readJsonSafe(deps.verifyFile ?? verifyResultsPath(), () => ({}));
  return all && Object.hasOwn(all, key) ? all[key] : null;
}

/** Keep a pass; the oldest go first. */
export function recordPass(key, pass, deps = {}) {
  updateJsonFile(deps.verifyFile ?? verifyResultsPath(), (data) => {
    data[key] = pass;
    for (const old of Object.keys(data).sort((a, b) => data[b].atMs - data[a].atMs).slice(RESULTS_MAX)) delete data[old];
  }, { ...deps, corrupt: () => ({}) });
}
