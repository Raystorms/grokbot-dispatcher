import { firstToggle, modelToggles, toggleName, toggleNames } from "../../model-toggles.js";
import { resolveAttachments, validateAttachmentInputs, withDownloads } from "../../attachment-download.js";
import { toggleError } from "../../backend/errors.js";
import { fail } from "../output.js";
import { redactSecrets } from "../../redact.js";
import { readPromptForCommand } from "../flag-values.js";
import { assertBotMaySendInto, assertBotMayUseThread, isOwnThread } from "../../state/thread-access.js";
import { parseTimeoutSec } from "../../timeouts.js";
import { beginWait, endWait, readSentLog, recordSentMessage } from "../../state/sent-log.js";
import { checkThreadModelFlags, mayTakeOver, WAIT_MARK_SLACK_MS, threadWorker, waitAndRecord } from "../helpers.js";
import { claimThread } from "../../sessions/claim.js";
import { assertClaimable } from "../../state/thread-claim.js";
import { getThread, markReopened, setKeepOpen } from "../../state/thread-store.js";
import { takeoverField } from "../../state/takeover-store.js";
import { ensureThreadWorktree } from "../../worktree/thread-worktree.js";
import { parseThreadPauseFlags, setThreadPause } from "../thread-pause.js";
import { assertContextUsable, FORCE_CONTEXT_FLAG } from "../../context-guard.js";
import { assertNoOpenRequest, DESPITE_REQUEST_FLAG } from "../../request-guard.js";
import { readNotifyConfig } from "../../state/notify-config.js";
import { attachmentsDigest, claimKey, commandDigest, failKey, finishKey, markKeyUnknown, noteKey, parseCommandKey, unfinishedKeyError } from "../../state/command-keys.js";

/** Its entry in --help, without the two-space indent lib/cli/help.js gives it under "Commands:". */
export const help = `send --bot <id> --thread <id> (--prompt <text> | --prompt - | --prompt-file <path>)
     [--attach <path|https-url>]... [--wait] [--timeout <sec>] [--key <id>] [--any-thread]
     [--fast | --no-fast] [--ultracode | --no-ultracode]
     On T3, either change queues behind an active turn and cannot combine with --fold.
     Plain sends keep the current settings. --dry-run previews the T3 selection and dispatch mode.
     [--claim]   (makes the thread this bot's first, as claim does, so this turn's end wakes it;
                  another bot's thread needs --any-thread or --force too)
     [--despite-takeover]   (into a taken-over T3 thread: only if you must)
     [--despite-request]   (into a thread waiting on a question or approval anyway; see below)
     [--force-context]   (into a cold, large thread anyway; see below)
     [--keep-open]   (marks the thread as keep-open does; your own thread only)
     [--pause-at <percent|off>] [--pause-at-weekly <percent|off>] [--no-pause]
                     (changes the thread's own pause thresholds as pause-at does, checked
                     like launch's, before anything is sent; --no-pause turns both off)
     [--fold]   (T3, text only: appended to your own message still queued in the thread, so
                both run as one turn with one wake: landed: folded; with none queued, with
                --attach, or refused by T3 (foldRefused), sent as usual)
     Reports landed: started | steered | queued | held | stuck | folded. A retry with the
     same --key returns the first send's output (replayed: true), never sends twice.
     A settled thread is unsettled by the send itself: no unsettle first. A thread whose
     worktree folder is gone gets it made again on its branch first (worktreeRecreated);
     nothing is deleted or reset. --attach takes an https:// address too, as launch does.
     A thread waiting on a question or an approval is refused (awaiting-input): a send doesn't
     resolve it. Run the answer or approve command its resolveWith names, then send again.
     A thread whose prompt cache has gone cold (no model activity for longer than its provider's
     cache lifetime, 60 min by default) and whose context is over 200k tokens is refused
     (context-cold-large: start a fresh thread with next and the handoff it wrote, which settles
     this one; never ask the old thread for a handoff). Only both together refuse.
     notify.json's contextGuard sets maxTokens and cacheMinutes per provider. Not checked on the
     codex backend (T3 threads on a Codex model are).
     --prompt - (launch, send, next) reads the prompt from stdin, UTF-8. On Windows a
     multi-line prompt goes in that way (or --prompt-file): grokbot-dispatcher.cmd
     would cut an inline one at its first line break, and refuses (args-cut-by-cmd).`;

/** Where a message the first attempt with a key sent may have ended up, when that counts as sent. */
const LANDED = new Set(["started", "steered", "queued", "held"]);

