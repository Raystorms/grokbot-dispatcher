import { withHints } from "../../wake/hints.js";
import { NUDGE_MESSAGE } from "../../wake/policy.js";

/** What a dry run's send answers in place of a connector's response: told, nothing posted. */
const DRY_SENT = Object.freeze({ ok: true, attempts: 0, dryRun: true });

/** The deps a nudge sends through (the bot's sent log, then the thread). */
const NUDGE_DEPS = ["sendMessage", "messageIds", "recordSent"];

/**
 * The last step of the delivery pipeline (delivery.js `deliver`): what actually leaves the watcher. A real watcher POSTs
 * the wake through the bot's connector (`deps.post`) and posts a nudge in the thread; a dry run logs each instead
 * (`notify-dry-run`, `nudge-dry-run`) and answers as if it went out, so everything before and after this step (the
 * gates, the folds, the cap, the groups, the records) runs the same in both. This is the only place a dry run differs.
 *
 * `wake(entry, payload, opts)` resolves to the connector's response (`{ ok, status, attempts, … }`), or a dry run's
 * `{ ok: true, attempts: 0, dryRun: true }`. `nudgeIds()` is the nudge's message ids (may throw), `nudge(at, ids)` sends it
 * (`at`: `{ bot, threadId, runId }`). `canNudge()`: the deps a nudge needs are there.
 * @param {object} ctx the core's shared context
 */
export function createSend(ctx) {
  const { deps, log, dryRun } = ctx;
  const { post } = deps;
  const canNudge = () => NUDGE_DEPS.every((k) => typeof deps[k] === "function");
  if (dryRun) {
    return {
      // The payload as it would be POSTed, less its result block: watch.log holds no turn text (docs/reference.md).
      wake: (_entry, payload) => {
        const { result: _r, ...logged } = payload;
        log("notify-dry-run", { payload: withHints(logged) });
        return Promise.resolve(DRY_SENT);
      },
      canNudge,
      nudgeIds: () => null,
      nudge: ({ bot, threadId, runId }) => log("nudge-dry-run", { bot, threadId, runId }),
    };
  }
  return {
    wake: (entry, payload, opts) => post(entry, payload, opts),
    canNudge,
    nudgeIds: () => deps.messageIds(),
    // Recorded in the bot's sent log first, so it is never taken for the user stepping in.
    nudge: ({ bot, threadId }, ids) => {
      deps.recordSent(bot, threadId, ids.messageId);
      return deps.sendMessage(threadId, { text: NUDGE_MESSAGE, ...ids });
    },
  };
}
