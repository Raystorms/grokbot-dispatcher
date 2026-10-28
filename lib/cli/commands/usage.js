import { workerFor } from "../helpers.js";

/** `usage [--bot <name>]`. */
export async function run({ values }) {
  const summary = await workerFor(values.bot).usage.read();
  return { ok: true, ...summary };
}
