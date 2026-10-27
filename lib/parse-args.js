/**
 * Minimal argv parser for fixed subcommands (PowerShell-friendly, no deps).
 */

const BOOL_FLAGS = new Set([
  "--local",
  "--worktree",
  "--allow-full-access",
  "--help",
  "--wait",
  "--any-thread",
  "--explain",
  "--dry-run",
  "--status",
  "--stop",
  "--run",
  "--all",
  "--steps",
  "--skip-lfs",
  "--off",
  "--open",
  "--gui",
]);

/** Options that may be given several times; they collect into `lists` instead of `values`. */
const REPEATABLE = new Set(["attach"]);

export function parseArgv(argv) {
  const args = [...argv];
  const positional = [];
  const flags = {};
  const values = {};
  const lists = {};
  const setValue = (name, value) => {
    if (REPEATABLE.has(name)) (lists[name] ??= []).push(value);
    else values[name] = value;
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const key = token;
    if (BOOL_FLAGS.has(key)) {
      flags[key.slice(2)] = true;
      continue;
    }
    const eq = key.indexOf("=");
    if (eq !== -1) {
      setValue(key.slice(2, eq), key.slice(eq + 1));
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for ${key}`);
    }
    setValue(key.slice(2), next);
    i++;
  }

  return { positional, flags, values, lists };
}

export function commandHelp() {
  return `grokbot-dispatcher — T3 Code helper for bots (orchestration protocol 2)

A thread <id> may be the full id or the start of its own id (after the last ":"), e.g. f00dcafe.

Commands:
  auth [--bot <name>]               (the one T3 API key all bots share)
  projects
  project add --bot <name> --path <absolute folder> [--title <text>]
  threads [--bot <name>]
  thread <id>                       (full snapshot, ~170 KB; prefer read)
  read <id> --bot <name> [--last <n> | --all] [--steps]
       New user/assistant messages since this bot's last read, plus status and
       anything waiting on an answer (approvals with a risk hint), awaiting
       (plan-ready / asked-you), limit and pause. Works on any thread; changes nothing in T3.
  launch --bot <name> --project <id|title|path> --instance <id> --model <id>
         --title <text> (--prompt <text> | --prompt-file <path>)
         [--effort <id>] [--runtime <mode>] [--allow-full-access]
         [--local | --worktree] [--branch <name>] [--repo-path <path>]
         [--skip-lfs] [--attach <path>]... [--wait] [--timeout <sec>]
         [--pause-at <percent|off>]   (wrap up, compact and resume after reset
                                       when usage left drops below it)
  send --bot <name> --thread <id> (--prompt <text> | --prompt-file <path>)
       [--attach <path>]... [--wait] [--timeout <sec>] [--any-thread]
       Reports landed: started | steered | queued | held | stuck.
  compact --bot <name> --thread <id> [--any-thread] [--wait] [--timeout <sec>]
  interrupt --bot <name> --thread <id> [--any-thread]
  stop --bot <name> --thread <id> [--any-thread]
  answer --bot <name> --thread <id> (--answer <text> | --answers <json>)
         [--request <id>] [--any-thread]      (reply to a question)
  approve --bot <name> --thread <id> --decision <accept|acceptForSession|
          acceptAlways|decline|cancel> [--request <id>] [--any-thread]
  model --bot <name> --thread <id> --model <id> [--instance <id>]
        [--effort <id>] [--any-thread]        (between turns only)
  settle | unsettle --bot <name> --thread <id> [--any-thread]
  archive | unarchive --bot <name> --thread <id> [--any-thread]
  rename --bot <name> --thread <id> --title <text> [--any-thread]
  fork --bot <name> --thread <id> [--title <text>] [--from-run <runId>] [--any-thread]
  auto-resume --bot <name> --thread <id> [--off] [--any-thread]
       On by default: a thread stopped by a usage limit is resumed by T3 when the limit
       resets (the watcher arms it). --off opts the thread out, for later limit stops too;
       without --off it is back in (and armed now if it is stopped).
  takeover --bot <name> --thread <id> [--any-thread]
       The user has the thread (after a "user-stepped-in" wake): notifications stay held.
  handback --bot <name> --thread <id> [--any-thread]
       The bot has it again: notifications resume from the current state, nothing replayed.
  worktree --bot <name> --repo-path <path> [--branch <name>] [--skip-lfs] [--explain]
  usage
  watch [--status | --stop] [--dry-run]
  notify set --bot <name> [--header <name>]   (paste URL, then key, at the prompt)
  notify set --gui --bot <name> [--header <name>] [--open] [--timeout <min>]
                                              (same as setup ui)
  notify list
  notify user --name <your name>              (shown as "<name> stepped in")
  notify pause-at --bot <name> (--percent <1-99> | --off)
                                              (default --pause-at for the bot's threads)
  notify remove --bot <name>
  notify test --bot <name> [--thread <id>] [--dry-run]
  setup ui [--bot <name>] [--header <name>] [--open] [--timeout <min>]
       Start a local setup page (127.0.0.1 only) and return at once with a one-time link
       (valid 10 minutes, single use) for the user to paste the webhook URL and key into.
       Opens the browser only with --open (never over SSH). The page stops after a save,
       2 minutes idle, or 30 minutes (--timeout, 1-120). The key is never printed.
  setup ui --stop                             (stop the setup page)

--attach <path> (launch, send; repeat it for several files) gives the turn real attachments, the
way T3's app does: images up to 10 MiB (80 MiB together), other files up to 50 MiB, at most 100.
A missing path or a file T3 refuses fails the command before the turn starts.

Thread commands other than read act only on the bot's own threads
(<bot>.threads.json in the data folder, ~/.grokbot-dispatcher by default) unless --any-thread is passed.

Global: --help
The thread watcher (wakes bots via their routine webhook) starts on demand from
the thread commands (projects, threads, thread, read, launch, send, ...).`;
}
