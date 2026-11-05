import { inspectAttachmentPaths } from "../../attachment-files.js";
import { fail } from "../output.js";
import { readPromptForCommand } from "../flag-values.js";
import { assertBotMaySendInto, assertBotMayUseThread } from "../../state/thread-access.js";
import { parseTimeoutSec } from "../../timeouts.js";
import { beginWait, endWait, recordSentMessage } from "../../state/sent-log.js";
import { WAIT_MARK_SLACK_MS, threadWorker, waitAndRecord } from "../helpers.js";
import { getThread } from "../../state/thread-store.js";
import { organizeThread } from "../../sessions/thread-actions.js";
import { ensureThreadWorktree } from "../../worktree/thread-worktree.js";
import { attachmentsDigest, claimKey, commandDigest, failKey, finishKey, markKeyUnknown, noteKey, parseCommandKey, unfinishedKeyError } from "../../state/command-keys.js";

/** Where a message the first attempt with a key sent may have ended up, when that counts as sent. */
const LANDED = new Set(["started", "steered", "queued", "held"]);

/**
 * `send --bot <id> --thread <id> (--prompt | --prompt-file) [--key <id>] [--unsettle] ...`: a follow-up, and where it
 * landed. With `--key`, a retry of a send whose reply was lost gets the first one's output (`replayed: true`) instead of
 * sending the message again (lib/state/command-keys.js). With `--unsettle`, the bot's own thread is unsettled first
 * when it is settled (`unsettled: true`); another bot's never is. A thread whose worktree folder is gone gets it made
 * again first, on its branch (`worktreeRecreated`, lib/worktree/thread-worktree.js).
 */
export async function run({ values, flags, lists }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("send requires --bot <id> and --thread <id>");
  const key = values.key !== undefined ? parseCommandKey(values.key) : null;
  const { worker, threadId } = await threadWorker(bot, values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  assertBotMaySendInto(threadId);
  const rec = getThread(threadId);
  if (flags.unsettle && rec?.bot.toLowerCase() !== String(bot).toLowerCase()) {
    throw Object.assign(new Error(`--unsettle only unsettles this bot's own threads, and thread ${threadId} is ${rec ? "another bot's" : "not in the thread store"}: nothing was sent.`), {
      code: "unsettle-not-own",
      hint: "Leave out --unsettle, or have the bot that started the thread resume it.",
    });
  }
  const promptText = readPromptForCommand(values, "send");
  const attachments = inspectAttachmentPaths(lists.attach ?? []);
  const waitSec = flags.wait ? parseTimeoutSec(values.timeout) : null;
  if (key) {
    const digest = commandDigest("send", threadId, promptText, attachmentsDigest(attachments));
    const claim = claimKey({ bot, key, command: "send", digest });
    if (claim.replay) return { ...claim.replay, replayed: true };
    if (claim.unsure) return replayUnsure(worker, { bot, key, threadId, entry: claim.unsure });
  }
  let waitMarked = false;
  let sent;
  let unsettled = false;
  let worktreeRecreated = null;
  try {
    // In the try: a connect that fails sent nothing, so its key is freed.
    await worker.connect();
    worktreeRecreated = await ensureThreadWorktree(worker, rec);
    if (flags.unsettle && (rec.state === "settled" || (await worker.threads.get(threadId))?.settled)) {
      await organizeThread({ bot, thread: threadId, action: "unsettle" });
      unsettled = true;
    }
    sent = await worker.turns.send(threadId, promptText, {
      attachments,
      beforeDispatch: (messageId) => {
        if (key) noteKey(bot, key, { messageId });
        recordSentMessage(bot, threadId, messageId);
        if (waitSec !== null) {
          beginWait(bot, threadId, Date.now() + waitSec * 1000 + WAIT_MARK_SLACK_MS);
          waitMarked = true;
        }
      },
    });
  } catch (e) {
    if (waitMarked) endWait(bot, threadId);
    // The request went out and its reply was lost: the message may be there, so a retry looks first.
    if (key) failKey(bot, key, e);
    throw e;
  }
  // Where it ended up: a new turn, steered into the running one, queued, held or stuck.
  let landing;
  try {
    landing = await worker.turns.landing(threadId, sent.messageId);
  } catch (e) {
    // The message went out (its id is noted): a retry looks where it landed instead of waiting out the pending window.
    if (key) markKeyUnknown(bot, key);
    throw e;
  }
  const out = { ok: true, threadId, ...(unsettled ? { unsettled: true } : {}), ...(worktreeRecreated ? { worktreeRecreated } : {}), ...sent, ...landing };
  // What a retry with the same key gets back (without the `--wait` turn: a replay never waits).
  if (key) finishKey(bot, key, out);
  if (waitSec !== null) {
    try {
      out.turn = await waitAndRecord(worker, threadId, waitSec);
    } catch (e) {
      out.wait = { ok: false, error: e.message };
    }
  }
  return out;
}

/**
 * A retry whose key's first attempt went out, or may have, without a result kept: where its message landed, when it
 * names one and T3 shows it arrived (kept as that attempt's result, `replayed: true`); otherwise code
 * `command-key-unfinished`, and the bot looks at the thread before sending again.
 */
async function replayUnsure(worker, { bot, key, threadId, entry }) {
  if (entry.messageId) {
    await worker.connect();
    const landing = await worker.turns.landing(threadId, entry.messageId).catch(() => null);
    if (LANDED.has(landing?.landed)) {
      const out = { ok: true, threadId, messageId: entry.messageId, ...landing };
      finishKey(bot, key, out);
      return { ...out, replayed: true };
    }
  }
  throw unfinishedKeyError(key, `Run read --bot ${bot} --thread ${threadId} to see whether it arrived; send again with a new key only if it didn't.`);
}
