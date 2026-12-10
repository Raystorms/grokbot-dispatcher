/**
 * One command's help (`help <command>`), from its own module alone: the full help (lib/cli/help.js) loads every
 * command's module, which one command's help doesn't need. Also how an entry sits under "Commands:" and how a
 * command's entries are found there, which the full help shares.
 */
import { COMMAND_MODULES } from "./commands/index.js";

/** An entry under "Commands:": each of its lines two spaces in. */
export const indented = (entry) => entry.replace(/^/gm, "  ");

/** A "Commands:" line that starts a command's entry: `  name ...` or `  a | b ...`; continuation lines are indented further. */
const ENTRY_RE = /^ {2}([a-z][a-z-]*(?: \| [a-z][a-z-]*)*)(?:\s|$)/;

/**
 * Every entry of the "Commands:" section of `text` that `name` heads (a command may have several, `notify set`,
 * `notify list` …), as plain text. Null when there is no such entry.
 */
export function entriesIn(name, text) {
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

/**
 * The help of the command `name` from its module alone: the same text the full help gives it (commandHelpFor), since
 * a command's entries are its module's `help`. Null when that can't be told from the module (not a command, its module
 * fails to load, or has no help entry for it): the caller then reads the full help, which says what is wrong.
 * `modules` (tests): the command table.
 */
export async function ownCommandHelp(name, modules = COMMAND_MODULES) {
  const want = String(name ?? "").trim().toLowerCase();
  if (!Object.hasOwn(modules, want)) return null;
  const module = await modules[want]().catch(() => null);
  return typeof module?.help === "string" ? entriesIn(want, `Commands:\n${indented(module.help)}`) : null;
}
