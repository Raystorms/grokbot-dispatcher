import { assertBotMayUseThread } from "../../backend/t3/thread-access.js";
import { updateTakeover } from "../../takeover.js";
import { botAndThread } from "../helpers.js";

/**
 * `takeover` / `handback --bot <name> --thread <id> [--any-thread]`.
 * takeover: the user has the thread; notifications stay held (settling still ends tracking).
 * handback: the bot has it again; the watcher resumes from the current state, no replay.
 */
export async function run(parsed, cmd) {
  const { bot, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  const now = new Date().toISOString();
  const entry = updateTakeover(threadId, (prev) =>
    cmd === "takeover"
      ? { ...(prev ?? {}), bot, state: "taken-over", since: prev?.since ?? now, at: now }
      : { bot, state: "handed-back", at: now },
  );
  return { ok: true, threadId, action: cmd, takeover: entry };
}
