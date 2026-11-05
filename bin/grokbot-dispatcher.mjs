#!/usr/bin/env node
import { parseArgv } from "../lib/cli/parse-args.js";
import { commandHelp, commandHelpFor } from "../lib/cli/help.js";
import { printJson, fail } from "../lib/cli/output.js";
import { failureFields, HELP_HINT, runCommand } from "../lib/cli/run-command.js";

async function main() {
  let parsed;
  try {
    parsed = parseArgv(process.argv.slice(2));
  } catch (e) {
    fail(e.message);
  }

  // `help <command>` / `--help <command>`: that command's help alone, as plain text (no JSON to unescape).
  const asksHelp = parsed.positional[0] === "help";
  if (parsed.flags.help || asksHelp || parsed.positional.length === 0) {
    const topic = parsed.positional[asksHelp ? 1 : 0];
    if (!topic) {
      printJson({ ok: true, help: commandHelp() });
      return;
    }
    const text = commandHelpFor(topic);
    if (!text) fail(`No help for "${topic}": it is not a command`, 1, { hint: HELP_HINT });
    process.stdout.write(`${text}\n`);
    return;
  }

  try {
    const out = await runCommand(parsed);
    if (out !== undefined) printJson(out);
    // A command that reports its own failure in its JSON (batch, a step failed) still exits 1.
    if (out?.ok === false) process.exitCode = 1;
  } catch (e) {
    fail(e, 1, failureFields(e));
  }
}

main();
