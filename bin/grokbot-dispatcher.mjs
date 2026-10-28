#!/usr/bin/env node
import { parseArgv } from "../lib/cli/parse-args.js";
import { commandHelp } from "../lib/cli/help.js";
import { printJson, fail, KNOWN_ERROR_CODES } from "../lib/cli/output.js";
import { redactSecrets } from "../lib/redact.js";
import { ensureWatcherRunning } from "../lib/watcher/supervisor.js";
import { COMMANDS, WATCHER_COMMANDS } from "../lib/cli/commands/index.js";

async function main() {
  let parsed;
  try {
    parsed = parseArgv(process.argv.slice(2));
  } catch (e) {
    fail(e.message);
  }

  if (parsed.flags.help || parsed.positional.length === 0) {
    printJson({ ok: true, help: commandHelp() });
    return;
  }

  const cmd = parsed.positional[0];

  if (parsed.lists.attach && cmd !== "launch" && cmd !== "send") fail("--attach works with launch and send only");

  if (WATCHER_COMMANDS.has(cmd)) ensureWatcherRunning();

  try {
    const run = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : null;
    if (!run) fail(`Unknown command "${cmd}"`, 1, { help: commandHelp() });
    const out = await run(parsed, cmd);
    if (out !== undefined) printJson(out);
  } catch (e) {
    // A launch that failed after grokbot-dispatcher prepared a worktree: name it and how to retry into it.
    const prepared = e?.preparedWorktree ?? {};
    if (e?.code === "t3-auth") {
      fail(e, 1, { code: "auth-required", ...prepared });
    }
    const known = KNOWN_ERROR_CODES.has(e?.code);
    fail(e, 1, {
      ...(known ? { code: e.code } : {}),
      ...(known && typeof e.hint === "string" ? { hint: redactSecrets(e.hint) } : {}),
      ...(known && typeof e.worktreePath === "string" ? { worktreePath: e.worktreePath } : {}),
      ...prepared,
    });
  }
}

main();
