import { workerFor } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `usage`;

/** `usage [--bot <id>]`. */
export async function run({ values }) {
  const summary = await workerFor(values.bot).usage.read();
  return { ok: true, ...summary };
}