function checkFold(flags) {
  const key = firstToggle(flags);
  if (key && flags.fold) throw toggleError(key, `--${toggleName(key, flags[key])} requires its own turn and cannot be combined with --fold`, "Drop --fold or omit model toggles.");
}

/**
 * `send --bot <id> --thread <id> (--prompt | --prompt-file) [--key <id>] ...`: a follow-up, and where it landed. With
 * `--key`, a retry of a send whose reply was lost gets the first one's output (`replayed: true`) instead of sending the
 * message again (lib/state/command-keys.js). A settled thread is unsettled by the send itself (every backend does it).
 * A thread whose worktree folder is gone gets it made again first, on its branch (`worktreeRecreated`,
 * lib/worktree/thread-worktree.js). `--keep-open` puts the keep-open mark on the thread (as `keep-open` does,
 * lib/sessions/thread-actions.js keepOpenThread; only on the bot's own thread, `--any-thread` or not) once the command
 * is past its usage checks and its key's claim, before the message goes out, so it is set however the send turns out,
 * a replay included (`keepOpen: true`). `--fold` (T3): a text-only follow-up is appended to the bot's own message still
 * queued in the thread, so both run as one turn with one wake (`landed: "folded"`, `foldedInto` that run); with none
 * queued it is sent as usual. `--pause-at` / `--pause-at-weekly` / `--no-pause` change the thread's own low-usage pause thresholds as
 * `pause-at` does (lib/cli/thread-pause.js), checked with the other flags and set at the same point as `--keep-open`,
 * so they hold however the send turns out (`pauseAt` / `pauseAtWeekly` and the effective `pauseThresholds` in the output).
 * The one exception to "however the send turns out": a thread whose prompt cache has gone cold and whose context is large
 * is refused before any of those marks is set and before anything is sent (code `context-cold-large`, with a handoff
 * for `next`; lib/context-guard.js), so neither `--keep-open` nor a pause flag is applied; `--force-context` sends anyway.
 * The same for a thread waiting on a question or an approval, which a follow-up doesn't resolve (code `awaiting-input`,
 * naming the `answer` or `approve` command that does; lib/request-guard.js); `--despite-request` sends anyway.
 * `--claim` makes the thread the bot's as `claim` does (lib/sessions/claim.js: a takeover of it ends), at the same point
 * as those marks and before them, so it stands however the send turns out; `claim` in the output says what it did.
 */
export function validateArgs({ values, flags }) {
  checkFold(flags);
  if (!values.bot || !values.thread) fail("send requires --bot <id> and --thread <id>");
  if (values.key !== undefined) parseCommandKey(values.key);
  parseThreadPauseFlags(values, flags);
  readPromptForCommand(values, "send");
  if (flags.wait) parseTimeoutSec(values.timeout);
}

export async function run(parsed, _cmd, deps = {}) {
  // What `--attach <https:// URL>` downloaded is removed as soon as the files are uploaded, and whatever else happens.
  return withDownloads((downloads) => send(parsed, downloads, deps));
}

