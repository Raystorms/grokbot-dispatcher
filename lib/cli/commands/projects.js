import { workerFor } from "../helpers.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `projects`;

/** `projects`. */
export async function run({ values }) {
  const worker = workerFor(values.bot);
  await worker.connect();
  const projects = await worker.projects.list();
  return { ok: true, projects };
}
