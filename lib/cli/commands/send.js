import { inspectAttachmentPaths } from "../../backend/t3/attachments.js";
import { fail } from "../../output.js";
import { readPromptForCommand } from "../../backend/t3/launch.js";
import { assertBotMayUseThread } from "../../backend/t3/thread-access.js";
import { parseTimeoutSec } from "../../backend/t3/thread-wait.js";
import { beginWait, endWait, recordSentMessage } from "../../sent-log.js";
import { WAIT_MARK_SLACK_MS, waitAndRecord, workerFor } from "../helpers.js";

/** `send --bot <name> --thread <id> (--prompt | --prompt-file) ...`: a follow-up, and where it landed. */
export async function run({ values, flags, lists }) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("send requires --bot <name> and --thread <id>");
  const worker = workerFor(bot);
  const threadId = await worker.threads.resolveId(values.thread);
  assertBotMayUseThread(bot, threadId, flags);
  const promptText = readPromptForCommand(values, "send");
  const attachments = inspectAttachmentPaths(lists.attach ?? []);
  const waitSec = flags.wait ? parseTimeoutSec(values.timeout) : null;
  await worker.connect();
  let waitMarked = false;
  let sent;
  try {
    sent = await worker.turns.send(threadId, promptText, {
      attachments,
      beforeDispatch: (messageId) => {
        recordSentMessage(bot, threadId, messageId);
        if (waitSec !== null) {
          beginWait(bot, threadId, Date.now() + waitSec * 1000 + WAIT_MARK_SLACK_MS);
          waitMarked = true;
        }
      },
    });
  } catch (e) {
    if (waitMarked) endWait(bot, threadId);
    throw e;
  }
  // Where it ended up: a new turn, steered into the running one, queued, held or stuck.
  const landing = await worker.turns.landing(threadId, sent.messageId);
  const out = { ok: true, threadId, ...sent, ...landing };
  if (waitSec !== null) {
    try {
      out.turn = await waitAndRecord(worker, threadId, waitSec);
    } catch (e) {
      out.wait = { ok: false, error: e.message };
    }
  }
  return out;
}
