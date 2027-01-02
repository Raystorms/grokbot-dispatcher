import { stage as adopt } from "./adopt.js";
import { stage as flags } from "./flags.js";
import { stage as key } from "./key.js";
import { stage as record } from "./record.js";
import { stage as review } from "./review.js";
import { stage as savedWork } from "./saved-work.js";
import { stage as thread } from "./thread.js";
import { stage as usageFloor } from "./usage-floor.js";
import { stage as worktree } from "./worktree.js";

/**
 * The launch stages, in the order lib/cli/launch/pipeline.js runs them (test/structure.test.js pins it), for launch,
 * its dry run and next (after next's own resolve stage, lib/cli/next/resolve.js). Each is one file here exporting
 * `stage`, `{ name, run(ctx) -> patch | problem, dryRun?(ctx) }` (lib/cli/launch/result.js); a dry run's steps only
 * read, and add what they find to the context's `found` (lib/cli/launch/dry-run.js):
 * - `flags`: the flag checks, the thread's title, `--attach`, and an explicit model's validation, every problem at once;
 *   a dry run also previews `--model auto`'s pick here.
 * - `key`: a retry with `--key` replays the first launch's output; a launch without one is kept for a later key to adopt.
 *   A dry run only reads the key, and ends with what a retry would replay.
 * - `usage-floor`: `--model auto`'s pick, or an explicit model's floor (lib/usage/launch-gate.js); a hold ends the
 *   launch held (lib/state/held-launch-store.js).
 * - `review`: the reviewer the review loop names (lib/usage/review.js).
 * - `worktree`: a `--worktree-path` made again or used as it is, or a worktree prepared from the repository. A dry run
 *   connects the backend and finds the project here first.
 * - `adopt`: the backend connected, then a launch without a key that began meanwhile adopted, not doubled.
 * - `saved-work`: the unfinished work of an earlier thread on this task that was saved (lib/worktree/saved-work.js) and
 *   that the worktree doesn't have: the new thread is told how to take it.
 * - `thread`: the thread made (`turns.launch`); a dry run has the backend check the launch.
 * - `record`: the thread recorded, the output built and kept under the key, and a `--wait` turn; a dry run's report.
 */
export const STAGES = Object.freeze([flags, key, usageFloor, review, worktree, adopt, savedWork, thread, record]);
