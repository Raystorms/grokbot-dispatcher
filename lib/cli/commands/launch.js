import { runLaunch } from "../launch/pipeline.js";

/**
 * `launch --bot <id> --model --title (--prompt | --prompt-file) ...` plus the options the backend needs
 * (`turns.launchOptions`; t3: --project --instance): a new thread with its first turn, titled
 * "<display name> · <title>" (the bot needs a display name: `--bot-name`, kept in bots.json). A `--instance` left out
 * is the project's default (`project instance`), else the instance of the bot's latest thread there
 * (lib/cli/default-instance.js); one given always wins. Its steps are the launch stages (lib/cli/launch/stages/),
 * run in order by lib/cli/launch/pipeline.js.
 */
export async function run(parsed, _cmd, deps = {}) {
  // What `--attach <https:// URL>` downloaded is removed as soon as the thread is made, and whatever else happens.
  const downloads = { cleanup() {} };
  try {
    return await runLaunch(parsed, downloads, deps);
  } finally {
    downloads.cleanup();
  }
}
