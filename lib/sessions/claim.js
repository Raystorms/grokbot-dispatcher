import { refused } from "../backend/errors.js";
import { codedError } from "../coded-error.js";
import { findBotConfig, readNotifyConfig } from "../state/notify-config.js";
import { findSession } from "../state/session-registry.js";
import { clearTakeovers, takeoverField } from "../state/takeover-store.js";
import { assertClaimable, claimStoredThread } from "../state/thread-claim.js";
import { renameThread } from "./thread-actions.js";

/**
 * Make an existing T3 thread the bot's (`claim`, `send --claim`): one the user started in T3, or (with `force`)
 * another bot's. The thread must be in T3; the store then has it as the bot's (claimStoredThread), so the watcher
 * tracks it on its next pass and wakes this bot only, and a takeover of it ends: the bot has it. `title` renames it in
 * T3 and the store. Nothing is sent into the thread, and what it showed by now sends no wake but an open request
 * (lib/watcher/core/claims.js), so the output says its `status`. A CLI session is refused: only the bot that launched
 * it can drive it.
 * @param {{ bot: string, worker: object, threadId: string, force?: boolean, title?: string }} opts
 */
export async function claimThread({ bot, worker, threadId, force = false, title }) {
  if (title !== undefined && !title.trim()) throw new Error("--title needs a title");
  if (findSession(threadId)) throw refused(`Thread ${threadId} is a CLI session: claim takes T3 threads only`);
  assertClaimable(bot, threadId, force);
  await worker.connect();
  const live = await worker.threads.get(threadId);
  if (!live) throw codedError(`No thread ${threadId} in ${worker.backend}: nothing was claimed`, "thread-gone");
  const wasHeld = takeoverField(threadId) !== null;
  const { projectId, instanceId, model, worktreePath, branch } = live;
  const spec = { bot, threadId, backend: worker.backend, title: live.title, projectId, instanceId, model, workspace: worktreePath ? "worktree" : "local", worktreePath, branch };
  const { alreadyOwned, previousBot } = claimStoredThread(spec, { force, renew: wasHeld });
  // Looked at again: the watcher may have paused it meanwhile, over a message from before the claim.
  const held = wasHeld || takeoverField(threadId) !== null;
  if (held || !alreadyOwned) clearTakeovers([threadId]);
  let renamed;
  try {
    if (title !== undefined) renamed = await renameThread({ bot, worker, threadId, title });
  } catch (e) {
    e.message = `Thread ${threadId} is this bot's now, but it was not renamed: ${e.message}`;
    throw e;
  }
  return {
    threadId,
    alreadyOwned,
    ...(previousBot ? { previousBot } : {}),
    title: renamed?.title ?? live.title ?? null,
    status: live.status ?? null,
    ...(live.settled ? { settled: true } : {}),
    ...(live.archived ? { archived: true } : {}),
    ...(held ? { takeoverEnded: true } : {}),
    ...(findBotConfig(readNotifyConfig(), bot) ? {} : { warnings: ["This bot has no webhook in notify.json, so nothing wakes it: run notify set"] }),
  };
}
