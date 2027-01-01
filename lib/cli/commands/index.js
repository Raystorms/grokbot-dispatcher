/**
 * Command name -> its module, loaded only when that command runs: a command pays for its own imports, not for
 * every command's (`hook`, which a CLI runs on every hook event, loads a handful of files instead of the whole CLI).
 * Several names may share a module (`settle`, `unsettle`, …): its `run(parsed, cmd)` is told which one it is.
 * A module exports `run(parsed, cmd, deps)` and `help`, its entry in --help; lib/cli/help.js lists the entries in the
 * order of each module's first row here, so a row's place is its command's place in the help.
 */
export const COMMAND_MODULES = {
  auth: () => import("./auth.js"),
  projects: () => import("./projects.js"),
  project: () => import("./project.js"),
  threads: () => import("./threads.js"),
  thread: () => import("./thread.js"),
  sessions: () => import("./sessions.js"),
  store: () => import("./store.js"),
  read: () => import("./read.js"),
  launch: () => import("./launch.js"),
  send: () => import("./send.js"),
  compact: () => import("./compact.js"),
  interrupt: () => import("./interrupt.js"),
  stop: () => import("./stop.js"),
  answer: () => import("./answer.js"),
  approve: () => import("./approve.js"),
  model: () => import("./model.js"),
  settle: () => import("./settle.js"),
  unsettle: () => import("./settle.js"),
  archive: () => import("./settle.js"),
  unarchive: () => import("./settle.js"),
  snooze: () => import("./snooze.js"),
  unsnooze: () => import("./snooze.js"),
  rename: () => import("./rename.js"),
  claim: () => import("./claim.js"),
  fork: () => import("./fork.js"),
  group: () => import("./group.js"),
  "keep-open": () => import("./keep-open.js"),
  "pause-at": () => import("./pause-at.js"),
  "auto-resume": () => import("./auto-resume.js"),
  takeover: () => import("./takeover.js"),
  handback: () => import("./takeover.js"),
  worktree: () => import("./worktree.js"),
  compute: () => import("./compute.js"),
  verify: () => import("./verify.js"),
  gate: () => import("./gate.js"),
  sync: () => import("./sync.js"),
  merge: () => import("./merge.js"),
  "pr-status": () => import("./pr-status.js"),
  "merge-when-green": () => import("./merge-when-green.js"),
  next: () => import("./next.js"),
  batch: () => import("./batch.js"),
  usage: () => import("./usage.js"),
  pick: () => import("./pick.js"),
  hook: () => import("./hook.js"),
  harness: () => import("./harness.js"),
  watch: () => import("./watch.js"),
  doctor: () => import("./doctor.js"),
  update: () => import("./update.js"),
  notify: () => import("./notify.js"),
  setup: () => import("./setup.js"),
  bot: () => import("./bot.js"),
};

/**
 * Every CLI command: `run(parsed, cmd)` resolves to the one JSON object to print, or undefined when the
 * command prints nothing itself (`watch --run`). A command that fails rejects (it throws or calls `fail`).
 * Whatever else it is called with (a command's `deps`, in tests) goes to the module's `run` as it is.
 */
export const COMMANDS = Object.fromEntries(
  Object.entries(COMMAND_MODULES).map(([name, load]) => [name, async (...args) => (await load()).run(...args)]),
);

/** Commands that lazily start the thread watcher (at login only with `watch --login on`, lib/watcher/login-start.js). */
export const WATCHER_COMMANDS = new Set([
  "projects",
  "threads",
  "thread",
  "sessions",
  "launch",
  "send",
  "compact",
  "interrupt",
  "stop",
  "read",
  "settle",
  "unsettle",
  "answer",
  "approve",
  "model",
  "fork",
  "rename",
  "claim",
  "archive",
  "unarchive",
  "snooze",
  "unsnooze",
  "takeover",
  "handback",
  "auto-resume",
  "keep-open",
  "pause-at",
  "merge-when-green",
  "next",
]);
