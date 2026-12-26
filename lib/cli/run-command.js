import { fail } from "./output.js";
import { ATTACH_COMMANDS, ATTACH_ONLY, HELP_HINT } from "./failure.js";
import { COMMAND_MODULES, WATCHER_COMMANDS } from "./commands/index.js";
import { applyBotFlags, checkBotFlags } from "./bot-flags.js";

/** Commands whose `--dry-run` checks everything read-only without mutating state or starting the watcher. */
const DRY_RUN_COMMANDS = new Set(["launch", "next", "send", "model", "batch", "update"]);
const isDryRunCommand = (parsed, cmd = parsed?.positional?.[0]) => Boolean(parsed?.flags?.["dry-run"] && DRY_RUN_COMMANDS.has(cmd));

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

/** Every backend's code (lib/backend/index.js loads each one on first use). */
async function loadEveryBackend() {
  const { loadBackends } = await import("../backend/index.js");
  await loadBackends();
}

/**
 * Load now what running the commands `names` would load later (unknown names are skipped): each one's module, and
 * the thread store, every backend and the watcher's supervisor when one of them uses it, as runCommand would (a
 * command loads a backend on first use; every command but a hook event may, so the batch has them all). For a
 * process that runs several commands (`batch`): one of them may replace this install's files (`sync`, `merge --sync`), and a
 * module loaded after that would be the new code next to the old code already loaded. That holds only while no
 * module a batch can run loads another when it runs (`test/cli-dispatch.test.js` checks it).
 * Never rejects. Resolves to the commands that couldn't be loaded, `{ [name]: Error }` (one whose thread store,
 * backends or supervisor couldn't be, too): the caller fails those instead of running them, since running one would
 * try the load again, late.
 * `deps` replace what is loaded (tests): modules (name -> loader), loadEnsureThreadStore, loadBackends, loadEnsureWatcherRunning.
 */
export async function preloadCommands(names, deps = {}) {
  const modules = deps.modules ?? COMMAND_MODULES;
  const known = [...new Set(names)].filter((name) => Object.hasOwn(modules, name));
  const errorOf = (load) => Promise.resolve().then(load).then(() => null, (e) => (e instanceof Error ? e : new Error(String(e))));
  const [storeError, backendsError, watcherError, ...errors] = await Promise.all([
    known.some(needsThreadStore) ? errorOf(deps.loadEnsureThreadStore ?? loadEnsureThreadStore) : null,
    known.some(needsThreadStore) ? errorOf(deps.loadBackends ?? loadEveryBackend) : null,
    known.some((name) => WATCHER_COMMANDS.has(name)) ? errorOf(deps.loadEnsureWatcherRunning ?? loadEnsureWatcherRunning) : null,
    ...known.map((name) => errorOf(modules[name])),
  ]);
  const failed = {};
  for (const [i, name] of known.entries()) {
    const error = errors[i] ?? (needsThreadStore(name) ? (storeError ?? backendsError) : null) ?? (WATCHER_COMMANDS.has(name) ? watcherError : null);
    if (error) failed[name] = error;
  }
  return failed;
}

