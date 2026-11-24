/**
 * The CLI's --help text (flags as lib/cli/parse-args.js reads them). Each command's entry is its module's `help`
 * export; this file only puts them together: the preamble, the entries, then the notes.
 */
import { COMMAND_MODULES } from "./commands/index.js";
import { redactSecrets } from "../redact.js";

/**
 * Each command module's entry once, in the order of its first row in COMMAND_MODULES: the order of the "Commands:"
 * section. Loaded here, all of them, so commandHelp() stays synchronous; bin/ loads this file only to print help.
 * A command whose module fails to load gets a one-line entry saying so, rather than taking the whole help down or
 * reading as no command at all: help is where a failing command points (the structure test holds every module to loading).
 */
const ENTRIES = await (async () => {
  const rows = await Promise.all(Object.entries(COMMAND_MODULES).map(([name, load]) => load().then((module) => ({ name, module }), (error) => ({ name, failed: true, error }))));
  const seen = new Set();
  const entries = [];
  let broken = null; // the last entry of commands that failed, so neighbours failing alike (a shared module) share it
  for (const row of rows) {
    const why = row.failed
      ? `could not be loaded: ${redactSecrets(row.error?.message ?? String(row.error)).split("\n")[0]}`
      : typeof row.module?.help === "string"
        ? null
        : "no help";
    if (why) {
      if (broken?.why === why) broken.names.push(row.name);
      else entries.push((broken = { names: [row.name], why }));
      continue;
    }
    broken = null;
    if (seen.has(row.module)) continue;
    seen.add(row.module);
    entries.push(row.module.help);
  }
  return entries.map((entry) => (typeof entry === "string" ? entry : `${entry.names.join(" | ")}   (${entry.why})`));
})();

const PREAMBLE = `grokbot-dispatcher — T3 Code helper for bots (orchestration protocol 2)

A thread <id> may be the full id or the start of its own id (after the last ":"), e.g. f00dcafe.

--bot <id> is the bot's Grok Bot agent ID (a UUID; it never changes, and it is not a secret).
--bot-name <name> (with --bot, on any command) keeps the bot's display name, used in thread
titles ("<name> · <title>"), the threads/sessions output and the setup page; launch and fork
need one, given once. A rename is the same flag with the new name.

Commands:`;

const NOTES = `--attach <path> (launch, send; repeat it for several files) gives the turn real attachments, the
way T3's app does: images up to 10 MiB (80 MiB together), other files up to 50 MiB, at most 100.
A missing path or a file T3 refuses fails the command before the turn starts.

Backends: t3 (default) runs threads in T3 Code; claude runs each thread as a Claude Code
background session (GROKBOT_DISPATCHER_BACKEND=claude; launch then needs no --project or
--instance). Open one with \`claude agents\`, or \`claude attach <id>\` as launch prints it.
codex runs each thread in the Codex CLI's app-server daemon (GROKBOT_DISPATCHER_BACKEND=codex;
no --project or --instance either); open one with \`codex resume --remote\` as launch prints it.

Thread commands other than read act only on the bot's own threads (the ones it started,
kept in the thread store: threads.active.json and threads.settled.json in the data folder,
~/.grokbot-dispatcher by default) unless --any-thread is passed.

Global: --help, or help <command> (--help <command>) for one command's help as plain text.
The thread watcher (wakes bots via their routine webhook) starts on demand from
the thread commands (projects, threads, thread, read, launch, send, ...).`;

/** An entry under "Commands:": each of its lines two spaces in. */
const indented = (entry) => entry.replace(/^/gm, "  ");

export function commandHelp() {
  return `${PREAMBLE}\n${ENTRIES.map(indented).join("\n")}\n\n${NOTES}`;
}

/** A "Commands:" line that starts a command's entry: `  name ...` or `  a | b ...`; continuation lines are indented further. */
const ENTRY_RE = /^ {2}([a-z][a-z-]*(?: \| [a-z][a-z-]*)*)(?:\s|$)/;

/**
 * The help of one command, as plain text: every entry of the "Commands:" section it heads (a command may have several,
 * `notify set`, `notify list` …). Null when the help has no such command.
 */
export function commandHelpFor(name, text = commandHelp()) {
  const want = String(name ?? "").trim().toLowerCase();
  if (!want) return null;
  const lines = text.split("\n");
  const blocks = [];
  let current = null;
  for (const line of lines.slice(lines.indexOf("Commands:") + 1)) {
    // The section ends at its first blank line.
    if (line.trim() === "") break;
    const m = ENTRY_RE.exec(line);
    if (m) {
      current = m[1].split(" | ").includes(want) ? [] : null;
      if (current) blocks.push(current);
    }
    current?.push(line.replace(/^ {2}/, ""));
  }
  return blocks.length ? blocks.map((b) => b.join("\n")).join("\n") : null;
}
