import * as answer from "./answer.js";
import * as approve from "./approve.js";
import * as auth from "./auth.js";
import * as batch from "./batch.js";
import * as autoResume from "./auto-resume.js";
import * as bot from "./bot.js";
import * as compact from "./compact.js";
import * as doctor from "./doctor.js";
import * as fork from "./fork.js";
import * as gate from "./gate.js";
import * as group from "./group.js";
import * as hook from "./hook.js";
import * as interrupt from "./interrupt.js";
import * as launch from "./launch.js";
import * as merge from "./merge.js";
import * as mergeWhenGreen from "./merge-when-green.js";
import * as model from "./model.js";
import * as next from "./next.js";
import * as notify from "./notify.js";
import * as project from "./project.js";
import * as prStatus from "./pr-status.js";
import * as projects from "./projects.js";
import * as read from "./read.js";
import * as rename from "./rename.js";
import * as send from "./send.js";
import * as sessions from "./sessions.js";
import * as settle from "./settle.js";
import * as setup from "./setup.js";
import * as stop from "./stop.js";
import * as store from "./store.js";
import * as sync from "./sync.js";
import * as takeover from "./takeover.js";
import * as thread from "./thread.js";
import * as threads from "./threads.js";
import * as usage from "./usage.js";
import * as watch from "./watch.js";
import * as worktree from "./worktree.js";

/**
 * Every CLI command: `run(parsed, cmd)` returns the one JSON object to print, or undefined when the
 * command prints nothing itself (`watch --run`). A command that fails throws or calls `fail`.
 */
export const COMMANDS = {
  watch: watch.run,
  doctor: doctor.run,
  notify: notify.run,
  setup: setup.run,
  auth: auth.run,
  projects: projects.run,
  project: project.run,
  threads: threads.run,
  thread: thread.run,
  sessions: sessions.run,
  store: store.run,
  worktree: worktree.run,
  launch: launch.run,
  compact: compact.run,
  send: send.run,
  interrupt: interrupt.run,
  stop: stop.run,
  read: read.run,
  takeover: takeover.run,
  handback: takeover.run,
  "auto-resume": autoResume.run,
  group: group.run,
  settle: settle.run,
  unsettle: settle.run,
  archive: settle.run,
  unarchive: settle.run,
  rename: rename.run,
  fork: fork.run,
  model: model.run,
  answer: answer.run,
  approve: approve.run,
  usage: usage.run,
  hook: hook.run,
  bot: bot.run,
  gate: gate.run,
  sync: sync.run,
  merge: merge.run,
  "pr-status": prStatus.run,
  "merge-when-green": mergeWhenGreen.run,
  next: next.run,
  batch: batch.run,
};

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
  "archive",
  "unarchive",
  "takeover",
  "handback",
  "auto-resume",
  "merge-when-green",
  "next",
]);
