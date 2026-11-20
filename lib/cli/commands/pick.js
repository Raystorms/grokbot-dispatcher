import { workerFor } from "../helpers.js";
import { validatePickFlags } from "../../usage/pick-config.js";
import { resolveAutoPick } from "../../usage/pick.js";

/**
 * `pick (--difficulty <1-5> | --role <review>) [--min-session <percent>] [--long | --short]`:
 * choose the provider instance, model and effort with the most weekly pace slack whose 5-hour
 * session window clears the floor, tie-breaking near-ties by fewest active threads on
 * that provider across all bots. Reads the same limits `usage` shows; works without
 * `--bot` and prints nothing secret (no emails, tokens or paths).
 */
export async function run({ values, flags }, _cmd, deps = {}) {
  validatePickFlags({
    difficulty: values.difficulty,
    role: values.role,
    minSession: values["min-session"],
    long: Boolean(flags.long),
    short: Boolean(flags.short),
    settings: deps.settings,
  });
  const worker = deps.worker ?? (deps.readUsage && deps.readWorkingThreads ? null : workerFor(values.bot));
  const picked = await resolveAutoPick(worker, {
    difficulty: values.difficulty,
    role: values.role,
    minSession: values["min-session"],
    long: Boolean(flags.long),
    short: Boolean(flags.short),
    now: deps.now,
    settings: deps.settings,
    readUsage: deps.readUsage,
    readLoad: deps.readWorkingThreads,
  });
  return { ok: true, ...picked };
}
