import { firstToggle, modelToggles, toggleName } from "../../model-toggles.js";
import { toggleBackendError, toggleError } from "../../backend/errors.js";
import { readNotifyConfig } from "../../state/notify-config.js";
import { readSettings } from "../../state/settings.js";
import { autoPickGate, explicitFloorGate, ownPauseFromFlags } from "../../usage/launch-gate.js";
import { parseMinSession } from "../../usage/pick-config.js";
import { resolveAutoPick } from "../../usage/pick.js";
import { workerFor } from "../helpers.js";
import { defaultInstanceFor } from "../default-instance.js";
import { launchNoPause } from "../thread-pause.js";

/** `--model auto` before the settle: the pick through its gate, the picked model checked, so a failure settles nothing. */
async function pickFirst({ bot, v, f, autoDifficulty, deps, launchWorker = deps.pickAuto ? null : workerFor(bot) }) {
  const gate = await autoPickGate({
    pick: () =>
      deps.pickAuto
        ? deps.pickAuto({ difficulty: autoDifficulty, minSession: v["min-session"], long: Boolean(f.long), short: Boolean(f.short), instance: v.instance, force: Boolean(f.force), project: v.project })
        : resolveAutoPick(launchWorker, {
            difficulty: autoDifficulty,
            minSession: v["min-session"],
            long: Boolean(f.long),
            short: Boolean(f.short),
            instance: v.instance,
            force: Boolean(f.force),
            project: v.project,
            now: deps.now,
            settings: deps.settings,
          }),
    difficulty: autoDifficulty,
    force: Boolean(f.force),
  });
  if (gate.hold) return { prepicked: null, willHold: true };
  const prepicked = gate.picked;
  // Validate the picked model/effort before settling the old thread so a stale override never settles and fails.
  const validate = deps.validateModel ?? (launchWorker?.models?.validate ? (args) => launchWorker.models.validate(args) : null);
  if (validate) await validate({ instanceId: v.instance ?? prepicked.instance, model: prepicked.model, effort: v.effort ?? prepicked.effort, ...modelToggles(f) });
  return { prepicked, willHold: false };
}

/** A model toggle must be valid before next can settle the finished thread or recreate its worktree. */
async function validateExplicitToggles({ bot, v, f, launchWorker, deps }) {
  const instanceId = v.instance || (await defaultInstanceFor(launchWorker, { bot, project: v.project }, deps))?.instance;
  if (!instanceId || !v.model) {
    const key = firstToggle(f);
    throw toggleError(key, `next --${toggleName(key, f[key])} could not resolve an instance and model`, "Pass --instance and --model for a supported T3 model.");
  }
  await launchWorker.models.validate({ instanceId, model: v.model, effort: v.effort, ...modelToggles(f) });
  return instanceId;
}

/** An explicit model before the settle: whether launch would hold it under its usage floor. */
async function explicitHolds({ bot, v, f, deps, instanceId, launchWorker }) {
  if (deps.checkExplicitFloor) {
    const check = await deps.checkExplicitFloor({ instanceId, model: v.model });
    return Boolean(check && !check.ok);
  }
  launchWorker ??= workerFor(bot);
  if (!launchWorker?.supports?.("usage")) return false;
  const settings = deps.settings ?? readSettings();
  const notifyConfig = deps.readNotifyConfig ? deps.readNotifyConfig() : readNotifyConfig();
  const ownPause = ownPauseFromFlags(v, { noPause: launchNoPause(v, f) });
  const minSession = v["min-session"] !== undefined ? parseMinSession(v["min-session"]) : null;
  const gate = await explicitFloorGate({
    bot,
    ownPause,
    notifyConfig,
    settings,
    minSession,
    readUsage: () => launchWorker.usage.read(),
    instances: [instanceId, launchWorker.backend],
    model: v.model,
    now: deps.now ?? Date.now,
  });
  return Boolean(gate.hold);
}

/**
 * When a new --branch settles the finished thread first (`newBranch`), what the launch's usage-floor stage would do,
 * decided before the settle: `--model auto` picked (`prepicked`, passed into launch) so a usage or config failure
 * leaves the finished thread untouched, and `willHold` when the launch would be held (all candidates under their floor,
 * or an explicit model under its own), so the finished thread is not settled while its successor is queued. Skipped on
 * a retry of a known --key, so launch can replay the stored result even if usage moved. Model toggles also check the
 * target backend and model before next touches the finished thread's worktree.
 * @returns {Promise<{ prepicked: object|null, willHold: boolean }>}
 */
export async function holdBeforeSettle({ bot, v, f, autoModel, autoDifficulty, newBranch, deps }) {
  const changing = Boolean(firstToggle(f));
  if (!newBranch && !changing) return { prepicked: null, willHold: false };
  const launchWorker = deps.launchWorker ?? (changing ? workerFor(bot) : undefined);
  const error = toggleBackendError(launchWorker?.backend, f);
  if (error) throw error;
  if (autoModel) return pickFirst({ bot, v, f, autoDifficulty, deps, launchWorker });
  const instanceId = changing ? await validateExplicitToggles({ bot, v, f, launchWorker, deps }) : v.instance;
  if (newBranch && !f.force && v.model) return { prepicked: null, willHold: await explicitHolds({ bot, v, f, deps, instanceId, launchWorker }) };
  return { prepicked: null, willHold: false };
}
