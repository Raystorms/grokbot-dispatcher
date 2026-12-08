import { autoPickGate } from "../../usage/launch-gate.js";
import { resolveAutoPick } from "../../usage/pick.js";

/**
 * `--model auto`'s pick for a launch, shared by the `usage-floor` stage (a real launch) and the `flags` stage's dry run
 * (which previews it): the pick through its gate (lib/usage/launch-gate.js autoPickGate), `{ ok, picked }`, or `{ hold }`
 * when every candidate is under its floor; throws what the pick threw.
 * A real launch takes `deps.prepicked` (a pick `next` made before it settled) and the usage, load and clock `deps`
 * (tests); a dry run reads usage itself, and takes only `deps.settings` and `deps.resolveAutoPick` (tests).
 */
export function autoPickGateOf({ worker, values, flags, parsed, deps, dryRun }) {
  const { autoDifficulty: difficulty, autoFloor: floor } = parsed;
  const force = Boolean(flags.force);
  // The launch's project: an instance T3 has turned off there (or everywhere) is skipped, never picked and refused.
  const options = { difficulty, minSession: values["min-session"], long: Boolean(flags.long), short: Boolean(flags.short), instance: values.instance, force, project: values.project };
  const pick = dryRun
    ? () => (deps.resolveAutoPick ?? resolveAutoPick)(worker, { ...options, settings: deps.settings })
    : async () => deps.prepicked ?? (await resolveAutoPick(worker, { ...options, now: deps.now, settings: deps.settings, readUsage: deps.readUsage, readLoad: deps.readWorkingThreads }));
  return autoPickGate({ pick, difficulty, floor, force });
}

/** What a pick fills in: its instance unless one was given (`instanceFrom: "auto"`), its model, and its effort unless one was given. */
export const pickedChoice = ({ instanceId, instanceFrom, effort }, picked) => ({
  instanceId: instanceId || picked.instance,
  instanceFrom: instanceId ? instanceFrom : "auto",
  model: picked.model,
  effort: effort === undefined && picked.effort ? picked.effort : effort,
});
