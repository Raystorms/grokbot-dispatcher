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
]);

export function parseArgv(argv) {
  const args = [...argv];
  const positional = [];
  const flags = {};
  const values = {};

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
      values[key.slice(2, eq)] = key.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for ${key}`);
    }
    values[key.slice(2)] = next;
    i++;
  }

  return { positional, flags, values };
}

export function commandHelp() {
  return `t3bot — T3 Code helper for bots (orchestration protocol 2)

Commands:
  auth --bot <name>
  projects
  project add --bot <name> --path <absolute folder> [--title <text>]
  threads [--bot <name>]
  thread <id>
  launch --bot <name> --project <id|title|path> --instance <id> --model <id>
         --title <text> (--prompt <text> | --prompt-file <path>)
         [--effort <id>] [--runtime <mode>] [--allow-full-access]
         [--local | --worktree] [--branch <name>] [--repo-path <path>]
         [--wait] [--timeout <sec>]
  send --bot <name> --thread <id> (--prompt <text> | --prompt-file <path>)
       [--wait] [--timeout <sec>] [--any-thread]
  compact --bot <name> --thread <id> [--any-thread] [--wait] [--timeout <sec>]
  interrupt --bot <name> --thread <id> [--any-thread]
  stop --bot <name> --thread <id> [--any-thread]
  worktree --bot <name> --repo-path <path> [--branch <name>] [--explain]
  usage
  watch [--status | --stop] [--dry-run]
  notify set --bot <name> [--header <name>]   (paste URL, then key, at the prompt)
  notify list
  notify remove --bot <name>
  notify test --bot <name> [--thread <id>] [--dry-run]

Global: --help
The thread watcher (wakes bots via their routine webhook) starts on demand from
projects, threads, thread, launch, send, compact, interrupt, stop.`;
}
