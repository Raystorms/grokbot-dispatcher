import { pickReviewer } from "../../../usage/pick.js";
import { reviewWanted } from "../../../usage/review.js";

/**
 * The review loop (lib/usage/review.js): this machine's reviewer (pickReviewer), which the `thread` stage appends to
 * the prompt. Never fails the launch.
 */
async function run({ worker, values, flags, parsed, deps }) {
  const reviewer = reviewWanted(parsed.review, { values, flags })
    ? await pickReviewer(worker, {
        settings: deps.settings,
        project: values.project,
        now: deps.now,
        readUsage: deps.readUsage,
        readLoad: deps.readWorkingThreads,
        ...(deps.resolveReviewer ? { resolve: deps.resolveReviewer } : {}),
      })
    : null;
  return { reviewer };
}

/** `--dry-run`: the reviewer a real launch would name (picking one only reads usage; `deps.resolveReviewer`: a test's). */
async function dryRun({ worker, values, flags, parsed, deps }) {
  const reviewer = reviewWanted(parsed.review, { values, flags })
    ? await pickReviewer(worker, { settings: deps.settings, project: values.project, ...(deps.resolveReviewer ? { resolve: deps.resolveReviewer } : {}) })
    : null;
  return { reviewer };
}

export const stage = { name: "review", run, dryRun };
