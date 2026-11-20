import { workerFor } from "../helpers.js";
import { pickCandidate, readWorkingThreads, validatePickFlags } from "../../usage/pick.js";

/**
 * `pick --role <opus|sonnet|review> [--min-session <percent>] [--long | --short]`:
 * choose the provider instance and model with the most weekly pace slack whose 5-hour
 * session window clears the floor, tie-breaking near-ties by fewest active threads on
 * that provider across all bots. Reads the same limits `usage` shows; works without
 * `--bot` and prints nothing secret (no emails, tokens or paths).
 */
export async function run({ values, flags }, _cmd, deps = {}) {
  validatePickFlags({
    role: values.role,
    minSession: values["min-session"],
    long: Boolean(flags.long),
    short: Boolean(flags.short),
    settings: deps.settings,
  });
  const worker = deps.worker ?? (deps.readUsage && deps.readWorkingThreads ? null : workerFor(values.bot));
  const [summary, workingThreads] = await Promise.all([
    deps.readUsage ? deps.readUsage() : worker.usage.read(),
    deps.readWorkingThreads ? deps.readWorkingThreads() : readWorkingThreads(worker),
  ]);
  const picked = pickCandidate({
    role: values.role,
    accounts: summary?.accounts ?? [],
    minSession: values["min-session"],
    long: Boolean(flags.long),
    short: Boolean(flags.short),
    workingThreads,
    nowMs: deps.now ? deps.now() : Date.now(),
    settings: deps.settings,
  });
  return { ok: true, ...picked };
}
