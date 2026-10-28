import { workerFor } from "../helpers.js";

/** `auth [--bot <name>]`. One key for every bot; --bot is optional and only echoed (bots are told apart by --bot, not the key). */
export async function run({ values }) {
  const result = await workerFor(values.bot).auth.ensure();
  return { ok: true, ...(values.bot ? { bot: values.bot } : {}), ...result };
}
