import { workerFor } from "../helpers.js";

/** `projects`. */
export async function run({ values }) {
  const worker = workerFor(values.bot);
  await worker.connect();
  const projects = await worker.projects.list();
  return { ok: true, projects };
}
