import { redactSecrets } from "../../redact.js";
import { machineStats } from "../../stats/index.js";
import { threadCounts, watcherStatus } from "../../watcher/supervisor.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `stats
     This machine's health in one call (macOS, Windows, Linux): uptime, CPU, memory,
     disks, NVIDIA GPU and battery when there is one, and the watcher's status.`;

const clean = (text) => (typeof text === "string" ? redactSecrets(text) : null);

/**
 * The watcher in brief, from what `watch --status` reads. `stream` is null while it isn't running (its record keeps
 * the last one); `lastError` stays, as it may say why. Each other backend's lane is under `backends`.
 */
function watcherSummary(deps) {
  const status = (deps.watcherStatus ?? watcherStatus)();
  const byBackend = (deps.threadCounts ?? threadCounts)();
  const total = (state) => Object.values(byBackend).reduce((sum, counts) => sum + (counts[state] ?? 0), 0);
  const lane = (l) => ({ stream: status.running ? (l?.stream ?? null) : null, lastError: clean(l?.lastError) });
  const lanes = Object.entries(status.backends ?? {}).map(([name, l]) => [name, lane(l)]);
  return {
    running: status.running,
    ...(status.reason ? { reason: status.reason } : {}),
    ...lane(status),
    threads: { active: total("active"), settled: total("settled"), byBackend },
    ...(lanes.length ? { backends: Object.fromEntries(lanes) } : {}),
  };
}

/**
 * `stats`: the machine (lib/stats/) and the watcher's summary, as one JSON object. A part that can't be read is null
 * rather than a failure. Reads only: it starts no watcher.
 */
export async function run(_parsed, _cmd, deps = {}) {
  const machine = await machineStats(deps);
  let watcher = null;
  try {
    watcher = watcherSummary(deps);
  } catch {
    /* the machine's numbers still go out */
  }
  return { ok: true, ...machine, watcher };
}
