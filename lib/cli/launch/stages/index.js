import { stage as adopt } from "./adopt.js";
import { stage as flags } from "./flags.js";
import { stage as key } from "./key.js";
import { stage as record } from "./record.js";
import { stage as review } from "./review.js";
import { stage as thread } from "./thread.js";
import { stage as usageFloor } from "./usage-floor.js";
import { stage as worktree } from "./worktree.js";

/**
 * The launch stages, in the order lib/cli/launch/pipeline.js runs them (test/structure.test.js pins it). Each is one
 * file here exporting `stage`, `{ name, run(ctx) -> patch | problem, dryRun?(ctx) }` (lib/cli/launch/result.js):
 * - `flags`: the flag checks, the thread's title, `--attach`, and an explicit model's validation, every problem at once;
 *   a dry run (`dryRun`) reports from here (lib/cli/launch/dry-run.js).
 * - `key`: a retry with `--key` replays the first launch's output; a launch without one is kept for a later key to adopt.
 * - `usage-floor`: `--model auto`'s pick, or an explicit model's floor (lib/usage/launch-gate.js); a hold ends the
 *   launch held (lib/state/held-launch-store.js).
 * - `review`: the reviewer the review loop names (lib/usage/review.js).
 * - `worktree`: a `--worktree-path` made again or used as it is, or a worktree prepared from the repository.
 * - `adopt`: the backend connected, then a launch without a key that began meanwhile adopted, not doubled.
 * - `thread`: the thread made (`turns.launch`).
 * - `record`: the thread recorded, the output built and kept under the key, and a `--wait` turn.
 */
export const STAGES = Object.freeze([flags, key, usageFloor, review, worktree, adopt, thread, record]);
