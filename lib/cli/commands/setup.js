import { launchSetupUi, runSetupUiServer, stopSetupUi, withLaunchLock } from "../../setup-ui/launch.js";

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
