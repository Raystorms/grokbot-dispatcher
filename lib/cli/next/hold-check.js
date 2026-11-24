import { parseCommandKey, readKey } from "../../state/command-keys.js";
import { readNotifyConfig } from "../../state/notify-config.js";
import { readSettings } from "../../state/settings.js";
import { autoPickGate, explicitFloorGate, ownPauseFromFlags } from "../../usage/launch-gate.js";
import { parseMinSession } from "../../usage/pick-config.js";
import { resolveAutoPick } from "../../usage/pick.js";
import { workerFor } from "../helpers.js";
import { launchNoPause } from "../thread-pause.js";

/** `--model auto` before the settle: the pick through its gate, the picked model checked, so a failure settles nothing. */
async function pickFirst({ bot, v, f, autoDifficulty, deps }) {
  const launchWorker = deps.launchWorker ?? (deps.pickAuto ? null : workerFor(bot));
  const gate = await autoPickGate({
    pick: () =>
      deps.pickAuto
        ? deps.pickAuto({ difficulty: autoDifficulty, minSession: v["min-session"], long: Boolean(f.long), short: Boolean(f.short), instance: v.instance, force: Boolean(f.force) })
        : resolveAutoPick(launchWorker, {
            difficulty: autoDifficulty,
            minSession: v["min-session"],
            long: Boolean(f.long),
            short: Boolean(f.short),
            instance: v.instance,
            force: Boolean(f.force),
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
  if (validate) await validate({ instanceId: v.instance ?? prepicked.instance, model: prepicked.model, effort: v.effort ?? prepicked.effort });
  return { prepicked, willHold: false };
}

/** An explicit model before the settle: whether launch would hold it under its usage floor. */
async function explicitHolds({ bot, v, f, deps }) {
  if (deps.checkExplicitFloor) {
    const check = await deps.checkExplicitFloor({ instanceId: v.instance, model: v.model });
    return Boolean(check && !check.ok);
  }
  const launchWorker = deps.launchWorker ?? workerFor(bot);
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
    instances: [v.instance, launchWorker.backend],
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
 * a retry of a known --key, so launch can replay the stored result even if usage moved.
 * @returns {Promise<{ prepicked: object|null, willHold: boolean }>}
 */
export async function holdBeforeSettle({ bot, v, f, autoModel, autoDifficulty, newBranch, deps }) {
  const existingKey = v.key !== undefined ? (deps.readKey ?? readKey)(bot, parseCommandKey(v.key)) : null;
  const heldBefore = Boolean(existingKey?.result?.held);
  if (!newBranch || existingKey) return { prepicked: null, willHold: heldBefore };
  if (autoModel) return pickFirst({ bot, v, f, autoDifficulty, deps });
  if (!f.force && v.model) return { prepicked: null, willHold: await explicitHolds({ bot, v, f, deps }) };
  return { prepicked: null, willHold: false };
}
