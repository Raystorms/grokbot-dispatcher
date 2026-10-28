import { workerFor } from "../helpers.js";

/**
 * `auth [--bot <name>] [--renew]`. One key for every bot; --bot is optional and only echoed (bots are told
 * apart by --bot, not the key). `--renew` replaces the key now (the old one is revoked a little later).
 */
export async function run({ values, flags }) {
  const worker = workerFor(values.bot);
  const result = flags.renew ? await worker.auth.renew({ force: true }) : await worker.auth.ensure();
  return { ok: true, ...(values.bot ? { bot: values.bot } : {}), ...result };
}
