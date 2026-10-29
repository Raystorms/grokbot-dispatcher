import { dryRunWatchDir } from "../../paths.js";
import { envName, envValue } from "../../env.js";
import { runWatcher } from "../../watcher/runtime.js";
import { ensureWatcherRunning, stopWatcher, watchReport } from "../../watcher/supervisor.js";
import { installHead, restartWatcher } from "../../repo/sync.js";

/**
 * `watch [--run | --stop | --status | --restart] [--dry-run]`. `--run` is the watcher itself and prints nothing.
 * `--restart` stops the running watcher and starts it again on the code on disk (the tray's Update runs it).
 */
export async function run({ flags }) {
  // Dry run: its own pid/state/log dir, so it never clashes with (or marks states for) the real watcher.
  const dryRun = Boolean(flags["dry-run"]);
  if (dryRun && !envValue("WATCH_DIR")) process.env[envName("WATCH_DIR")] = dryRunWatchDir();
  if (flags.run) {
    await runWatcher({ dryRun });
    return undefined;
  }
  if (flags.stop) return watchReport({ stopped: stopWatcher() });
  if (flags.status) return watchReport();
  if (flags.restart) return watchReport({ restarted: await restartWatcher({ oldHead: await installHead(), dryRun }) });
  const started = ensureWatcherRunning({ force: true, dryRun });
  if (started.started) await new Promise((r) => setTimeout(r, 1500));
  return watchReport({ ensure: started });
}
