import { answerField } from "../../notify-send.js";
import { toWake } from "../../wake/format.js";
import { NUDGE_MESSAGE } from "../../wake/policy.js";
import { withoutFoldedText } from "./folds.js";

/** What a dry run's send answers in place of a connector's response: told, nothing posted. */
const DRY_SENT = Object.freeze({ ok: true, attempts: 0, dryRun: true });

/** What a `notify-failed` line says of a send that failed: its error, whether it is final, and what the server answered. */
export const failureFields = (res) => ({ error: res.error, permanent: Boolean(res.permanent), ...answerField(res) });

/** The deps a nudge sends through (the bot's sent log, then the thread). */
const NUDGE_DEPS = ["sendMessage", "messageIds", "recordSent"];

/**
 * The blocks of a wake a dry run's log line leaves out: the thread's own text (its result, question and approval), the
 * accounts' usage (their emails and names) and the PR status (its URL). watch.log holds none of them.
 */
const LOG_LEFT_OUT = ["result", "question", "approval", "approvals", "usage", "pr"];

/** `p` without its LOG_LEFT_OUT blocks and its folded ends' messages, nor those of what it carries. */
function forLog(p) {
  if (!p || typeof p !== "object") return p;
  const out = { ...p };
  for (const k of LOG_LEFT_OUT) delete out[k];
  if (Array.isArray(out.foldedEnds)) out.foldedEnds = withoutFoldedText(out.foldedEnds);
  if (Array.isArray(out.pooled)) out.pooled = out.pooled.map(forLog);
  if (Array.isArray(out.group?.members)) out.group = { ...out.group, members: out.group.members.map(forLog) };
  return out;
}

/**
 * A wake as a dry run logs it: as a real watcher would POST it (toWake: its hints, and fitted to the size cap), less
 * the thread's text (its result, question and approval blocks and the folded ends' messages), its usage and its PR
 * status, in the group members and pooled ends it carries too: watch.log holds no turn text, URLs or account details
 * (docs/reference.md).
 */
export const dryRunLogged = (payload) => forLog(toWake(payload).payload);

/**
 * The last step of the delivery pipeline (delivery.js `deliver`, and a re-send's, resends.js): what actually leaves the
 * watcher. A real watcher POSTs the wake through the bot's connector (`deps.post`) and posts a nudge in the thread; a
 * dry run logs the wake instead (`notify-dry-run`) and answers as if it went out, so everything before and after this
 * step (the gates, the folds, the cap, the groups, the records) runs the same in both. This is the only place a dry run
 * differs, with one consequence: a nudge, whose outcome decides whether the wake goes out at all (a backend may refuse
 * every message), can't be known without posting it, so a dry run never nudges (`canNudge()` false) and takes the path
 * of a nudge that could not be sent: the wake goes out saying the turn ended early.
 *
 * `wake(entry, payload, opts)` resolves to the connector's response (`{ ok, status, attempts, … }`), or a dry run's
 * `{ ok: true, attempts: 0, dryRun: true }`. `needsEntry`: a wake goes nowhere without the bot's connector config (a dry
 * run logs one for every tracked bot, configured or not). `canNudge()`: a nudge can be sent (the deps it needs are
 * there; never in a dry run). `nudgeIds()` is its message ids (may throw), `nudge(at, ids)` sends it (`at`:
 * `{ bot, threadId, runId }`).
 * @param {object} ctx the core's shared context
 */
export function createSend(ctx) {
  const { deps, log, dryRun } = ctx;
  const { post } = deps;
  if (dryRun) {
    return {
      wake: (_entry, payload) => {
        log("notify-dry-run", { payload: dryRunLogged(payload) });
        return Promise.resolve(DRY_SENT);
      },
      needsEntry: false,
      canNudge: () => false,
    };
  }
  return {
    wake: (entry, payload, opts) => post(entry, payload, opts),
    needsEntry: true,
    canNudge: () => NUDGE_DEPS.every((k) => typeof deps[k] === "function"),
    nudgeIds: () => deps.messageIds(),
    // Recorded in the bot's sent log first, so it is never taken for the user stepping in.
    nudge: ({ bot, threadId }, ids) => {
      deps.recordSent(bot, threadId, ids.messageId, "nudge");
      return deps.sendMessage(threadId, { text: NUDGE_MESSAGE, ...ids, kind: "nudge" });
    },
  };
}
