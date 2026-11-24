import { callingT3ThreadId } from "../../env.js";
import { workerFor } from "../helpers.js";
import { dryRunFindings } from "./dry-run.js";
import { stopOf } from "./result.js";
import { STAGES } from "./stages/index.js";

/**
 * `launch` as a pipeline: its stages (lib/cli/launch/stages/index.js, STAGES) run in order on one context. Each stage's
 * `run(ctx)` returns a patch merged into the context for the stages after it, or a problem (lib/cli/launch/result.js)
 * that stops the pipeline there: an error the launch fails with, or the output it ends with. A stage changes the
 * context only through its patch; next's resolve stage alone also sets `ctx.next` before it makes the launch's context
 * (lib/cli/next/resolve.js handOff), so that a failure making it is the launch's. A dry run calls each
 * stage's `dryRun(ctx)` instead, and skips a stage without one (lib/cli/launch/dry-run.js). `next` runs its own
 * `resolve` stage first (lib/cli/next/resolve.js), then the same stages.
 * @returns {Promise<{ stage: string|null, error?: Error, output?: object, ctx: object }>} the stage that stopped it
 *   (null when every stage ran: `output` is then the context's)
 */
export async function runStages(ctx, { stages = STAGES, dryRun = false } = {}) {
  for (const stage of stages) {
    const step = dryRun ? stage.dryRun : stage.run;
    if (!step) continue;
    const result = await step(ctx);
    const stop = stopOf(result);
    if (stop) return { stage: stage.name, ...stop, ctx };
    if (result) Object.assign(ctx, result);
  }
  return { stage: null, output: ctx.output, ctx };
}

/**
 * The context a launch starts from: the command line, `deps` (tests), `downloads` (what `--attach` downloaded, removed
 * when the command ends), the worker, and the T3 thread running this launch, if any (without --runtime the new thread
 * runs in its mode; a held launch passes on the one it was held from). A dry run's also holds what it has found
 * (`found`: its problems and warnings).
 */
export function launchContext({ values, flags, lists }, downloads, deps = {}) {
  const bot = values.bot;
  const parentThreadId = callingT3ThreadId(deps.env ?? process.env);
  const dryRun = Boolean(flags["dry-run"]);
  return {
    values,
    flags,
    lists,
    deps,
    downloads,
    bot,
    project: values.project,
    parentThreadId,
    dryRun,
    worker: workerFor(bot, { dryRun }),
    ...(dryRun ? { found: dryRunFindings() } : {}),
  };
}

/**
 * What a launch's stages ended with: its output, or the error it fails with thrown. Stages that end with no output
 * (none finished, and `record` never ran) are a fault in their order, never a launch that printed nothing.
 */
export function launchOutputOf(end) {
  if (end.error) throw end.error;
  if (end.output === undefined) throw new Error(`launch ended without output${end.stage ? ` at the ${end.stage} stage` : ""}: check the order of STAGES`);
  return end.output;
}

/** Run one launch through the stages (`deps.stages`, a test's, in place of STAGES): its output, or its error thrown. */
export async function runLaunch(parsed, downloads, deps = {}) {
  const ctx = launchContext(parsed, downloads, deps);
  return launchOutputOf(await runStages(ctx, { stages: deps.stages ?? STAGES, dryRun: ctx.dryRun }));
}
