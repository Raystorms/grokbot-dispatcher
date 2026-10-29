#!/usr/bin/env node
import { parseArgv } from "../lib/cli/parse-args.js";
import { commandHelp } from "../lib/cli/help.js";
import { printJson, fail, KNOWN_ERROR_CODES } from "../lib/cli/output.js";
import { redactSecrets } from "../lib/redact.js";
import { ensureWatcherRunning } from "../lib/watcher/supervisor.js";
import { COMMANDS, WATCHER_COMMANDS } from "../lib/cli/commands/index.js";
import { applyBotFlags } from "../lib/cli/bot-flags.js";
import { ensureThreadStore } from "../lib/state/thread-store.js";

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

  try {
    const run = Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : null;
    if (!run) fail(`Unknown command "${cmd}"`, 1, { help: commandHelp() });
    // Before the watcher starts: a bot still passing its old name is told how to move to its ID first.
    applyBotFlags(parsed);
    // The first command of a new version moves what older ones kept in their own thread files into the thread store
    // (a no-op after). Not a hook event's: it runs on every event and never reads threads.
    if (cmd !== "hook") ensureThreadStore();
    if (WATCHER_COMMANDS.has(cmd)) ensureWatcherRunning();
    const out = await run(parsed, cmd);
    if (out !== undefined) printJson(out);
  } catch (e) {
    // A launch that failed after grokbot-dispatcher prepared a worktree: name it and how to retry into it.
    const prepared = e?.preparedWorktree ?? {};
    const known = KNOWN_ERROR_CODES.has(e?.code);
    fail(e, 1, {
      ...(known ? { code: e.code } : {}),
      ...(known && typeof e.hint === "string" ? { hint: redactSecrets(e.hint) } : {}),
      ...(known && typeof e.worktreePath === "string" ? { worktreePath: e.worktreePath } : {}),
      // A refusal's own fields (gate's checks, sync's holders), JSON the command built; never free text from elsewhere.
      ...(known && e.details && typeof e.details === "object" && !Array.isArray(e.details) ? e.details : {}),
      ...prepared,
    });
  }
}

main();
