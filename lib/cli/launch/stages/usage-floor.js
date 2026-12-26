import { modelToggles } from "../../../model-toggles.js";
import { readNotifyConfig } from "../../../state/notify-config.js";
import { readSettings } from "../../../state/settings.js";
import { explicitFloorGate } from "../../../usage/launch-gate.js";
import { autoPickGateOf, pickedChoice } from "../auto-pick.js";
import { holdLaunch } from "../hold.js";
import { finish, problem } from "../result.js";

/**
 * A new `--model auto` launch (not a replay): the usage-paced pick (lib/cli/launch/auto-pick.js), then the picked model validated,
 * before any worktree or thread is made. Every candidate under its floor holds the launch.
 */
async function autoPick(ctx) {
  const { worker, flags, parsed, keyFailed } = ctx;
  const { autoDifficulty, autoFloor } = parsed;
  let gate;
  try {
    gate = await autoPickGateOf(ctx);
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
    const { instanceId, instanceFrom, model, effort } = pickedChoice(ctx, picked);
    const validation = await worker.models.validate({ instanceId, model, effort, ...modelToggles(flags) });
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
