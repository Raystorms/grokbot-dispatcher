import { dryRunWatchDir } from "../../paths.js";
import { envName, envValue } from "../../env.js";
import { sleep } from "../../timeouts.js";
import { ensureWatcherRunning, stopWatcher, watchReport } from "../../watcher/supervisor.js";
import { loginStartStatus, setLoginStart } from "../../watcher/login-start.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `watch [--status | --stop | --restart] [--dry-run]
watch --login <on|off>
     Start the watcher (and its tray) when you log in, or no longer: Windows and macOS,
     per user, no admin rights. --status shows it as loginStart.`;

/**
 * `watch [--run | --stop | --status | --restart | --login on|off] [--dry-run]`. `--run` is the watcher itself and
 * prints nothing. `--restart` stops the running watcher and starts it again on the code on disk (the tray's Update
 * runs it). `--login on|off` makes the watcher start when the user logs in, or no longer (lib/watcher/login-start.js);
 * every status it prints says how that stands (`loginStart`). The watcher itself (runtime.js) and the restart
 * (repo/sync.js) are loaded only by the flag that needs them: a status or a stop loads neither.
 */
export async function run({ flags, values }, _cmd, deps = {}) {
  if (values?.login !== undefined) {
    const want = String(values.login).trim().toLowerCase();
    if (want !== "on" && want !== "off") throw new Error("watch --login takes on or off");
    return { ok: true, loginStart: await setLoginStart(want === "on", deps) };
  }
  // Dry run: its own pid/state/log dir, so it never clashes with (or marks states for) the real watcher.
  const dryRun = Boolean(flags["dry-run"]);
  if (dryRun && !envValue("WATCH_DIR")) process.env[envName("WATCH_DIR")] = dryRunWatchDir();
  if (flags.run) {
    const { runWatcher } = await import("../../watcher/runtime.js");
    // The watcher serves every backend, and its lanes take some answers at once (lib/backend/builtins.js): all loaded first.
    const { loadBackends } = await import("../../backend/index.js");
    await loadBackends();
    await runWatcher({ dryRun });
    return undefined;
  }
  const report = async (extra) => ({ ...watchReport(extra), loginStart: await loginStartStatus(deps) });
  if (flags.stop) return report({ stopped: stopWatcher() });
  if (flags.status) return report();
  if (flags.restart) {
    const { installHead, restartWatcher } = await import("../../repo/sync.js");
    return report({ restarted: await restartWatcher({ oldHead: await installHead(), dryRun }) });
  }
  const started = ensureWatcherRunning({ force: true, dryRun });
  if (started.started) await sleep(1500);
  return report({ ensure: started });
}