async function send({ values, flags, lists }, downloads, deps) {
  const bot = values.bot;
  if (!bot || !values.thread) fail("send requires --bot <id> and --thread <id>");
  const key = values.key !== undefined ? parseCommandKey(values.key) : null;
  checkFold(flags);
  const dryRun = Boolean(flags["dry-run"]);
  const { worker, threadId } = await threadWorker(bot, values.thread, { dryRun });
  const mayMove = mayTakeOver(flags);
  if (flags.claim) assertClaimable(bot, threadId, mayMove);
  else assertBotMayUseThread(bot, threadId, flags);
  checkThreadModelFlags(worker.backend, flags, "send");
  // `--despite-takeover`: into a taken-over T3 thread anyway. Checked again right before the message goes out. With a
  // `--key`, only once the key is claimed: a retry of a send that went out replays it, taken over since or not.
  // `--claim` ends the takeover itself: one there before it is no refusal, one after it is.
  const takeoverGuard = { force: Boolean(flags["despite-takeover"] || flags.claim), command: "send" };
  if (!key) assertBotMaySendInto(threadId, takeoverGuard);
  const keepOpen = flags["keep-open"] ? { keepOpen: true } : {};
  if (flags["keep-open"] && !flags.claim && !isOwnThread(bot, threadId)) {
    throw new Error(`--keep-open: thread "${threadId}" is not one of this bot's threads: only the bot that started a thread can keep it open`);
  }
  // Checked before anything goes out: a bad threshold sends nothing.
  const pauseChange = parseThreadPauseFlags(values, flags);
  if (pauseChange && !flags.claim && !getThread(threadId)) throw new Error(`--pause-at: thread "${threadId}" is not in the thread store, so the watcher doesn't pause it`);
  const promptText = readPromptForCommand(values, "send");
  const waitSec = flags.wait ? parseTimeoutSec(values.timeout) : null;
  if (dryRun) {
    validateAttachmentInputs(lists.attach ?? []);
    const preview = await worker.turns.send(threadId, promptText, { dryRun, ...modelToggles(flags) });
    return { ok: true, threadId, ...preview };
  }
  const { specs: attachments, cleanup } = await resolveAttachments(lists.attach);
  downloads.cleanup = cleanup;
  // A key reused for another message, or still running, refuses here: the mark is set only past that.
  const digest = commandDigest("send", threadId, promptText, attachmentsDigest(attachments), ...(flags.fold ? ["fold"] : []), ...toggleNames(flags));
  const claim = key ? claimKey({ bot, key, command: "send", digest }) : null;
  // Not a retry whose first attempt went out, or may have.
  const fresh = !claim?.replay && !claim?.unsure;
  // A thread waiting on a question or approval (code awaiting-input, lib/request-guard.js) and a cold, large thread
  // (code context-cold-large, lib/context-guard.js) are not sent into: checked before any mark is set, and not on a
  // retry whose first attempt went out (that one already went in).
  if (fresh && (!flags[DESPITE_REQUEST_FLAG] || !flags[FORCE_CONTEXT_FLAG])) {
    try {
      // A thread the user has is refused as such first (with --key that check comes only past the claim): its
      // refusal must not point the bot at a `next` that would settle it under them.
      if (key) assertBotMaySendInto(threadId, takeoverGuard);
      if (!flags[DESPITE_REQUEST_FLAG]) await assertNoOpenRequest(worker, { bot, threadId, anyThread: Boolean(flags["any-thread"] || flags.claim), despiteTakeover: Boolean(flags["despite-takeover"]) }, deps.requestGuard);
      if (!flags[FORCE_CONTEXT_FLAG]) await (deps.assertContextUsable ?? assertContextUsable)(worker, { bot, threadId, rec: getThread(threadId), config: (deps.readNotifyConfig ?? readNotifyConfig)(), command: "send" }, deps.contextGuard);
    } catch (e) {
      if (claim?.claimed) failKey(bot, key, e);
      throw e;
    }
  }
  let keepOpenSet = false;
  let pause = {};
  let claimed = {};
  if (flags.claim || flags["keep-open"] || pauseChange || (key && fresh)) {
    try {
      // A replay's first attempt claimed it already: only a thread that isn't the bot's (any more) is claimed again.
      if (flags.claim && (fresh || !isOwnThread(bot, threadId))) {
        const { threadId: _id, ...did } = await claimThread({ bot, worker, threadId, force: mayMove });
        claimed = { claim: did };
        takeoverGuard.force = Boolean(flags["despite-takeover"]);
      }
      if (key && fresh) assertBotMaySendInto(threadId, takeoverGuard);
      if (flags["keep-open"]) keepOpenSet = Boolean(setKeepOpen(threadId, true)?.changed);
      if (pauseChange) {
        const { pauseChanged: _changed, ...shown } = setThreadPause(threadId, pauseChange);
        pause = shown;
      }
    } catch (e) {
      // Nothing was sent by this call: a key it claimed is free again (a replayed or unsure one keeps its record).
      if (claim?.claimed) failKey(bot, key, e);
      throw e;
    }
  }
  if (claim?.replay) return { ...claim.replay, ...keepOpen, ...pause, ...claimed, replayed: true };
  if (claim?.unsure) return { ...(await replayUnsure(worker, { bot, key, threadId, entry: claim.unsure, flags })), ...keepOpen, ...pause, ...claimed };
  let waitMarked = false;
  let sent;
  let worktreeRecreated = null;
  try {
    // In the try: a connect that fails sent nothing, so its key is freed.
    await worker.connect();
    // Before the worktree is made again: nothing is changed under a user who took the thread over meanwhile.
    assertBotMaySendInto(threadId, takeoverGuard);
    worktreeRecreated = await ensureThreadWorktree(worker, getThread(threadId));
    sent = await worker.turns.send(threadId, promptText, {
      attachments,
      ...modelToggles(flags),
      // `--fold`: into the bot's own message still queued in the thread, when there is one (T3), else as usual.
      ...(flags.fold ? { fold: true, ownMessage: (messageId) => sentByBot(bot, threadId).has(messageId) } : {}),
      beforeDispatch: (messageId, { fold } = {}) => {
        // At send time, not only when the command started: the user may have taken the thread over meanwhile (a wake's
        // run that was already going, a slow upload or worktree recreation). Throwing here sends nothing.
        assertBotMaySendInto(threadId, takeoverGuard);
        // A fold edits a message already there: its landing can't tell a retry whether the edit went out, so the key
        // keeps no id and an unsure retry asks the bot to `read` first (command-key-unfinished).
        if (key && !fold) noteKey(bot, key, { messageId });
        recordSentMessage(bot, threadId, messageId);
        // A settled thread this send reopens is the bot's again: the watcher tracks it once it shows unsettled.
        markReopened(threadId);
        if (waitSec !== null) {
          beginWait(bot, threadId, Date.now() + waitSec * 1000 + WAIT_MARK_SLACK_MS);
          waitMarked = true;
        }
      },
    });
  } catch (e) {
    if (waitMarked) endWait(bot, threadId);
    // Refused by a takeover after the mark was set: nothing went out, so the thread is left as it was.
    if (keepOpenSet && e?.code === "session-taken-over") {
      try {
        setKeepOpen(threadId, false);
      } catch {
        // The refusal is what the bot needs to see; a mark left on is harmless next to it.
      }
    }
    // The request went out and its reply was lost: the message may be there, so a retry looks first.
    if (key) failKey(bot, key, e);
    throw e;
  } finally {
    cleanup();
  }
  return reportLanding(worker, { bot, key, threadId, sent, worktreeRecreated, keepOpen, pause, claimed, waitSec });
}

