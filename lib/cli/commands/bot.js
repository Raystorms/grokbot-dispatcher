import { fail } from "../output.js";
import { listBots, migrateBot } from "../../state/bot-migrate.js";
import { withWatcherStopped } from "../../watcher/supervisor.js";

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
