import { homedir } from "node:os";
import { gh } from "./git.js";
import { errText, iso, nowMs } from "./merge-entry.js";

/**
 * A queued merge that loses a race to its base (lib/repo/merge-advance.js): GitHub merges the latest base into the
 * PR's branch (`update-branch`), and the merge commit it makes, once it is the PR's head, is pinned in place of the
 * approved head (`updateBranch`, on unless `--no-update-branch`; `baseUpdate` in the entry and the wake).
 */

/** How long a base update (update-branch) may take to show as the PR's new head before the merge gives up on it. */
export const BASE_UPDATE_GRACE_MS = 10 * 60_000;

/**
 * Ask GitHub to merge the latest base into the PR's branch (`update-branch`, guarded by the pinned head). `{ patch }`
 * with `baseUpdate` (`{ at, from }`; with `to` and `upToDate` when there was nothing to merge in, so the merge is only
 * tried again) to wait for the new head, or `{ fail }` on a conflict or an error. Never throws.
 */
export async function updateBase(e, deps) {
  const cwd = deps.ghCwd ?? homedir();
  const at = iso(deps);
  try {
    await gh(["api", "-X", "PUT", `repos/${e.repo}/pulls/${e.pr}/update-branch`, "-f", `expected_head_sha=${e.headSha}`], cwd, deps);
    return { patch: { baseUpdate: { at, from: e.headSha } } };
  } catch (err) {
    const text = errText(err);
    if (/no new commits|already up.to.date/i.test(text)) return { patch: { baseUpdate: { at, from: e.headSha, to: e.headSha, upToDate: true } } };
    const reason = /conflict/i.test(text) ? "conflict" : "merge-failed";
    return { fail: { outcome: "not-merged", reason, error: text, baseUpdate: { at, from: e.headSha, failed: true } } };
  }
}

/**
 * The PR's head moved to `headNow` after the base update this merge asked for: when `headNow` is the merge GitHub made
 * (committed by GitHub, `web-flow`, within BASE_UPDATE_GRACE_MS of the update; two parents: the pinned head and a commit
 * of the base branch), the patch that pins it (its checks get their own run, and their own re-run); null otherwise
 * (someone pushed, even a merge of the base of their own: `head-moved` as before). Never throws.
 */
export async function baseUpdateHead(e, headNow, cwd, deps) {
  if (!e.baseUpdate || e.baseUpdate.from !== e.headSha || e.baseUpdate.to || !headNow || !e.base) return null;
  if (nowMs(deps) - Date.parse(e.baseUpdate.at) > BASE_UPDATE_GRACE_MS) return null;
  let commit;
  try {
    commit = JSON.parse(await gh(["api", `repos/${e.repo}/commits/${headNow}`, "--jq", "{parents: [.parents[].sha], committer: .committer.login}"], cwd, deps));
  } catch {
    return null;
  }
  const parents = commit?.parents;
  if (!Array.isArray(parents) || parents.length !== 2 || !parents.includes(e.headSha) || commit.committer !== "web-flow") return null;
  // The other parent is the base's tip, or behind it (the base moved on since): GitHub's compare says the base is
  // identical to it or ahead of it.
  const other = parents.find((p) => p !== e.headSha);
  let status;
  try {
    status = String(await gh(["api", `repos/${e.repo}/compare/${other}...${e.base}`, "--jq", ".status"], cwd, deps)).trim();
  } catch {
    return null;
  }
  if (status !== "identical" && status !== "ahead") return null;
  return { headSha: headNow, pinnedAt: iso(deps), baseUpdate: { ...e.baseUpdate, to: headNow }, rerun: undefined, blockedSince: undefined };
}
