import { fail, KNOWN_ERROR_CODES } from "./output.js";
import { redactSecrets } from "../redact.js";
import { COMMANDS, WATCHER_COMMANDS } from "./commands/index.js";
import { applyBotFlags } from "./bot-flags.js";

export const HELP_HINT = 'Run "grokbot-dispatcher --help" for every command, or "grokbot-dispatcher help <command>" for one.';

/**
 * Run one parsed command line (`parseArgv`) the way the CLI does: its checks (`--attach` only where it works, a known
 * command, `--bot` / `--bot-name` through applyBotFlags), the thread store's one-time moves, the watcher for the
 * commands that start it, then the command. Resolves to the command's JSON object (undefined when it printed nothing
 * itself); a refusal throws, or calls `fail` (which throws instead of exiting inside `captureFailures`).
 * `deps` replace the steps around the command (tests): commands, ensureThreadStore, ensureWatcherRunning.
 * A step's module is loaded only when the step runs, like each command's (commands/index.js): a hook event
 * loads neither the thread store nor the watcher's supervisor.
 */
export async function runCommand(parsed, deps = {}) {
  const cmd = parsed.positional[0];
  if (parsed.lists.attach && cmd !== "launch" && cmd !== "send") fail("--attach works with launch and send only");
  const commands = deps.commands ?? COMMANDS;
  const run = Object.hasOwn(commands, cmd) ? commands[cmd] : null;
  if (!run) fail(`Unknown command "${cmd}"`, 1, { hint: HELP_HINT });
  // Before the watcher starts: a bot still passing its old name is told how to move to its ID first.
  applyBotFlags(parsed);
  // The first command of a new version moves what older ones kept in their own thread files into the thread store
  // (a no-op after). Not a hook event's: it runs on every event and never reads threads.
  if (cmd !== "hook") (deps.ensureThreadStore ?? (await import("../state/thread-store.js")).ensureThreadStore)();
  if (WATCHER_COMMANDS.has(cmd)) (deps.ensureWatcherRunning ?? (await import("../watcher/supervisor.js")).ensureWatcherRunning)();
  return run(parsed, cmd);
}

/**
 * The fields a failed command's JSON carries besides `ok: false` and its redacted `error`: a known `code`, its `hint`,
 * `worktreePath` and `details` (a refusal's own JSON: gate's checks, sync's holders), and a launch's prepared worktree.
 */
export function failureFields(e) {
  // A launch that failed after grokbot-dispatcher prepared a worktree: name it and how to retry into it.
  const prepared = e?.preparedWorktree ?? {};
  const known = KNOWN_ERROR_CODES.has(e?.code);
  return {
    ...(known ? { code: e.code } : {}),
    ...(known && typeof e.hint === "string" ? { hint: redactSecrets(e.hint) } : {}),
    ...(known && typeof e.worktreePath === "string" ? { worktreePath: e.worktreePath } : {}),
    // A refusal's own fields, JSON the command built; never free text from elsewhere.
    ...(known && e.details && typeof e.details === "object" && !Array.isArray(e.details) ? e.details : {}),
    ...prepared,
  };
}
