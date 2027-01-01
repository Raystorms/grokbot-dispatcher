#!/usr/bin/env node
import { parseArgv } from "../lib/cli/parse-args.js";
import { printJson, fail } from "../lib/cli/output.js";
import { failureFields, HELP_HINT } from "../lib/cli/failure.js";
import { runCommand } from "../lib/cli/run-command.js";
import { argsCutByCmd, cutArgsError, promptWarning, resolvePromptInput, takeShimEnv } from "../lib/cli/prompt-input.js";

async function main() {
  const argv = process.argv.slice(2);
  // grokbot-dispatcher.cmd on Windows: cmd.exe cut a multi-line argument to its first line. Refused, before anything.
  const shim = takeShimEnv();
  if (argsCutByCmd(shim, argv)) {
    const e = cutArgsError();
    fail(e, 1, failureFields(e));
  }
  let parsed;
  try {
    parsed = parseArgv(argv);
  } catch (e) {
    fail(e.message);
  }

  // `help <command>` / `--help <command>`: that command's help alone, as plain text (no JSON to unescape).
  const asksHelp = parsed.positional[0] === "help";
  if (parsed.flags.help || asksHelp || parsed.positional.length === 0) {
    const topic = parsed.positional[asksHelp ? 1 : 0];
    // One command's help is read from its own module; the whole help is put together from every command's module,
    // so lib/cli/help.js is loaded only for that (and for a topic its module can't answer: the whole help says why).
    const { ownCommandHelp } = await import("../lib/cli/help-entry.js");
    let text = topic ? await ownCommandHelp(topic) : null;
    if (text === null) {
      const { commandHelp, commandHelpFor } = await import("../lib/cli/help.js");
      if (!topic) {
        printJson({ ok: true, help: commandHelp() });
        return;
      }
      text = commandHelpFor(topic);
    }
    if (!text) fail(`No help for "${topic}": it is not a command`, 1, { hint: HELP_HINT });
    process.stdout.write(`${text}\n`);
    return;
  }

  try {
    // `--prompt -`: read from stdin before the command runs.
    const promptFrom = resolvePromptInput(parsed);
    const out = await runCommand(parsed);
    const warning = promptWarning({ from: promptFrom, prompt: parsed.values.prompt, shim: shim.shim });
    if (warning && out && typeof out === "object") out.warnings = [...(Array.isArray(out.warnings) ? out.warnings : []), warning];
    if (out !== undefined) printJson(out);
    // A command that reports its own failure in its JSON (batch, a step failed) still exits 1; `compute run` exits as
    // the command it ran did.
    if (out?.ok === false) process.exitCode = Number.isInteger(out.exitCode) && out.exitCode !== 0 ? out.exitCode : 1;
  } catch (e) {
    fail(e, 1, failureFields(e));
  }
}

main();