/** Where it ended up, what a retry replays, and any wait requested this time. */
async function reportLanding(worker, { bot, key, threadId, sent, worktreeRecreated, keepOpen, pause, claimed, waitSec }) {
  let landing;
  try {
    landing = await worker.turns.landing(threadId, sent.messageId);
  } catch (e) {
    // The message went out (its id is noted): a retry looks where it landed instead of waiting out the pending window.
    if (key) markKeyUnknown(bot, key);
    throw e;
  }
  // Folded: `landed` says so, and `runLanded` where the run it went into is (still queued, or started since).
  const folded = sent.foldedInto ? { landed: "folded", runLanded: landing?.landed ?? "unknown" } : {};
  // T3's reason a fold was refused, as any error text that leaves the CLI.
  if (typeof sent.foldRefused === "string") sent.foldRefused = redactSecrets(sent.foldRefused).slice(0, 300);
  const sentOut = { ok: true, threadId, ...(worktreeRecreated ? { worktreeRecreated } : {}), ...sent, ...landing, ...folded, ...keepOpen };
  // What a retry with the same key gets back (without the `--wait` turn: a replay never waits, nor the takeover below,
  // which is as of now). Not the pause thresholds: a replay shows them as its own flags left them, not as they were.
  if (key) finishKey(bot, key, sentOut);
  const out = { ...sentOut, ...pause, ...claimed };
  // The user has it (paused by their typing on T3, or anything with --despite-takeover): sent, but its wakes stay held
  // until handback.
  const takeover = takeoverField(threadId);
  if (takeover) out.takeover = takeover;
  if (waitSec !== null) {
    try {
      out.turn = await waitAndRecord(worker, threadId, waitSec);
    } catch (e) {
      out.wait = { ok: false, error: e.message };
    }
  }
  return out;
}

/** The ids of the messages this bot sent into the thread (its sent log). */
function sentByBot(bot, threadId) {
  const messages = readSentLog(bot).threads[threadId]?.messages;
  return new Set(Array.isArray(messages) ? messages : []);
}

/**
 * A retry whose key's first attempt went out, or may have, without a result kept: where its message landed, when it
 * names one and T3 shows it arrived (kept as that attempt's result, `replayed: true`); otherwise code
 * `command-key-unfinished`, and the bot looks at the thread before sending again.
 */
async function replayUnsure(worker, { bot, key, threadId, entry, flags }) {
  if (entry.messageId) {
    await worker.connect();
    const landing = await worker.turns.landing(threadId, entry.messageId).catch(() => null);
    if (LANDED.has(landing?.landed)) {
      const out = { ok: true, threadId, messageId: entry.messageId, ...modelToggles(flags), ...landing };
      finishKey(bot, key, out);
      return { ...out, replayed: true };
    }
  }
  throw unfinishedKeyError(key, `Run read --bot ${bot} --thread ${threadId} to see whether it arrived; send again with a new key only if it didn't.`);
}
