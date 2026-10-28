import { assertBotMayUseThread } from "../../backend/t3/thread-access.js";
import { botAndThread } from "../helpers.js";

/** `settle` / `unsettle` / `archive` / `unarchive --bot <name> --thread <id> [--any-thread]`. */
export async function run(parsed, cmd) {
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  await worker.connect();
  // One backend call each (t3: the same payload as T3's UI).
  const result = await worker.organize[cmd](threadId);
  return { ok: true, threadId, action: cmd, ...result };
}
