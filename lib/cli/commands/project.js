import { existsSync } from "node:fs";
import path from "node:path";
import { fail } from "../output.js";
import { workerFor } from "../helpers.js";
import { expandHome } from "../../paths.js";
import { findProject } from "../../worktree/thread-worktree.js";
import { projectDefaultInstance, projectDefaultInstances, setProjectDefaultInstance, projectUpstream, setProjectUpstream } from "../../state/settings.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `project add --bot <id> --path <absolute folder> [--title <text>]
project upstream --path <repository folder> [--upstream <remote name | owner/name> | --off]
     The repository's upstream, for a checkout whose origin is a fork: new worktrees start
     from its default branch (fetched first), and --pr fetches pull requests from it.
     Without --upstream or --off, shows it.
project instance [--bot <id> --project <id|title|path>] [--instance <id> | --off]
     The project's default provider instance, which launch uses when --instance is left out
     (T3). Set with --instance, cleared with --off, shown with neither; with no --project,
     every project's default. Without a default, launch takes the instance of the bot's
     latest thread in that project.`;

/**
 * `project add --bot <id> --path <absolute folder> [--title <text>]`;
 * `project upstream --path <repository folder> [--upstream <remote name | owner/name> | --off]`: the repository's
 * upstream (lib/state/settings.js), shown, set or cleared. New worktrees of it start from the upstream's default
 * branch, and `launch --pr` fetches pull requests from it (lib/worktree/upstream.js);
 * `project instance [--bot <id> --project <id|title|path>] [--instance <id> | --off]`: the project's default provider
 * instance (lib/state/settings.js), the one `launch` uses without `--instance`; shown, set or cleared. With no
 * `--project`, every project's default is shown.
 */
export function validateArgs({ positional, values, flags }) {
  const sub = positional[1];
  if (sub === "upstream") {
    if (!values.path) fail("project upstream requires --path <repository folder>");
    if (values.upstream !== undefined && flags.off) fail("use only one of --upstream or --off");
    return;
  }
  if (sub === "instance") {
    if (values.instance !== undefined && flags.off) fail("use only one of --instance or --off");
    if (values.instance !== undefined && !values.instance.trim()) fail("--instance needs a provider instance id");
    const change = values.instance !== undefined || flags.off;
    if (!values.project && change) fail("project instance requires --project <id|title|path> to set or clear a default");
    if (values.project && !values.bot) fail("project instance requires --bot <id> with --project (to look the project up in T3)");
    return;
  }
  if (sub !== "add") fail('project requires subcommand "add", "upstream" or "instance"');
  if (!values.bot || !values.path) fail("project add requires --bot <id> and --path <absolute folder>");
}

export async function run(parsed) {
  validateArgs(parsed);
  const { positional, values, flags } = parsed;
  const sub = positional[1];
  if (sub === "upstream") return upstream(values, flags);
  if (sub === "instance") return defaultInstance(values, flags);
  const bot = values.bot;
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

async function defaultInstance(values, flags) {
  if (values.instance !== undefined && flags.off) fail("use only one of --instance or --off");
  if (values.instance !== undefined && !values.instance.trim()) fail("--instance needs a provider instance id");
  const change = values.instance !== undefined || flags.off;
  if (!values.project) {
    if (change) fail("project instance requires --project <id|title|path> to set or clear a default");
    return { ok: true, defaults: projectDefaultInstances() };
  }
  if (!values.bot) fail("project instance requires --bot <id> with --project (to look the project up in T3)");
  const worker = workerFor(values.bot);
  await worker.connect();
  const project = await findProject(worker, values.project);
  if (!project?.id) fail(`project instance: no project "${values.project}" (use its id, title or folder; \`projects\` lists them)`);
  const named = { projectId: project.id, projectTitle: project.title };
  if (!change) return { ok: true, ...named, instance: projectDefaultInstance(project.id) };
  return { ok: true, ...named, instance: setProjectDefaultInstance(project.id, flags.off ? null : values.instance.trim()) };
}
