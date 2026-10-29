import { assertBotMayUseThread } from "../thread-access.js";
import { updateTakeover } from "../../state/takeover-store.js";
import { findSession, sessionSummary } from "../../state/session-registry.js";
import { redactSecrets } from "../../redact.js";
import { botAndThread } from "../helpers.js";

/**
 * `takeover` / `handback --bot <name> --thread <id> [--any-thread]`.
 * takeover: the user has the thread; notifications stay held (settling still ends tracking).
 * handback: the bot has it again; the watcher resumes from the current state, no replay.
 * The same for a CLI session (lib/state/session-registry.js), whose output adds `session` (which one it is):
 * while the user has it the bot sends nothing into it (assertBotMaySendInto), and handing it back sends nothing.
 * On a backend that keeps a thread open (its `handoff` group: codex), takeover also has it let go of the thread,
 * so the user can continue it in the backend's own app: `release` says whether it was (or will be once the
 * running turn ends) and how to open it there. The takeover stands even when that fails (`release.error`).
 */
export async function run(parsed, cmd) {
  const { bot, worker, threadId } = await botAndThread(cmd, parsed);
  assertBotMayUseThread(bot, threadId, parsed.flags);
  const now = new Date().toISOString();
  const entry = updateTakeover(threadId, (prev) =>
    cmd === "takeover"
      ? { ...(prev ?? {}), bot, state: "taken-over", since: prev?.since ?? now, at: now }
      : { bot, state: "handed-back", at: now },
  );
  let release;
  if (cmd === "takeover" && worker.supports("handoff")) {
    try {
      release = await worker.handoff.release(threadId);
    } catch (e) {
      release = { released: false, error: redactSecrets(e?.message ?? String(e)) };
    }
  }
  const session = findSession(threadId);
  return { ok: true, threadId, action: cmd, takeover: entry, ...(session ? { session: sessionSummary(session) } : {}), ...(release ? { release } : {}) };
}
