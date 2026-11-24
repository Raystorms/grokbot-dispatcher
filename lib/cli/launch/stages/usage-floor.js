import { readNotifyConfig } from "../../../state/notify-config.js";
import { readSettings } from "../../../state/settings.js";
import { autoPickGate, explicitFloorGate } from "../../../usage/launch-gate.js";
import { resolveAutoPick } from "../../../usage/pick.js";
import { holdLaunch } from "../hold.js";
import { finish, problem } from "../result.js";

/**
 * A new `--model auto` launch (not a replay): the usage-paced pick (lib/usage/launch-gate.js autoPickGate), then the
 * picked model validated, before any worktree or thread is made. Every candidate under its floor holds the launch.
 */
async function autoPick(ctx) {
  const { worker, values, flags, parsed, deps, keyFailed } = ctx;
  const { autoDifficulty, autoFloor } = parsed;
  let gate;
  try {
    gate = await autoPickGate({
      pick: async () =>
        deps.prepicked ??
        (await resolveAutoPick(worker, {
          difficulty: autoDifficulty,
          minSession: values["min-session"],
          long: Boolean(flags.long),
          short: Boolean(flags.short),
          instance: values.instance,
          force: Boolean(flags.force),
          now: deps.now,
          settings: deps.settings,
          readUsage: deps.readUsage,
          readLoad: deps.readWorkingThreads,
        })),
      difficulty: autoDifficulty,
      floor: autoFloor,
      force: Boolean(flags.force),
    });
  } catch (e) {
    keyFailed(e);
    return problem(e);
  }
  if (gate.hold) {
    const { reason, blockedBy, expectedStartAt } = gate.hold;
    return finish(holdLaunch(ctx, { reason, blockedBy, expectedStartAt, extraOut: { difficulty: autoDifficulty, floor: autoFloor } }));
  }
  const picked = gate.picked;
  try {
    const instanceId = ctx.instanceId || picked.instance;
    const instanceFrom = ctx.instanceId ? ctx.instanceFrom : "auto";
    const model = picked.model;
    const effort = ctx.effort === undefined && picked.effort ? picked.effort : ctx.effort;
    const validation = await worker.models.validate({ instanceId, model, effort });
    return { picked, instanceId, instanceFrom, model, effort, modelSelection: validation.modelSelection, modelWarnings: validation.warnings };
  } catch (e) {
    keyFailed(e);
    return problem(e);
  }
}

/**
 * An explicit model: its relevant windows against the thread's effective pause thresholds, the 5-hour one (and any
 * --min-session) on the 5-hour window and the weekly one on the weekly window, so a thread never starts under its
 * floor and gets paused right away. Never blocks if usage cannot be read.
 */
async function explicitFloor(ctx) {
  const { bot, worker, parsed, deps, ownPause, modelSelection, instanceId, effort } = ctx;
  const gate = await explicitFloorGate({
    bot,
    ownPause,
    settings: deps.settings ?? readSettings(),
    notifyConfig: deps.readNotifyConfig ? deps.readNotifyConfig() : readNotifyConfig(),
    minSession: parsed.explicitMinSession,
    readUsage: () => (deps.readUsage ? deps.readUsage() : worker.usage.read()),
    instances: [modelSelection?.instanceId, instanceId, worker.backend],
    model: modelSelection.model,
    now: deps.now ?? Date.now,
  });
  if (!gate.hold) return undefined;
  const { reason, blockedBy, expectedStartAt, instance } = gate.hold;
  return finish(
    holdLaunch(ctx, {
      reason,
      blockedBy,
      expectedStartAt,
      extraOut: {
        ...(instance ? { instance } : {}),
        model: modelSelection.model,
        ...(effort ? { effort } : {}),
      },
    }),
  );
}

/**
 * The usage floor (lib/usage/launch-gate.js, whose gates answer `{ ok }` or `{ hold }`): `--model auto`'s pick, or an
 * explicit model's floor unless --force (and only where usage can be read). A hold ends the launch held.
 */
function run(ctx) {
  const { worker, flags, parsed, deps } = ctx;
  if (parsed.autoModel) return autoPick(ctx);
  if (!flags.force && (deps.readUsage || worker.supports?.("usage"))) return explicitFloor(ctx);
  return undefined;
}

export const stage = { name: "usage-floor", run };
