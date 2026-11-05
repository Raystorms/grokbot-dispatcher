import { existsSync } from "node:fs";
import path from "node:path";
import { fail } from "../output.js";
import { workerFor } from "../helpers.js";
import { expandHome } from "../../paths.js";
import { projectUpstream, setProjectUpstream } from "../../state/settings.js";

/**
 * `project add --bot <id> --path <absolute folder> [--title <text>]`;
 * `project upstream --path <repository folder> [--upstream <remote name | owner/name> | --off]`: the repository's
 * upstream (lib/state/settings.js), shown, set or cleared. New worktrees of it start from the upstream's default
 * branch, and `launch --pr` fetches pull requests from it (lib/worktree/upstream.js).
 */
export async function run({ positional, values, flags }) {
  const sub = positional[1];
  if (sub === "upstream") return upstream(values, flags);
  if (sub !== "add") fail('project requires subcommand "add" or "upstream"');
  const bot = values.bot;
  if (!bot || !values.path) fail("project add requires --bot <id> and --path <absolute folder>");
  const worker = workerFor(bot);
  await worker.connect();
  return worker.projects.add({ path: values.path, title: values.title });
}

function upstream(values, flags) {
  if (!values.path) fail("project upstream requires --path <repository folder>");
  if (values.upstream !== undefined && flags.off) fail("use only one of --upstream or --off");
  const repoPath = path.resolve(expandHome(values.path));
  if (!existsSync(repoPath)) fail(`project upstream: ${repoPath} does not exist`);
  if (values.upstream === undefined && !flags.off) return { ok: true, path: repoPath, upstream: projectUpstream(repoPath) };
  return { ok: true, path: repoPath, upstream: setProjectUpstream(repoPath, flags.off ? null : String(values.upstream).trim()) };
}
