/**
 * What a launch stage (lib/cli/launch/stages/) returns besides a patch: a problem, which stops the pipeline at that
 * stage. Either the launch fails with an error (`problem(error)`), or it ends there with its output (`finish(output)`:
 * a replayed key, a held launch, a dry run's report). A plain object is a patch, merged into the launch's context for
 * the stages after it; `undefined` changes nothing.
 */
const STOP = Symbol("launch-stop");

/** The launch fails with `error` (lib/cli/launch/pipeline.js throws it once the pipeline stops). */
export const problem = (error) => ({ [STOP]: { error } });

/** The launch ends here, and `output` is what it returns. */
export const finish = (output) => ({ [STOP]: { output } });

/** A stage's result as a stop, `{ error }` or `{ output }`; null for a patch (or nothing). */
export const stopOf = (result) => (result && typeof result === "object" && Object.hasOwn(result, STOP) ? result[STOP] : null);
