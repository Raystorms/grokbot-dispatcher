import { fail, KNOWN_ERROR_CODES } from "./output.js";
import { redactSecrets } from "../redact.js";
import { COMMAND_MODULES, WATCHER_COMMANDS } from "./commands/index.js";
import { applyBotFlags, checkBotFlags } from "./bot-flags.js";

export const HELP_HINT = 'Run "grokbot-dispatcher --help" for every command, or "grokbot-dispatcher help <command>" for one.';

/** Commands whose `--dry-run` checks everything read-only without mutating state or starting the watcher. */
const DRY_RUN_COMMANDS = new Set(["launch", "next", "batch"]);
/** The commands that take `--attach` (next passes it to the launch of the next thread). */
export const ATTACH_COMMANDS = new Set(["launch", "next", "send"]);
export const ATTACH_ONLY = "--attach works with launch, next and send only";
export const isDryRunCommand = (parsed, cmd = parsed?.positional?.[0]) => Boolean(parsed?.flags?.["dry-run"] && DRY_RUN_COMMANDS.has(cmd));

/**
 * Run one parsed command line (`parseArgv`) the way the CLI does: its checks (`--attach` only where it works, a known
 * command, `--bot` / `--bot-name` through checkBotFlags), the thread store's one-time moves, the watcher for the
 * commands that start it, then the command. Resolves to the command's JSON object (undefined when it printed nothing
 * itself); a refusal throws, or calls `fail` (which throws instead of exiting inside `captureFailures`).
 * `deps` replace the steps around the command (tests): commands (name -> `run`, taken as loaded),
 * ensureThreadStore, ensureWatcherRunning.
 * A step's module is loaded only for a command that runs the step, like each command's own (commands/index.js): a
 * hook event loads neither the thread store nor the watcher's supervisor. The checks come first and load nothing.
 * Then all of it is loaded at once, before anything is written (`--bot-name` included) or started: a module that
 * can't be loaded fails the command there, and the modules of one command are read from the install's files at one
 * moment.
 */
export async function runCommand(parsed, deps = {}) {
  const cmd = parsed.positional[0];
  if (parsed.lists.attach && !ATTACH_COMMANDS.has(cmd)) fail(ATTACH_ONLY);
  if (!Object.hasOwn(deps.commands ?? COMMAND_MODULES, cmd)) fail(`Unknown command "${cmd}"`, 1, { hint: HELP_HINT });
  // Before anything is loaded or the watcher starts: a bot still passing its old name is told how to move to its ID.
  checkBotFlags(parsed);
  const dryRun = isDryRunCommand(parsed, cmd);
  const [run, ensureThreadStore, ensureWatcherRunning] = await Promise.all([
    deps.commands ? deps.commands[cmd] : COMMAND_MODULES[cmd]().then((module) => module.run),
    // The first command of a new version moves what older ones kept in their own thread files into the thread store
    // (a no-op after). Not a hook event's (runs on every event) and not a dry run's (writes nothing).
    !dryRun && needsThreadStore(cmd) ? (deps.ensureThreadStore ?? loadEnsureThreadStore()) : null,
    !dryRun && WATCHER_COMMANDS.has(cmd) ? (deps.ensureWatcherRunning ?? loadEnsureWatcherRunning()) : null,
  ]);
  if (!dryRun) applyBotFlags(parsed);
  ensureThreadStore?.();
  ensureWatcherRunning?.();
  return run(parsed, cmd);
}

const needsThreadStore = (cmd) => cmd !== "hook";

async function loadEnsureThreadStore() {
  const { ensureThreadStore } = await import("../state/thread-store-migrate.js");
  return ensureThreadStore;
}

async function loadEnsureWatcherRunning() {
  const { ensureWatcherRunning } = await import("../watcher/supervisor.js");
  return ensureWatcherRunning;
}

/**
 * Load now what running the commands `names` would load later (unknown names are skipped): each one's module, and
 * the thread store and the watcher's supervisor when one of them uses it, as runCommand would. For a process that
 * runs several commands (`batch`): one of them may replace this install's files (`sync`, `merge --sync`), and a
 * module loaded after that would be the new code next to the old code already loaded. That holds only while no
 * module a batch can run loads another when it runs (`test/cli-dispatch.test.js` checks it).
 * Never rejects. Resolves to the commands that couldn't be loaded, `{ [name]: Error }` (one whose thread store or
 * supervisor couldn't be, too): the caller fails those instead of running them, since running one would try the
 * load again, late.
 * `deps` replace what is loaded (tests): modules (name -> loader), loadEnsureThreadStore, loadEnsureWatcherRunning.
 */
export async function preloadCommands(names, deps = {}) {
  const modules = deps.modules ?? COMMAND_MODULES;
  const known = [...new Set(names)].filter((name) => Object.hasOwn(modules, name));
  const errorOf = (load) => Promise.resolve().then(load).then(() => null, (e) => (e instanceof Error ? e : new Error(String(e))));
  const [storeError, watcherError, ...errors] = await Promise.all([
    known.some(needsThreadStore) ? errorOf(deps.loadEnsureThreadStore ?? loadEnsureThreadStore) : null,
    known.some((name) => WATCHER_COMMANDS.has(name)) ? errorOf(deps.loadEnsureWatcherRunning ?? loadEnsureWatcherRunning) : null,
    ...known.map((name) => errorOf(modules[name])),
  ]);
  const failed = {};
  for (const [i, name] of known.entries()) {
    const error = errors[i] ?? (needsThreadStore(name) ? storeError : null) ?? (WATCHER_COMMANDS.has(name) ? watcherError : null);
    if (error) failed[name] = error;
  }
  return failed;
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
