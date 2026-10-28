import { fail } from "../../output.js";
import { workerFor } from "../helpers.js";

/** `project add --bot <name> --path <absolute folder> [--title <text>]`. */
export async function run({ positional, values }) {
  const sub = positional[1];
  if (sub !== "add") fail('project requires subcommand "add"');
  const bot = values.bot;
  if (!bot || !values.path) fail("project add requires --bot <name> and --path <absolute folder>");
  const worker = workerFor(bot);
  await worker.connect();
  return worker.projects.add({ path: values.path, title: values.title });
}
