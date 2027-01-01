import { codedError } from "../../coded-error.js";
import { expandHome } from "../../paths.js";
import { verify } from "../../repo/verify.js";
import { computeSettings } from "../../state/settings.js";
import { waitText } from "../wait-text.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `verify [--full] [--base <branch>] [--repo-path <path>] [--force] [--dry-run]
     Check the work in a checkout by the repository's own policy
     (.grokbot-dispatcher/verify.json): the checks its changed files call for, or with
     --full the full suite, where the repository runs it. Through this machine's compute
     queue. A check that already passed on exactly this code isn't run again (--force
     runs it). --base: the branch the work goes into. Exit 1 (verify-failed) when a
     check fails, with the end of its output and its log file.`;

/** `verify`: the repository's verification policy on a checkout (lib/repo/verify.js); a line per check goes to stderr. */
export async function run({ values, flags }, _cmd, deps = {}) {
  const say = (text) => (deps.stderr ?? process.stderr).write(text);
  const result = await verify(
    { repoPath: expandHome(values["repo-path"] ?? process.cwd()), full: flags.full, into: values.base ?? null, force: flags.force, dryRun: flags["dry-run"] },
    { settings: deps.settings ?? computeSettings(), onWait: (name, w) => say(waitText(w, name)), onStart: (name) => say(`verify: running ${name}\n`) },
    deps,
  );
  if (!result.ok) throw codedError(result.summary, "verify-failed", { details: { verify: result } });
  return result;
}
