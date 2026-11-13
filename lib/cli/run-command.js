import { fail, KNOWN_ERROR_CODES } from "./output.js";
import { redactSecrets } from "../redact.js";
import { COMMAND_MODULES, COMMANDS, WATCHER_COMMANDS } from "./commands/index.js";
import { applyBotFlags } from "./bot-flags.js";

export const HELP_HINT = 'Run "grokbot-dispatcher --help" for every command, or "grokbot-dispatcher help <command>" for one.';

/**
 * Run one parsed command line (`parseArgv`) the way the CLI does: its checks (`--attach` only where it works, a known
 * command, `--bot` / `--bot-name` through applyBotFlags), the thread store's one-time moves, the watcher for the
 * commands that start it, then the command. Resolves to the command's JSON object (undefined when it printed nothing
 * itself); a refusal throws, or calls `fail` (which throws instead of exiting inside `captureFailures`).
 * `deps` replace the steps around the command (tests): commands, ensureThreadStore, ensureWatcherRunning.
 * A step's module is loaded only for a command that runs the step, like each command's own (commands/index.js): a
 * hook event loads neither the thread store nor the watcher's supervisor. All of it is loaded at once, before
 * anything is written (`--bot-name` included) or started: a module that can't be loaded fails the command there,
 * and the modules of one command are read from the install's files at one moment.
 */
export async function runCommand(parsed, deps = {}) {
  const cmd = parsed.positional[0];
  if (parsed.lists.attach && cmd !== "launch" && cmd !== "send") fail("--attach works with launch and send only");
  const commands = deps.commands ?? COMMANDS;
  const run = Object.hasOwn(commands, cmd) ? commands[cmd] : null;
  if (!run) fail(`Unknown command "${cmd}"`, 1, { hint: HELP_HINT });
  const [, ensureThreadStore, ensureWatcherRunning] = await Promise.all([
    deps.commands ? null : COMMAND_MODULES[cmd](),
    // The first command of a new version moves what older ones kept in their own thread files into the thread store
    // (a no-op after). Not a hook event's: it runs on every event and never reads threads.
    cmd === "hook" ? null : (deps.ensureThreadStore ?? loadEnsureThreadStore()),
    WATCHER_COMMANDS.has(cmd) ? (deps.ensureWatcherRunning ?? loadEnsureWatcherRunning()) : null,
  ]);
  // Before the watcher starts: a bot still passing its old name is told how to move to its ID first.
  applyBotFlags(parsed);
  ensureThreadStore?.();
  ensureWatcherRunning?.();
  return run(parsed, cmd);
}

async function loadEnsureThreadStore() {
  const { ensureThreadStore } = await import("../state/thread-store.js");
  return ensureThreadStore;
}

async function loadEnsureWatcherRunning() {
  const { ensureWatcherRunning } = await import("../watcher/supervisor.js");
  return ensureWatcherRunning;
}

/**
 * Load now what running the commands `names` would load later (unknown names are skipped): each one's module, the
 * thread store and the watcher's supervisor. For a process that runs several commands (`batch`): one of them may
 * replace this install's files (`sync`, `merge --sync`), and a module loaded after that would be the new code
 * next to the old code already loaded. That holds only while no module a batch can run loads another when it runs
 * (`test/cli-dispatch.test.js` checks it). Never rejects: a module that can't be loaded fails the command that
 * needs it, when that runs.
 */
export async function preloadCommands(names) {
  const known = [...new Set(names)].filter((name) => Object.hasOwn(COMMAND_MODULES, name));
  await Promise.allSettled([...known.map((name) => COMMAND_MODULES[name]()), loadEnsureThreadStore(), loadEnsureWatcherRunning()]);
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
