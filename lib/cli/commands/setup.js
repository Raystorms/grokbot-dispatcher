import { launchSetupUi, runSetupUiServer, stopSetupUi, withLaunchLock } from "../../setup-ui/launch.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `setup ui [--bot <id>] [--connector <grokbot|openbot>] [--header <name>] [--open] [--timeout <min>]
     Start a local setup page (127.0.0.1 only) and return at once with a one-time link
     (valid 10 minutes, single use) for the user to paste the webhook URL and key (openbot:
     its signing secret) into. --connector fixes the connector; without it the page offers both.
     Opens the browser only with --open (never over SSH). The page stops after a save,
     2 minutes idle, or 30 minutes (--timeout, 1-120). The key is never printed.
     Without --bot, it is the status page: Active and Settled Sessions tabs (with row
     and bulk actions) and a Config tab (the watcher, the merge method, Remote Control).
setup ui --stop                             (stop the setup page)`;

/**
 * `setup ui [--bot <id>] [--connector <type>] [--header <name>] [--open] [--timeout <min>]`: start the local setup page and
 * return its one-time link at once. `setup ui --stop` stops it; `setup ui --run` is the hidden server
 * itself (started by `setup ui`, prints only its handshake) and returns null.
 */
export async function runSetupCommand(sub, { values, flags }, deps = {}) {
  if (sub !== "ui") throw new Error('setup requires subcommand "ui"');
  if (values.url || values.key) {
    throw new Error("Do not pass --url/--key on the command line; paste them on the setup page");
  }
  if (flags.run) {
    await runSetupUiServer({ bot: values.bot, header: values.header, connector: values.connector, timeoutMin: values.timeout }, deps);
    return null;
  }
  if (flags.stop) return { ok: true, ...(await withLaunchLock(() => stopSetupUi(deps), deps)) };
  return launchSetupUi({ bot: values.bot, header: values.header, connector: values.connector, timeoutMin: values.timeout, open: Boolean(flags.open) }, deps);
}

/** `setup <sub>`. `setup ui --run` is the hidden server: its only output is the handshake it already wrote. */
export async function run(parsed) {
  const out = await runSetupCommand(parsed.positional[1], parsed);
  if (out === null) process.exit(0);
  return out;
}
