import { fail } from "../output.js";
import { listBots, migrateBot } from "../../state/bot-migrate.js";
import { withWatcherStopped } from "../../watcher/supervisor.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `bot list
     Every bot with its ID, display name and whether its webhook is set, plus
     data still kept under an old name (\`legacy\`) that bot migrate moves.
bot migrate --name <old name> --id <agent id>
     One-time move of a bot set up by name (its data files, notify.json entry,
     wake settings, sessions, watcher state) to its agent ID. Stops the watcher
     first, keeps a copy of every file it changes, refuses to overwrite data the
     ID already has, and does nothing when run again.`;

/**
 * `bot list`: every bot by agent ID with its display name, plus the old names data is still kept under.
 * `bot migrate --name <old name> --id <agent id>`: the one-time move of a bot set up by name to its ID
 * (lib/state/bot-migrate.js), with the watcher stopped meanwhile. Neither prints a webhook URL or key.
 */
export async function run({ values, positional }) {
  const sub = positional[1];
  if (sub === "list") return { ok: true, ...listBots() };
  if (sub === "migrate") {
    if (!values.name || !values.id) fail("bot migrate requires --name <old name> and --id <agent id>");
    return migrateBot({ name: values.name, id: values.id }, { withWatcherStopped: (fn) => withWatcherStopped(fn) });
  }
  fail('bot needs "list" or "migrate"');
}
