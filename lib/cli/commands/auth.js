import { workerFor } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `auth [--bot <id>] [--renew]     (the one T3 API key all bots share; --renew replaces it now.
                                 Uses the T3 app's own CLI, else npx t3@latest)`;

/**
 * `auth [--bot <id>] [--renew]`. One key for every bot; --bot is optional and only echoed (bots are told
 * apart by --bot, not the key). `--renew` replaces the key now (the old one is revoked a little later).
 */
export async function run({ values, flags }) {
  const worker = workerFor(values.bot);
  const result = flags.renew ? await worker.auth.renew({ force: true }) : await worker.auth.ensure();
  return { ok: true, ...(values.bot ? { bot: values.bot } : {}), ...result };
}
